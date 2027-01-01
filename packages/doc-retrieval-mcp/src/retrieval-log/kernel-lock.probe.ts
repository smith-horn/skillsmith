/**
 * SMI-7368 (ADR-187) -- tool detection for the Node kernel-lock helper,
 * mirroring `scripts/lib/kernel-lock.sh`.
 *
 * A candidate (`flock` on PATH, else `lockf`) is accepted only after an
 * exclusion probe on a temp file: a holder locks it, a contender on a second
 * open must get the tool's busy status, and after the holder closes the
 * contender must acquire. Syntax alone is not enough: a usage-only `lockf`
 * (exit 64 for the fd form) and a tool that exits 0 without locking both fail.
 *
 * The shell probe needs a background holder process, a readiness marker and a
 * `done` handshake. Here the holder is this process's own open file
 * description, exactly as in production, so those are structural: the
 * contender runs only after the holder's tool call has returned 0, and the
 * holder stays locked until this code closes its fd after the contender
 * returns. What carries over unchanged: every tool call has a hard deadline
 * (2 s each, 5 s for the whole probe); a timed-out call is SIGKILLed with its
 * whole process group; the temp dir is removed on every path; and only a
 * conclusive result (accepted, or rejected/absent for every candidate) is
 * cached. An inconclusive probe fails this acquire as an `error` carrying
 * the probe's detail (not `no-tool`: it proves nothing about the tool), and
 * the next call probes again.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  busyStatus,
  defaultKernelLockDeps,
  errCode,
  runToolSync,
  safeClose,
  type KernelLockDeps,
  type KernelLockTool,
  type ToolOutcome,
} from './kernel-lock.run.js'

export const PROBE_CHILD_MS = 2000
export const PROBE_TOTAL_MS = 5000

type Verdict = 'accepted' | 'rejected' | 'absent' | 'inconclusive'
interface ProbeResult {
  verdict: Verdict
  detail: string
}

export interface KernelLockDetection {
  tool: KernelLockTool | null
  /** false when the probe could not decide; such a result is not cached. */
  conclusive: boolean
  detail: string
}

const describe = (o: ToolOutcome): string => {
  switch (o.kind) {
    case 'exit':
      return `status ${o.status}`
    case 'signal':
      return `killed by ${o.signal}`
    case 'timeout':
      return `timeout after ${o.ms} ms`
    case 'absent':
      return 'not found'
    case 'spawn-error':
      return o.detail
  }
}

/** Exclusion probe of one candidate; see the file header. */
export function probeTool(tool: KernelLockTool, deps: KernelLockDeps): ProbeResult {
  const start = Date.now()
  const result = (verdict: Verdict, detail: string): ProbeResult => ({
    verdict,
    detail: `exclusion probe of ${tool}: ${detail}`,
  })
  let dir: string
  try {
    dir = mkdtempSync(join(tmpdir(), 'skillsmith-kernel-lock-'))
  } catch (err) {
    return result('inconclusive', `cannot create a temp dir (${errCode(err)})`)
  }
  const fds: number[] = []
  try {
    const file = join(dir, 'lock')
    const open = (): number => {
      const fd = deps.openSync(file, 'a', 0o600)
      fds.push(fd)
      return fd
    }
    const run = (fd: number): ToolOutcome => {
      const ms = Math.min(PROBE_CHILD_MS, PROBE_TOTAL_MS - (Date.now() - start))
      if (ms <= 0) return { kind: 'timeout', ms: 0 }
      try {
        return runToolSync(tool, fd, 0, ms, deps)
      } catch (err) {
        return { kind: 'spawn-error', detail: `${tool}: spawn threw ${errCode(err)}` }
      }
    }
    const busy = busyStatus(tool)
    const isExit = (o: ToolOutcome, status: number): boolean =>
      o.kind === 'exit' && o.status === status

    let holder: number
    try {
      holder = open()
    } catch (err) {
      return result('inconclusive', `cannot create the probe lock file (${errCode(err)})`)
    }
    const h = run(holder)
    if (h.kind === 'absent') return result('absent', 'not found')
    if (h.kind === 'timeout') return result('inconclusive', 'holder never locked (timeout)')
    if (isExit(h, 64)) return result('rejected', 'the fd form is a usage error (status 64)')
    if (!isExit(h, 0)) {
      return result('inconclusive', `failed on an uncontended file (${describe(h)})`)
    }

    let contender: number
    try {
      contender = open()
    } catch (err) {
      return result('inconclusive', `cannot reopen the probe lock file (${errCode(err)})`)
    }
    const c1 = run(contender)
    if (c1.kind === 'timeout') return result('inconclusive', 'contender never returned (timeout)')
    if (isExit(c1, 64)) return result('rejected', 'the fd form is a usage error (status 64)')
    // The holder's lock lives on this process's own fd, which is still open:
    // a contender that acquires proves the tool does not exclude.
    if (isExit(c1, 0)) return result('rejected', 'let a second open lock a held file')
    if (!isExit(c1, busy)) return result('inconclusive', `contender failed (${describe(c1)})`)

    // Release the holder; the contender must now acquire.
    fds.splice(fds.indexOf(holder), 1)
    safeClose(holder, deps)
    const c2 = run(contender)
    if (isExit(c2, 0)) return result('accepted', 'excluded, then acquired after release')
    if (isExit(c2, busy)) return result('rejected', 'stayed busy after the holder released')
    return result('inconclusive', `second contender failed (${describe(c2)})`)
  } finally {
    for (const fd of fds) safeClose(fd, deps)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // best effort: a leftover empty temp dir is harmless
    }
  }
}

