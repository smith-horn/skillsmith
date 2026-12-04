/**
 * SMI-7325 plan section 6, Step B: read-only re-check of stale quarantines (classification, snapshot
 * parsing, token-budget reservation, tree lookup). No database access; GitHub only through an
 * injected `gh api -i` exec, so `gh` holds the credential. All I/O is injected (`AuditDeps`).
 */

import { parseSkillMdUrl } from './_shared/skill-md-fetch.ts'
import { storedLocation } from './recheck.outcomes.ts'
import type { RefSource } from './recheck.outcomes.ts'

export type ExecFn = (args: string[]) => Promise<{ stdout: string; code: number }>

export type AuditClass =
  | 'present-at-stored-ref'
  | 'symlink-at-stored-ref'
  | 'other-mode-at-stored-ref'
  | 'stored-ref-missing'
  | 'path-missing-at-stored-ref'
  | 'repo-404'
  | 'repo-451'
  | 'truncated'
  | 'fetch-failed'
  | 'ref_ambiguous'

export interface SnapshotRow {
  line: number
  id: string
  repo_url: string
  skill_path: string
  quarantine_reason: string
  last_seen_at: string
  updated_at: string
}

export interface AuditRecord {
  id: string
  line: number
  class: AuditClass
  ref: string | null
  ref_source: RefSource
  ref_ambiguous: boolean
  repo_url: string
  skill_path: string
  quarantine_reason: string
  last_seen_at: string
  updated_at: string
  wave3_hints?: string[]
  detail?: string
}

export const MAX_CONCURRENCY = 4
export const RETRY_DELAY_MS = 2000
const MAX_HINTS = 20

/** Why a run stopped early; the checkpoint is written and the run can be resumed. */
export class StopRun extends Error {
  constructor(
    readonly reason: 'budget' | 'rate-limited' | 'no-header' | 'no-response',
    message: string
  ) {
    super(message)
    this.name = 'StopRun'
  }
}

/** Parse the TSV snapshot (`id, repo_url, skill_path, reason, last_seen_at, updated_at`). */
export function parseSnapshot(text: string): SnapshotRow[] {
  const rows: SnapshotRow[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\r$/, '')
    if (raw.trim() === '') continue
    const f = raw.split('\t')
    if (f.length !== 6) {
      throw new Error(`snapshot line ${i + 1}: expected 6 tab-separated columns, got ${f.length}`)
    }
    const [id, repo_url, skill_path, quarantine_reason, last_seen_at, updated_at] = f
    rows.push({
      line: i + 1,
      id,
      repo_url,
      skill_path,
      quarantine_reason,
      last_seen_at,
      updated_at,
    })
  }
  return rows
}

/** Parse the checkpoint file: the last completed line number (0 when absent or empty). */
export function parseCheckpoint(text: string | null): number {
  if (text === null || text.trim() === '') return 0
  const n = Number(text.trim())
  if (!Number.isInteger(n) || n < 0) throw new Error(`checkpoint is not a line number: ${text}`)
  return n
}

export interface GhResponse {
  status: number
  remaining: number | null
  body: string
}

/** Parse `gh api -i` stdout: status line, headers, blank line, body. Null when no status line. */
export function parseGhResponse(stdout: string): GhResponse | null {
  const m = /^HTTP\/\S+\s+(\d{3})/.exec(stdout)
  if (!m) return null
  const sep = /\r?\n\r?\n/.exec(stdout)
  const head = sep ? stdout.slice(0, sep.index) : stdout
  const body = sep ? stdout.slice(sep.index + sep[0].length) : ''
  const h = /^x-ratelimit-remaining:\s*(\d+)\s*$/im.exec(head)
  return { status: Number(m[1]), remaining: h ? Number(h[1]) : null, body }
}

/**
 * Request gate. Before dispatching ANY request it requires
 * `H - in_flight - 1 >= reserve`, where H is the latest `x-ratelimit-remaining`
 * minus the requests dispatched after it was read. At most MAX_CONCURRENCY requests are
 * in flight, and only one until a header has been seen.
 */
export class Gate {
  private base: number | null = null
  private baseAt = 0
  private dispatched = 0
  private inFlight = 0
  private waiters: Array<() => void> = []
  stopped: StopRun | null = null

  constructor(
    private readonly exec: ExecFn,
    private readonly reserve: number,
    private readonly sleep: (ms: number) => Promise<void>
  ) {}

  private wake(): void {
    const w = this.waiters
    this.waiters = []
    for (const f of w) f()
  }

  private halt(e: StopRun): StopRun {
    this.stopped ??= e
    this.wake()
    return this.stopped
  }

