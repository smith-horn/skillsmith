/**
 * SMI-7325: shared harness for the recheck stuck-row tests (recheck.stuck-rows.test.ts,
 * recheck.deferrals.test.ts). Not a `*.test.ts` file, so vitest does not collect it.
 *
 * Two doubles:
 *  - `makeStuckDb`: a STATEFUL Supabase double. Pass-1 rows are served through the real keyset
 *    semantics of `recheck_pass1_page`; a `skills` UPDATE applies only when every `.eq()` filter
 *    matches the row's CURRENT state (like the database), so "no skills row changed" is a property
 *    of what the double's rows hold afterwards, not of which calls were attempted.
 *  - `stubFetchByRepo`: routes the Contents API fetch by repo name to a clean file, one of the
 *    measured deterministic shapes (synthetic fixtures), a 404, or a 503.
 */

import { vi, type MockInstance } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { StaleQuarantinedRow } from '../../indexer/revalidate-stale-quarantines.ts'
import { CLEAN_CONTENT, makeRow } from './recheck.test-helpers.ts'
import { fixture } from './skill-md-fetch.cases.ts'

export type RepoSpec = 'clean' | 'symlink' | 'submodule' | 'large' | 'legal451' | '404' | '503'

/** A pass-1 row whose repo_url names `repo` (the fetch stub keys on it). */
export function liveRow(
  repo: string,
  overrides: Partial<StaleQuarantinedRow> = {}
): StaleQuarantinedRow {
  return makeRow({
    id: `id-${repo}`,
    name: repo,
    repo_url: `https://github.com/acme/${repo}`,
    quarantined: false,
    last_seen_at: '2026-01-01T00:00:00.123456+00:00',
    ...overrides,
  })
}

function contentsResponse(spec: RepoSpec): Response {
  const base = { headers: { get: () => null } }
  switch (spec) {
    case 'clean':
      return {
        ...base,
        status: 200,
        json: async () => ({
          type: 'file',
          encoding: 'base64',
          content: Buffer.from(CLEAN_CONTENT, 'utf-8').toString('base64'),
        }),
      } as unknown as Response
    case 'symlink':
    case 'submodule':
    case 'large':
      return { ...base, status: 200, json: async () => fixture(spec) } as unknown as Response
    case 'legal451':
      return { ...base, status: 451, json: async () => fixture('legal451') } as unknown as Response
    case '404':
      return { ...base, status: 404, json: async () => ({}) } as unknown as Response
    case '503':
      return { ...base, status: 503, json: async () => ({}) } as unknown as Response
  }
}

/**
 * Stub `fetch`: the repo name in `/repos/acme/<repo>/contents/` picks the response.
 * Every row an `it` uses must be listed; an unlisted repo throws so a typo cannot pass quietly.
 */
export function stubFetchByRepo(specs: Record<string, RepoSpec>): MockInstance {
  return vi.spyOn(globalThis, 'fetch').mockImplementation((url: unknown) => {
    const m = /\/repos\/acme\/([^/]+)\/contents\//.exec(String(url))
    const spec = m ? specs[m[1]] : undefined
    if (!spec) throw new Error(`stubFetchByRepo: no spec for ${String(url)}`)
    return Promise.resolve(contentsResponse(spec))
  })
}

export interface StuckDbOptions {
  rows: StaleQuarantinedRow[]
  /** What `recheck_excluded_count` returns. */
  excludedCount?: number
  /** `recheck_record_deferrals` returns an error for every call. */
  recordError?: boolean
  /** Strikes `recheck_record_deferrals` reports per skill id (default 1). */
  strikesFor?: Record<string, number>
  /** A `skills` UPDATE for this id throws (drives a mid-run throw). */
  throwOnUpdateFor?: string
}

export interface StuckDb {
  db: SupabaseClient
  /** Every rpc call, in order. */
  rpcCalls: Array<[string, Record<string, unknown>]>
  /** Writes that CHANGED a skills row: {id, payload}. A guarded no-op update is not here. */
  applied: Array<{ id: string; payload: Record<string, unknown> }>
  /** All skills UPDATE attempts, applied or not. */
  updateAttempts: number
  /** The current state of each row. */
  state: Map<string, StaleQuarantinedRow>
}

