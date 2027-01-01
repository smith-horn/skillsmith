/**
 * SMI-7368 (ADR-187) -- one kernel file lock for the host tooling's Node
 * locks, the twin of `scripts/lib/kernel-lock.sh`.
 *
 * A kernel lock belongs to an open file description. The kernel frees it when
 * the last descriptor on that description closes, on any exit including
 * SIGKILL, so there is no owner PID file and no stale-holder reclaim to get
 * wrong. Node opens files close-on-exec, so children the holder spawns don't
 * inherit the lock fd unless it is passed to them on purpose; one that is
 * given it holds the lock until it exits.
 *
 * API (every function takes an optional last `deps` argument, see
 * KernelLockDeps; the defaults are Node's own):
 *   acquireKernelLockSync(file, waitMs)  blocks for up to waitMs
 *   acquireKernelLock(file, waitMs)      async: the event loop keeps running
 *   kernelLockStillHeld(fd, file)        true if fd is still the file at file
 *   releaseKernelLock(fd)                close fd
 *   kernelLockTool()                     'flock' | 'lockf' | null
 *
 * Acquire opens `file` ('a', mode 0o600) and runs `flock -n 3` / `flock -w S
 * 3` (Linux) or `lockf -s -t S 3` (macOS, S in whole seconds rounded down, so
 * the tool never waits past the deadline) on that fd passed as the tool's fd
 * 3. The deadline starts before tool detection, so detection time counts
 * against waitMs. After exit 0 it checks that the locked fd is still the file
 * at `file` (dev and inode); if the file was unlinked or replaced while it
 * waited, it closes the fd and retries within the same deadline.
 *
 * Failures: `busy` (held until the deadline), `no-tool` (detection concluded
 * that no tool works, or the `none` seam), `error` (anything else: its detail
 * says why). An `error` from a detection that could not decide also carries
 * `inconclusive: true`, so a caller can advise a retry instead of a repair.
 * A tool that detection accepted but that is no longer on PATH at acquire time
 * is an `error` too, never `no-tool`: detection found it, so "install a tool"
 * would be wrong advice.
 */

import {
  LOCKF_CANTCREAT,
  TOOL_GRACE_MS,
  busyStatus,
  compareIdentity,
  errCode,
  runToolAsync,
  runToolSync,
  safeClose,
  withDefaults,
  type KernelLockDeps,
  type KernelLockTool,
  type ToolOutcome,
} from './kernel-lock.run.js'
import { detectKernelLockTool, type KernelLockDetection } from './kernel-lock.probe.js'

export type {
  KernelLockChild,
  KernelLockDeps,
  KernelLockFileIdentity,
  KernelLockSyncResult,
  KernelLockTool,
} from './kernel-lock.run.js'
export type { KernelLockDetection } from './kernel-lock.probe.js'

export type KernelLockResult =
  | { ok: true; fd: number }
  | { ok: false; reason: 'busy' }
  | { ok: false; reason: 'no-tool' }
  | { ok: false; reason: 'error'; detail: string; inconclusive?: true }

type Failure = Exclude<KernelLockResult, { ok: true }>

const BUSY: Failure = { ok: false, reason: 'busy' }
const NO_TOOL: Failure = { ok: false, reason: 'no-tool' }
const error = (detail: string): Failure => ({ ok: false, reason: 'error', detail })

/** null when the tool's outcome is a candidate success (exit 0). */
function mapOutcome(tool: KernelLockTool, o: ToolOutcome): Failure | null {
  switch (o.kind) {
    case 'exit':
      if (o.status === 0) return null
      if (o.status === busyStatus(tool)) return BUSY
      if (tool === 'lockf' && o.status === LOCKF_CANTCREAT) {
        return error(`lockf: cannot open the lock file (status ${LOCKF_CANTCREAT})`)
      }
      return error(`${tool} exited with status ${o.status}`)
    case 'signal':
      return error(`${tool} was killed by ${o.signal}`)
    case 'timeout':
      return error(`${tool} did not return within ${o.ms} ms`)
    case 'absent':
      // Detection accepted this tool, so it existed: not no-tool (finding B).
      return error(`${tool} was detected but is no longer on PATH`)
    case 'spawn-error':
      return error(o.detail)
  }
}

/** Which tool this process uses, or null; probes once (see kernel-lock.probe.ts). */
export function kernelLockTool(deps?: Partial<KernelLockDeps>): KernelLockTool | null {
  return detectKernelLockTool(withDefaults(deps)).tool
}

/** The detection result with its reason, for callers that log why no tool works. */
export function kernelLockDetection(deps?: Partial<KernelLockDeps>): KernelLockDetection {
  return detectKernelLockTool(withDefaults(deps))
}

type Step = KernelLockResult | 'retry'

/** Pause between identity retries, so a file replaced over and over does not spawn a tool per loop. */
export const RETRY_PAUSE_MS = 25
const pauseFor = (deadline: number): number =>
  Math.max(0, Math.min(RETRY_PAUSE_MS, deadline - Date.now()))
const PAUSE_CELL = new Int32Array(new SharedArrayBuffer(4))