  private async acquire(): Promise<void> {
    for (;;) {
      if (this.stopped) throw this.stopped
      const serial = this.base === null && this.inFlight > 0
      if (this.inFlight >= MAX_CONCURRENCY || serial) {
        await new Promise<void>((r) => this.waiters.push(r))
        continue
      }
      if (this.base !== null) {
        const h = this.base - (this.dispatched - this.baseAt)
        if (h - this.inFlight - 1 < this.reserve) {
          throw this.halt(
            new StopRun(
              'budget',
              `reserve ${this.reserve} would be crossed (H=${h}, in_flight=${this.inFlight})`
            )
          )
        }
      }
      this.dispatched++
      this.inFlight++
      return
    }
  }

  /** GET one API path through `gh api -i`. Returns the final response; throws StopRun to stop. */
  async get(path: string): Promise<{ status: number; body: string } | null> {
    let noResponse = false
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.acquire()
      let res: GhResponse | null = null
      try {
        const out = await this.exec(['api', '-i', path])
        res = parseGhResponse(out.stdout)
      } catch {
        res = null
      }
      if (res && res.remaining !== null) {
        this.base = res.remaining
        this.baseAt = this.dispatched
      }
      this.inFlight--
      this.wake()
      if (res && res.remaining === null) {
        throw this.halt(new StopRun('no-header', `no x-ratelimit-remaining header on ${path}`))
      }
      if (res && (res.status === 403 || res.status === 429)) {
        throw this.halt(new StopRun('rate-limited', `HTTP ${res.status} on ${path}`))
      }
      noResponse = res === null
      const retryable = res === null || res.status >= 500
      if (!retryable) return { status: res!.status, body: res!.body }
      if (attempt === 0) await this.sleep(RETRY_DELAY_MS)
    }
    // After the retry: a 5xx is an answer (row fetch-failed); NO answer (gh missing/offline) stops the run.
    if (noResponse) {
      throw this.halt(
        new StopRun('no-response', `no HTTP response from gh api for ${path} after a retry`)
      )
    }
    return null
  }
}

interface TreeEntry {
  path: string
  mode: string
  type: string
}
interface TreeResult {
  kind: 'ok' | 'missing' | 'failed'
  entries: TreeEntry[]
  truncated: boolean
}
type RepoResult =
  | { kind: 'ok'; defaultBranch: string }
  | { kind: 'repo-404' }
  | { kind: 'repo-451' }
  | { kind: 'failed' }

function parseTree(body: string): TreeResult {
  try {
    const j = JSON.parse(body) as { tree?: TreeEntry[]; truncated?: boolean }
    return { kind: 'ok', entries: j.tree ?? [], truncated: j.truncated === true }
  } catch {
    return { kind: 'failed', entries: [], truncated: false }
  }
}

/** Memoized GitHub lookups: one repo call per repo, one tree call per (repo, ref). */
export class GitHubLookup {
  private repos = new Map<string, Promise<RepoResult>>()
  private trees = new Map<string, Promise<TreeResult>>()
  constructor(private readonly gate: Gate) {}

  repo(owner: string, repo: string): Promise<RepoResult> {
    const key = `${owner}/${repo}`
    let p = this.repos.get(key)
    if (!p) {
      p = this.fetchRepo(owner, repo)
      this.repos.set(key, p)
    }
    return p
  }

  private async fetchRepo(owner: string, repo: string): Promise<RepoResult> {
    const r = await this.gate.get(`/repos/${owner}/${repo}`)
    if (!r) return { kind: 'failed' }
    if (r.status === 404) return { kind: 'repo-404' }
    if (r.status === 451) return { kind: 'repo-451' }
    if (r.status !== 200) return { kind: 'failed' }
    try {
      const j = JSON.parse(r.body) as { default_branch?: string }
      return j.default_branch ? { kind: 'ok', defaultBranch: j.default_branch } : { kind: 'failed' }
    } catch {
      return { kind: 'failed' }
    }
  }

  tree(owner: string, repo: string, ref: string): Promise<TreeResult> {
    const key = `${owner}/${repo}@${ref}`
    let p = this.trees.get(key)
    if (!p) {
      p = this.fetchTree(owner, repo, ref)
      this.trees.set(key, p)
    }
    return p
  }

  private async fetchTree(owner: string, repo: string, ref: string): Promise<TreeResult> {
    const r = await this.gate.get(
      `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`
    )
    if (!r) return { kind: 'failed', entries: [], truncated: false }
    if (r.status === 404 || r.status === 409 || r.status === 422) {
      return { kind: 'missing', entries: [], truncated: false }
    }
    if (r.status !== 200) return { kind: 'failed', entries: [], truncated: false }
    return parseTree(r.body)
  }
}