/** `(a, b) > (c, d)` for a row-wise comparison where a NULL right side makes it unknown (false). */
function afterKey(r: StaleQuarantinedRow, seen: string | null, id: string | null): boolean {
  if (seen === null) return true
  const ts = Date.parse(r.last_seen_at ?? '')
  const cs = Date.parse(seen)
  if (ts !== cs) return ts > cs
  return id === null ? false : r.id > id
}

export function makeStuckDb(opts: StuckDbOptions): StuckDb {
  const state = new Map(opts.rows.map((r) => [r.id, { ...r }]))
  const handle: StuckDb = {
    db: null as unknown as SupabaseClient,
    rpcCalls: [],
    applied: [],
    updateAttempts: 0,
    state,
  }

  const db = {
    rpc(name: string, params: Record<string, unknown>) {
      handle.rpcCalls.push([name, params])
      switch (name) {
        case 'recheck_pass1_page': {
          const seen = (params.p_after_seen as string | null) ?? null
          const id = (params.p_after_id as string | null) ?? null
          const limit = Math.min(Number(params.p_limit), 1000)
          const page = [...state.values()]
            .filter((r) => r.quarantined === false && afterKey(r, seen, id))
            .sort(
              (a, b) =>
                Date.parse(a.last_seen_at ?? '') - Date.parse(b.last_seen_at ?? '') ||
                (a.id < b.id ? -1 : 1)
            )
            .slice(0, limit)
          return Promise.resolve({ data: page, error: null })
        }
        case 'recheck_excluded_count':
          return Promise.resolve({ data: opts.excludedCount ?? 0, error: null })
        case 'recheck_record_deferrals':
          if (opts.recordError) return Promise.resolve({ data: null, error: { message: 'boom' } })
          return Promise.resolve({
            data: (params.p_rows as Array<{ skill_id: string }>).map((r) => ({
              skill_id: r.skill_id,
              strikes: opts.strikesFor?.[r.skill_id] ?? 1,
            })),
            error: null,
          })
        case 'recheck_clear_deferrals':
          return Promise.resolve({ data: (params.p_ids as unknown[]).length, error: null })
        case 'get_recheck_sibling_candidates':
          return Promise.resolve({ data: [], error: null })
        default:
          // typosquat reference build etc.: fail-soft callers treat this as "unavailable".
          return Promise.resolve({ data: null, error: { message: `unsupported rpc ${name}` } })
      }
    },
    from(table: string) {
      if (table === 'audit_logs') return { insert: () => Promise.resolve({ error: null }) }
      return {
        select() {
          // The OFFSET loader (mode `off`): pass 1 serves the live rows; pass 2 (it adds `.or`) none.
          let usedOr = false
          const chain = {
            eq: () => chain,
            lt: () => chain,
            ilike: () => chain,
            or: () => {
              usedOr = true
              return chain
            },
            order: () => chain,
            range: (from: number, to: number) => {
              const live = [...state.values()]
                .filter((r) => r.quarantined === false)
                .sort((a, b) => (a.id < b.id ? -1 : 1))
              return Promise.resolve({ data: usedOr ? [] : live.slice(from, to + 1), error: null })
            },
          }
          return chain
        },
        update(payload: Record<string, unknown>) {
          handle.updateAttempts++
          const filters: Array<[string, unknown]> = []
          const chain = {
            eq(col: string, val: unknown) {
              filters.push([col, val])
              return chain
            },
            select() {
              const idFilter = filters.find(([c]) => c === 'id')
              const row = idFilter ? state.get(String(idFilter[1])) : undefined
              if (idFilter && opts.throwOnUpdateFor === idFilter[1]) {
                throw new Error('db double: forced update failure')
              }
              const matches =
                row !== undefined &&
                filters.every(([c, v]) => (row as unknown as Record<string, unknown>)[c] === v)
              if (!matches || !row) return Promise.resolve({ data: [], error: null })
              Object.assign(row, payload)
              handle.applied.push({ id: row.id, payload })
              return Promise.resolve({ data: [{ id: row.id }], error: null })
            },
          }
          return chain
        },
      }
    },
  }
  handle.db = db as unknown as SupabaseClient
  return handle
}

/** Parse the `recheck_row` JSON lines out of a console.log spy. */
export function recheckRowLines(log: MockInstance): Array<Record<string, unknown>> {
  return log.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.startsWith('{') && l.includes('"event":"recheck_row"'))
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}