let cache: { key: string; tool: KernelLockTool | null; detail: string } | null = null

/**
 * True when every dep is Node's own. Only such a probe may write the cache:
 * a verdict reached through injected fakes describes the fakes, not this host,
 * and caching it would hand it to every later caller on the same PATH.
 */
function usesDefaultDeps(deps: KernelLockDeps): boolean {
  return (Object.keys(defaultKernelLockDeps) as (keyof KernelLockDeps)[]).every(
    (k) => deps[k] === defaultKernelLockDeps[k]
  )
}

/**
 * Which kernel lock tool works on this host, probed once per process (per
 * seam and PATH) and cached when conclusive.
 *
 * Test seam, honoured only with SKILLSMITH_KERNEL_LOCK_TEST=1:
 *   SKILLSMITH_KERNEL_LOCK_FORCE_TOOL=none   behave as if no tool exists
 *   SKILLSMITH_KERNEL_LOCK_FORCE_TOOL=lockf  skip flock
 */
export function detectKernelLockTool(deps: KernelLockDeps): KernelLockDetection {
  const force =
    process.env.SKILLSMITH_KERNEL_LOCK_TEST === '1'
      ? (process.env.SKILLSMITH_KERNEL_LOCK_FORCE_TOOL ?? '')
      : ''
  if (force === 'none') {
    return { tool: null, conclusive: true, detail: 'SKILLSMITH_KERNEL_LOCK_FORCE_TOOL=none' }
  }
  const key = `${force}:${process.env.PATH ?? ''}`
  if (cache && cache.key === key) {
    return { tool: cache.tool, conclusive: true, detail: cache.detail }
  }
  const cacheable = usesDefaultDeps(deps)
  const candidates: KernelLockTool[] = force === 'lockf' ? ['lockf'] : ['flock', 'lockf']
  const notes: string[] = []
  for (const candidate of candidates) {
    const probe = probeTool(candidate, deps)
    if (probe.verdict === 'accepted') {
      if (cacheable) cache = { key, tool: candidate, detail: probe.detail }
      return { tool: candidate, conclusive: true, detail: probe.detail }
    }
    if (probe.verdict === 'inconclusive') {
      return { tool: null, conclusive: false, detail: probe.detail }
    }
    notes.push(probe.detail)
  }
  const detail = `no kernel lock tool (flock or lockf fd form): ${notes.join('; ')}`
  if (cacheable) cache = { key, tool: null, detail }
  return { tool: null, conclusive: true, detail }
}