/** After exit 0: keep the fd only if it is still the file at `file`. */
function afterLocked(fd: number, file: string, d: KernelLockDeps): Step {
  const same = compareIdentity(fd, file, d)
  if (same === 'same') return { ok: true, fd }
  if (same === 'fd-error') return error('cannot inspect the locked fd')
  return 'retry'
}

/** One open-lock-verify attempt. The fd is closed unless success hands it over. */
function attemptSync(
  tool: KernelLockTool,
  file: string,
  deadline: number,
  d: KernelLockDeps
): Step {
  let fd: number | undefined
  let handedOver = false
  try {
    try {
      fd = d.openSync(file, 'a', 0o600)
    } catch (err) {
      return error(`cannot open ${file}: ${errCode(err)}`)
    }
    const waitMs = Math.max(0, deadline - Date.now())
    const hardMs = Math.max(1, waitMs) + TOOL_GRACE_MS
    const failure = mapOutcome(tool, runToolSync(tool, fd, waitMs, hardMs, d))
    if (failure) return failure
    const step = afterLocked(fd, file, d)
    handedOver = step !== 'retry' && step.ok
    return step
  } catch (err) {
    return error(`kernel lock: ${errCode(err)}`)
  } finally {
    if (fd !== undefined && !handedOver) safeClose(fd, d)
  }
}

async function attemptAsync(
  tool: KernelLockTool,
  file: string,
  deadline: number,
  d: KernelLockDeps
): Promise<Step> {
  let fd: number | undefined
  let handedOver = false
  try {
    try {
      fd = d.openSync(file, 'a', 0o600)
    } catch (err) {
      return error(`cannot open ${file}: ${errCode(err)}`)
    }
    const waitMs = Math.max(0, deadline - Date.now())
    const hardMs = Math.max(1, waitMs) + TOOL_GRACE_MS
    const outcome = await runToolAsync(tool, fd, waitMs, hardMs, d)
    const failure = mapOutcome(tool, outcome)
    if (failure) return failure
    const step = afterLocked(fd, file, d)
    handedOver = step !== 'retry' && step.ok
    return step
  } catch (err) {
    return error(`kernel lock: ${errCode(err)}`)
  } finally {
    if (fd !== undefined && !handedOver) safeClose(fd, d)
  }
}

const deadlineFor = (waitMs: number): number =>
  Date.now() + (Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0)

/**
 * The tool to use, or the failure to return. Only a conclusive detection is
 * `no-tool`: an inconclusive one (a hung or killed probe call, no temp dir)
 * says nothing about whether a tool exists, so it is an `error` with the
 * probe's detail, never advice to install a tool the host may already have.
 */
function toolOrFailure(d: KernelLockDeps): KernelLockTool | Failure {
  const det = detectKernelLockTool(d)
  if (det.tool) return det.tool
  if (det.conclusive) return NO_TOOL
  return { ok: false, reason: 'error', detail: det.detail, inconclusive: true }
}

/** Take the kernel lock on `file`, waiting up to `waitMs`. Blocks the thread. */
export function acquireKernelLockSync(
  file: string,
  waitMs: number,
  deps?: Partial<KernelLockDeps>
): KernelLockResult {
  const d = withDefaults(deps)
  const deadline = deadlineFor(waitMs) // before detection: its time counts against waitMs
  const tool = toolOrFailure(d)
  if (typeof tool !== 'string') return tool
  for (;;) {
    const step = attemptSync(tool, file, deadline, d)
    if (step !== 'retry') return step
    if (Date.now() >= deadline) return BUSY
    Atomics.wait(PAUSE_CELL, 0, 0, pauseFor(deadline))
  }
}

/**
 * Async twin of acquireKernelLockSync: the tool's wait runs in a child
 * process, so the event loop is not blocked. (Tool detection, once per
 * process, is synchronous and bounded at 5 s.)
 */
export async function acquireKernelLock(
  file: string,
  waitMs: number,
  deps?: Partial<KernelLockDeps>
): Promise<KernelLockResult> {
  const d = withDefaults(deps)
  const deadline = deadlineFor(waitMs) // before detection: its time counts against waitMs
  const tool = toolOrFailure(d)
  if (typeof tool !== 'string') return tool
  for (;;) {
    const step = await attemptAsync(tool, file, deadline, d)
    if (step !== 'retry') return step
    if (Date.now() >= deadline) return BUSY
    await new Promise((r) => setTimeout(r, pauseFor(deadline)))
  }
}

/**
 * The identity check alone: true while `fd` is still the file at `file`.
 * Callers run it immediately before each protected write; false means the
 * lock file was unlinked or replaced and another process may hold the new one.
 */
export function kernelLockStillHeld(
  fd: number,
  file: string,
  deps?: Partial<KernelLockDeps>
): boolean {
  return compareIdentity(fd, file, withDefaults(deps)) === 'same'
}

/** Release the lock by closing its fd. */
export function releaseKernelLock(fd: number, deps?: Partial<KernelLockDeps>): void {
  safeClose(fd, withDefaults(deps))
}
