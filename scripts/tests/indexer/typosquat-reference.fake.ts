/**
 * SMI-7279: in-memory fake of the slice of the supabase-js query builder the
 * typosquat reference-list builders use, shared by the paging and twin-parity
 * tests.
 *
 * It models PostgREST's `max_rows` cap (default 1000) on every reply. It
 * records every request, including whether it asked for `count: 'exact'`
 * (`countExact`), but reports no count: the builders must not need one. It supports both request shapes: the
 * pre-fix thenable `.select().in()` and the paged
 * `.select().ilike().order().gt().limit()` chain, so a test against the
 * unfixed code reaches its real assertion instead of failing in the fake.
 * Every request is recorded.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { HIGH_TRUST_AUTHORS } from '../../indexer/high-trust-authors.ts'

export interface FakeSkillRow {
  id: string
  author: string | null
  name: string | null
  repo_url: string | null
  quarantined: boolean
  installable: boolean
  stars: number | null
}

export interface RecordedRequest {
  select: string
  countExact: boolean
  filters: Array<{ op: string; col: string; val: unknown }>
  orders: Array<{ col: string; ascending: boolean; nullsFirst: boolean }>
  limit: number | null
  source: 'high-trust' | 'stars' | 'other'
  /** True when the request carries a keyset cursor (`gt` or `or`) -- i.e. page 2+. */
  isLaterPage: boolean
}

export interface RecordedRpcCall {
  fn: string
  args: Record<string, unknown>
}

export interface RpcReply {
  data: unknown
  error: { message: string } | null
}

export interface FakeOptions {
  maxRows?: number
  /**
   * Reply to `rpc(fn, args)`. Default: a faithful model of
   * `typosquat_verified_repo_names` -- one row `{ names, row_count, matched_repos }` over the
   * rows whose bare repo URL is in `p_repo_urls`.
   */
  rpcReply?: (fn: string, args: Record<string, unknown>) => RpcReply
  /** Return a message to make the rpc call reject (a thrown network failure). */
  rpcThrow?: (fn: string, args: Record<string, unknown>) => string | null
  /** Return a message to make this request reply with `{ data: null, error }`. */
  errorOn?: (req: RecordedRequest) => string | null
  /** Replace this request's `data` with the given value (`error` stays null): a malformed reply. */
  dataOn?: (req: RecordedRequest) => { data: unknown } | null
  /** Return a message to make this request reject (a thrown network failure). */
  throwOn?: (req: RecordedRequest) => string | null
}

export interface FakeClient {
  client: SupabaseClient
  requests: RecordedRequest[]
  rpcCalls: RecordedRpcCall[]
}

