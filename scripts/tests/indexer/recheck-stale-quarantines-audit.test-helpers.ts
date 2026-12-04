/**
 * Synthetic fixtures for recheck-stale-quarantines-audit.test.ts (SMI-7325, T19).
 * Every repo name is an invented `acme`/`example` name; no third-party content.
 */

import type { AuditDeps, ExecFn } from '../../indexer/recheck-stale-quarantines-audit.lib.ts'

export interface FakeTree {
  entries: Array<{ path: string; mode: string; type: string }>
  truncated?: boolean
}

export interface FakeRepo {
  status?: number
  defaultBranch?: string
  /** ref -> tree; a ref that is absent answers 404. */
  trees: Record<string, FakeTree>
}

export interface FakeWorldOptions {
  /** x-ratelimit-remaining before the first request (stamped at DISPATCH time). */
  start?: number
  omitHeader?: boolean
  /** Return a status for this call, or undefined to answer normally. */
  override?: (path: string, nth: number) => number | undefined
}

export interface FakeWorld {
  exec: ExecFn
  calls: string[]
  /** Highest number of requests in flight at once. */
  maxInFlight: number
  /** Lowest true remaining budget right after any dispatch. */
  minRemaining: number
}

export const blob = (path: string, mode = '100644') => ({ path, mode, type: 'blob' })

export function makeWorld(repos: Record<string, FakeRepo>, opts: FakeWorldOptions = {}): FakeWorld {
  const start = opts.start ?? 5000
  const world: FakeWorld = {
    exec: async () => ({ stdout: '', code: 1 }),
    calls: [],
    maxInFlight: 0,
    minRemaining: start,
  }
  let inFlight = 0
  world.exec = async (args) => {
    const path = args[2]
    const nth = world.calls.length + 1
    world.calls.push(path)
    inFlight++
    world.maxInFlight = Math.max(world.maxInFlight, inFlight)
    // The server counts the request when it is received, i.e. at dispatch, but the answer
    // arrives later and out of order: a late answer carries an already-stale number.
    const remaining = start - nth
    world.minRemaining = Math.min(world.minRemaining, remaining)
    await new Promise((r) => setTimeout(r, (nth * 7) % 5))
    inFlight--
    const m = /^\/repos\/([^/]+)\/([^/]+)(?:\/git\/trees\/([^?]+))?/.exec(path)
    const repo = m ? repos[`${m[1]}/${m[2]}`] : undefined
    let status = 404
    let body = '{"message":"Not Found"}'
    if (repo && !m![3]) {
      status = repo.status ?? 200
      body = JSON.stringify({ default_branch: repo.defaultBranch ?? 'main' })
    } else if (repo && m![3]) {
      const tree = repo.trees[decodeURIComponent(m![3])]
      if (tree) {
        status = 200
        body = JSON.stringify({ tree: tree.entries, truncated: tree.truncated === true })
      }
    }
    status = opts.override?.(path, nth) ?? status
    const header = opts.omitHeader ? '' : `X-RateLimit-Remaining: ${remaining}\r\n`
    return {
      stdout: `HTTP/2.0 ${status} X\r\nContent-Type: application/json\r\n${header}\r\n${body}`,
      code: status < 400 ? 0 : 1,
    }
  }
  return world
}

export interface MemFs {
  files: Map<string, string>
  deps: (exec: ExecFn, events?: string[], sleeps?: number[]) => AuditDeps
}

export function makeFs(initial: Record<string, string> = {}): MemFs {
  const files = new Map(Object.entries(initial))
  return {
    files,
    deps: (exec, events, sleeps) => ({
      readFile: async (p) => files.get(p) ?? null,
      writeFile: async (p, d) => void files.set(p, d),
      appendFile: async (p, d) => void files.set(p, (files.get(p) ?? '') + d),
      exec: (args) => {
        events?.push(`exec ${args[2]}`)
        return exec(args)
      },
      sleep: async (ms) => void sleeps?.push(ms),
      log: (l) => void events?.push(`log ${l}`),
    }),
  }
}

export interface RowSpec {
  id: string
  repo_url: string
  skill_path?: string
  reason?: string
}

export const tsv = (rows: RowSpec[]): string =>
  rows
    .map((r) =>
      [r.id, r.repo_url, r.skill_path ?? '', r.reason ?? 'stale', '2026-11-01', '2026-12-02'].join(
        '\t'
      )
    )
    .join('\n') + '\n'

export const lines = (text: string | undefined): string[] =>
  (text ?? '').split('\n').filter((l) => l !== '')