function baseName(p: string): string {
  const parts = p.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

/** Default-tree SKILL.md paths whose parent directory has the same basename: hints, never verdicts. */
export function wave3Hints(entries: TreeEntry[], storedPath: string): string[] {
  const dir = baseName(storedPath.replace(/\/?SKILL\.md$/, ''))
  if (dir === '') return []
  const hits: string[] = []
  for (const e of entries) {
    if (e.type !== 'blob' || !/(^|\/)SKILL\.md$/.test(e.path)) continue
    const parent = baseName(e.path.replace(/\/?SKILL\.md$/, ''))
    if (parent === dir) hits.push(e.path)
  }
  return hits.sort().slice(0, MAX_HINTS)
}

/** Classify one snapshot row. Throws StopRun when the gate stops the run. */
export async function classifyRow(row: SnapshotRow, gh: GitHubLookup): Promise<AuditRecord> {
  const parsed = parseSkillMdUrl(row.repo_url, row.skill_path === '' ? null : row.skill_path)
  const loc = storedLocation({
    repo_url: row.repo_url,
    skill_path: row.skill_path === '' ? null : row.skill_path,
  } as Parameters<typeof storedLocation>[0])
  // A `tree/<a>/<b>/...` URL may name a slashed ref `a/b`; that matters only if `a` does not resolve.
  const possibleSlashedRef = loc.ref_source === 'tree-url' && parsed !== null && parsed.dir !== ''
  const rec: AuditRecord = {
    id: row.id,
    line: row.line,
    class: 'fetch-failed',
    ref: loc.ref,
    ref_source: loc.ref_source,
    ref_ambiguous: false,
    repo_url: row.repo_url,
    skill_path: row.skill_path,
    quarantine_reason: row.quarantine_reason,
    last_seen_at: row.last_seen_at,
    updated_at: row.updated_at,
  }
  if (!parsed) return { ...rec, detail: 'unparseable-url' }

  const repo = await gh.repo(parsed.owner, parsed.repo)
  if (repo.kind === 'repo-404') return { ...rec, class: 'repo-404' }
  if (repo.kind === 'repo-451') return { ...rec, class: 'repo-451' }
  if (repo.kind === 'failed') return { ...rec, detail: 'repo-fetch-failed' }

  const storedRef = loc.ref ?? repo.defaultBranch
  const stored = await gh.tree(parsed.owner, parsed.repo, storedRef)
  const dflt =
    storedRef === repo.defaultBranch
      ? stored
      : await gh.tree(parsed.owner, parsed.repo, repo.defaultBranch)

  let cls: AuditClass
  if (stored.kind === 'failed') {
    return { ...rec, detail: 'tree-fetch-failed' }
  } else if (stored.kind === 'missing') {
    cls = 'stored-ref-missing'
  } else {
    const hit = stored.entries.find((e) => e.path === loc.stored_path)
    if (hit && hit.mode === '120000') cls = 'symlink-at-stored-ref'
    else if (hit && hit.mode === '100644' && hit.type === 'blob') cls = 'present-at-stored-ref'
    else if (hit) cls = 'other-mode-at-stored-ref'
    else cls = stored.truncated ? 'truncated' : 'path-missing-at-stored-ref'
  }

  const missing = cls === 'path-missing-at-stored-ref' || cls === 'stored-ref-missing'
  const ambiguous = possibleSlashedRef && stored.kind === 'missing'
  if (ambiguous) cls = 'ref_ambiguous'
  const out: AuditRecord = { ...rec, class: cls, ref_ambiguous: ambiguous }
  if (missing && dflt.kind === 'ok') {
    const hints = wave3Hints(dflt.entries, loc.stored_path)
    if (hints.length > 0) out.wave3_hints = hints
  }
  return out
}

const ID_TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/

export interface RestoreLists {
  a: string[]
  b: string[]
  unusableIds: string[]
}

/**
 * List A: present-at-stored-ref, reason exactly 'stale', not ref_ambiguous.
 * List B: present-at-stored-ref, reason starting 'Repository deleted'. A symlink row is in neither.
 * Ids the `--ids-file` parser would refuse are held back (reported), never written.
 */
export function buildRestoreLists(records: AuditRecord[]): RestoreLists {
  const lists: RestoreLists = { a: [], b: [], unusableIds: [] }
  for (const r of records) {
    if (r.class !== 'present-at-stored-ref') continue
    const inA = r.quarantine_reason === 'stale' && !r.ref_ambiguous
    const inB = r.quarantine_reason.startsWith('Repository deleted')
    if (!inA && !inB) continue
    if (!ID_TOKEN_RE.test(r.id)) {
      lists.unusableIds.push(r.id)
      continue
    }
    if (inA) lists.a.push(r.id)
    else lists.b.push(r.id)
  }
  return lists
}

export function summarize(records: AuditRecord[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const r of records) counts[r.class] = (counts[r.class] ?? 0) + 1
  return counts
}

export interface AuditDeps {
  readFile: (path: string) => Promise<string | null>
  writeFile: (path: string, data: string) => Promise<void>
  appendFile: (path: string, data: string) => Promise<void>
  exec: ExecFn
  sleep: (ms: number) => Promise<void>
  log: (line: string) => void
}

export interface AuditOptions {
  inPath: string
  outPath: string
  checkpointPath: string
  reserve: number
}

export interface AuditResult {
  completed: boolean
  stopped: StopRun | null
  lastLine: number
  total: number
}

async function trimOut(deps: AuditDeps, outPath: string, checkpoint: number): Promise<void> {
  const text = (await deps.readFile(outPath)) ?? ''
  const kept = text
    .split('\n')
    .filter((l) => l !== '' && (JSON.parse(l) as AuditRecord).line <= checkpoint)
  await deps.writeFile(outPath, kept.map((l) => `${l}\n`).join(''))
}

/** Run the audit: resume from the checkpoint, classify in order, write output + restore lists. */
export async function runAudit(deps: AuditDeps, opts: AuditOptions): Promise<AuditResult> {
  const snapshot = await deps.readFile(opts.inPath)
  if (snapshot === null) throw new Error(`snapshot not readable: ${opts.inPath}`)
  const rows = parseSnapshot(snapshot)
  const checkpoint = parseCheckpoint(await deps.readFile(opts.checkpointPath))
  deps.log(`total rows: ${rows.length}`)
  if (checkpoint > 0) {
    deps.log(`resuming after line ${checkpoint}`)
    await trimOut(deps, opts.outPath, checkpoint)
  } else {
    await deps.writeFile(opts.outPath, '')
  }

  const gate = new Gate(deps.exec, opts.reserve, deps.sleep)
  const gh = new GitHubLookup(gate)
  const pending = rows.filter((r) => r.line > checkpoint)
  let lastLine = checkpoint
  let stopped: StopRun | null = null

  for (let i = 0; i < pending.length && !stopped; i += MAX_CONCURRENCY) {
    const batch = pending.slice(i, i + MAX_CONCURRENCY)
    const settled = await Promise.allSettled(batch.map((r) => classifyRow(r, gh)))
    const done: AuditRecord[] = []
    let failure: unknown = null
    for (const s of settled) {
      if (s.status !== 'fulfilled') {
        failure = s.reason
        break
      }
      done.push(s.value)
    }
    if (done.length > 0) {
      await deps.appendFile(opts.outPath, done.map((r) => `${JSON.stringify(r)}\n`).join(''))
      lastLine = done[done.length - 1].line
      await deps.writeFile(opts.checkpointPath, `${lastLine}\n`)
    }
    if (failure instanceof StopRun) stopped = failure
    else if (failure) throw failure
  }

  const all = ((await deps.readFile(opts.outPath)) ?? '')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as AuditRecord)
  const lists = buildRestoreLists(all)
  await deps.writeFile(`${opts.outPath}.restore-a.txt`, lists.a.map((x) => `${x}\n`).join(''))
  await deps.writeFile(`${opts.outPath}.restore-b.txt`, lists.b.map((x) => `${x}\n`).join(''))

  const hintCount = all.filter((r) => r.wave3_hints !== undefined).length
  const counts = summarize(all)
  deps.log(`classified ${all.length} of ${rows.length} rows${stopped ? ' (STOPPED)' : ''}`)
  for (const k of Object.keys(counts).sort()) deps.log(`  ${k}: ${counts[k]}`)
  deps.log(`ref_ambiguous flagged: ${all.filter((r) => r.ref_ambiguous).length}`)
  deps.log(`wave3 hints (rows with hints): ${hintCount}`)
  deps.log(`restore list A: ${lists.a.length}, list B: ${lists.b.length}`)
  if (lists.unusableIds.length > 0) {
    deps.log(`ids refused by --ids-file format, held back: ${lists.unusableIds.length}`)
  }
  if (stopped)
    deps.log(`STOPPED (${stopped.reason}): ${stopped.message}; checkpoint line ${lastLine}`)
  return { completed: !stopped, stopped, lastLine, total: rows.length }
}