function likeToRegExp(pattern: string): RegExp {
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\' && i + 1 < pattern.length) {
      out += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    } else if (ch === '%') out += '.*'
    else if (ch === '_') out += '.'
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`, 'is')
}

const STARS_CURSOR =
  /^stars\.lt\.(-?\d+(?:\.\d+)?),and\(stars\.eq\.(-?\d+(?:\.\d+)?),id\.gt\.(.+)\)$/

export function createFakeSkillsClient(
  rows: FakeSkillRow[],
  options: FakeOptions = {}
): FakeClient {
  const maxRows = options.maxRows ?? 1000
  const requests: RecordedRequest[] = []
  const rpcCalls: RecordedRpcCall[] = []

  // Like the repo_url_canonical trigger (20260819000000): base URL, lowercased, no trailing
  // slash, and no `.git` suffix on the repo segment.
  const bareUrl = (u: string | null) =>
    (u ?? '')
      .split('/tree/')[0]
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '')
      .toLowerCase()

  function defaultRpcReply(fn: string, args: Record<string, unknown>): RpcReply {
    if (fn !== 'typosquat_verified_repo_names') throw new Error(`fake: unexpected rpc ${fn}`)
    const wanted = new Set((args.p_repo_urls as string[]).map((u) => u.toLowerCase()))
    const matched = rows.filter((r) => wanted.has(bareUrl(r.repo_url)))
    const names = [...new Set(matched.flatMap((r) => (r.name ? [r.name.toLowerCase()] : [])))]
    const matchedRepos = new Set(matched.map((r) => bareUrl(r.repo_url))).size
    // The TRUE counts: zero verified rows really is row_count 0, matched_repos 0.
    return {
      data: [{ names, row_count: matched.length, matched_repos: matchedRepos }],
      error: null,
    }
  }

  function execute(req: RecordedRequest, preds: Array<(r: FakeSkillRow) => boolean>) {
    requests.push(req)
    const thrown = options.throwOn?.(req)
    if (thrown) return Promise.reject(new Error(thrown))
    const errored = options.errorOn?.(req)
    if (errored) return Promise.resolve({ data: null, error: { message: errored } })
    const malformed = options.dataOn?.(req)
    if (malformed) return Promise.resolve({ data: malformed.data, error: null })
    let out = rows.filter((r) => preds.every((p) => p(r)))
    for (const o of [...req.orders].reverse()) {
      out = [...out].sort((a, b) => {
        const av = (a as unknown as Record<string, unknown>)[o.col]
        const bv = (b as unknown as Record<string, unknown>)[o.col]
        if (av === bv) return 0
        if (av === null || av === undefined) return o.nullsFirst ? -1 : 1
        if (bv === null || bv === undefined) return o.nullsFirst ? 1 : -1
        const c = (av as number | string) < (bv as number | string) ? -1 : 1
        return o.ascending ? c : -c
      })
    }
    const cap = Math.min(req.limit ?? Infinity, maxRows)
    return Promise.resolve({
      data: out.slice(0, cap) as unknown[],
      error: null,
    })
  }

  function builder(select: string, countExact: boolean) {
    const req: RecordedRequest = {
      select,
      countExact,
      filters: [],
      orders: [],
      limit: null,
      source: 'other',
      isLaterPage: false,
    }
    const preds: Array<(r: FakeSkillRow) => boolean> = []
    const col = (r: FakeSkillRow, c: string) => (r as unknown as Record<string, unknown>)[c]
    const b = {
      in(c: string, vals: unknown[]) {
        req.filters.push({ op: 'in', col: c, val: vals })
        preds.push((r) => vals.includes(col(r, c)))
        return b
      },
      eq(c: string, v: unknown) {
        req.filters.push({ op: 'eq', col: c, val: v })
        preds.push((r) => col(r, c) === v)
        return b
      },
      ilike(c: string, pattern: string) {
        req.filters.push({ op: 'ilike', col: c, val: pattern })
        const re = likeToRegExp(pattern)
        preds.push((r) => typeof col(r, c) === 'string' && re.test(col(r, c) as string))
        return b
      },
      not(c: string, op: string, v: unknown) {
        req.filters.push({ op: `not.${op}`, col: c, val: v })
        if (op !== 'is' || v !== null) throw new Error(`fake: unsupported not.${op}`)
        preds.push((r) => col(r, c) !== null && col(r, c) !== undefined)
        return b
      },
      gt(c: string, v: string) {
        req.filters.push({ op: 'gt', col: c, val: v })
        req.isLaterPage = true
        preds.push((r) => (col(r, c) as string) > v)
        return b
      },
      or(expr: string) {
        req.filters.push({ op: 'or', col: '', val: expr })
        req.isLaterPage = true
        const m = STARS_CURSOR.exec(expr)
        if (!m || m[1] !== m[2]) throw new Error(`fake: unsupported or() cursor: ${expr}`)
        const s = Number(m[1])
        const id = m[3]
        preds.push((r) => r.stars !== null && (r.stars < s || (r.stars === s && r.id > id)))
        return b
      },
      order(c: string, o?: { ascending?: boolean; nullsFirst?: boolean }) {
        req.orders.push({
          col: c,
          ascending: o?.ascending ?? true,
          nullsFirst: o?.nullsFirst ?? !(o?.ascending ?? true),
        })
        return b
      },
      limit(n: number) {
        req.limit = n
        return b
      },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown): Promise<unknown> {
        const isHighTrust = req.filters.some(
          (f) => (f.op === 'in' && f.col === 'author') || (f.op === 'ilike' && f.col === 'repo_url')
        )
        const isStars = req.filters.some((f) => f.op === 'eq' && f.col === 'quarantined')
        req.source = isHighTrust ? 'high-trust' : isStars ? 'stars' : 'other'
        return execute(req, preds).then(resolve, reject)
      },
    }
    return b
  }

  const client = {
    rpc(fn: string, args: Record<string, unknown>) {
      rpcCalls.push({ fn, args })
      const thrown = options.rpcThrow?.(fn, args)
      if (thrown) return Promise.reject(new Error(thrown))
      return Promise.resolve((options.rpcReply ?? defaultRpcReply)(fn, args))
    },
    from(table: string) {
      if (table !== 'skills') throw new Error(`fake: unexpected table ${table}`)
      return {
        select(cols: string, opts?: { count?: string }) {
          return builder(cols, opts?.count === 'exact')
        },
      }
    },
  } as unknown as SupabaseClient
  return { client, requests, rpcCalls }
}

export function makeRow(i: number, over: Partial<FakeSkillRow> = {}): FakeSkillRow {
  return {
    id: `id-${String(i).padStart(7, '0')}`,
    author: 'someone',
    name: `skill-${i}`,
    repo_url: `https://github.com/someone/repo-${i}`,
    quarantined: false,
    installable: true,
    stars: 1,
    ...over,
  }
}

/** One installable=false row in each of the first `count` verified repos (default: all). */
export function verifiedSeed(count = HIGH_TRUST_AUTHORS.length): FakeSkillRow[] {
  return HIGH_TRUST_AUTHORS.slice(0, count).map((a, i) =>
    makeRow(900000 + i, {
      author: a.owner,
      name: 'seed-ver-' + i,
      repo_url: 'https://github.com/' + a.owner + '/' + a.repo + '/tree/main/seed',
      installable: false,
      stars: null,
    })
  )
}

/** Distinct lowercased verified base URLs: what the builder sends as `p_repo_urls`. */
export const VERIFIED_URL_COUNT = new Set(
  HIGH_TRUST_AUTHORS.map((a) => ('https://github.com/' + a.owner + '/' + a.repo).toLowerCase())
).size
