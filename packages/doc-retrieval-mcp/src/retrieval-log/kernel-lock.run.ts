/**
 * SMI-7368 (ADR-187) -- the tool-invocation layer of the Node kernel-lock
 * helper: dependency seams, running `flock`/`lockf` on a caller's fd, and the
 * file-identity check. `kernel-lock.ts` is the public API; this file and
 * `kernel-lock.probe.ts` are its internals.
 *
 * The lock belongs to the caller's open file description: the fd is passed to
 * the tool as its fd 3 (`flock -n 3`, `flock -w S 3`, `lockf -s -t S 3`), and
 * the lock stays with that description after the tool exits. It is freed when
 * the last descriptor on it closes, on any exit, including SIGKILL.
 */

import * as childProcess from 'node:child_process'
import type { SpawnOptions, SpawnSyncOptions } from 'node:child_process'
import * as fs from 'node:fs'

export type KernelLockTool = 'flock' | 'lockf'

/** dev and inode of a file; number or bigint, compared as strings. */
export interface KernelLockFileIdentity {
  dev: number | bigint
  ino: number | bigint
}

export interface KernelLockSyncResult {
  pid: number
  status: number | null
  signal: NodeJS.Signals | null
  error?: Error
}

/** The part of a ChildProcess the async runner uses. */
export interface KernelLockChild {
  pid?: number
  on(event: 'error', listener: (err: Error) => void): unknown
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
}

/** `detached` is honoured by spawnSync at runtime but missing from its type. */
export type KernelLockSpawnSyncOptions = SpawnSyncOptions & { detached?: boolean }

/**
 * Every system call the helper makes, injectable for tests (plan R2-5). The
 * defaults are Node's own; production code has no test-only branch.
 */
export interface KernelLockDeps {
  openSync: (path: string, flags: 'a', mode: number) => number
  closeSync: (fd: number) => void
  fstatSync: (fd: number) => KernelLockFileIdentity
  statSync: (path: string) => KernelLockFileIdentity
  spawnSync: (
    command: string,
    args: readonly string[],
    options: KernelLockSpawnSyncOptions
  ) => KernelLockSyncResult
  spawn: (command: string, args: readonly string[], options: SpawnOptions) => KernelLockChild
}

export const defaultKernelLockDeps: KernelLockDeps = {
  openSync: (path, flags, mode) => fs.openSync(path, flags, mode),
  closeSync: (fd) => fs.closeSync(fd),
  fstatSync: (fd) => fs.fstatSync(fd, { bigint: true }),
  statSync: (path) => fs.statSync(path, { bigint: true }),
  spawnSync: (command, args, options) => childProcess.spawnSync(command, [...args], options),
  spawn: (command, args, options) => childProcess.spawn(command, [...args], options),
}

export function withDefaults(deps?: Partial<KernelLockDeps>): KernelLockDeps {
  return { ...defaultKernelLockDeps, ...(deps ?? {}) }
}

/** Status each tool reports for "somebody else holds it". */
export function busyStatus(tool: KernelLockTool): number {
  return tool === 'lockf' ? 75 : 1
}

/** lockf's EX_CANTCREAT: the file could not be opened or created. */
export const LOCKF_CANTCREAT = 73

/** Extra time a tool gets beyond its own wait before it is killed as hung. */
export const TOOL_GRACE_MS = 2000

/**
 * The tool's own wait never runs past the caller's budget: flock takes
 * milliseconds, and lockf takes whole seconds rounded DOWN (so under 1 s it
 * does not wait at all). Rounding up could keep lockf waiting past the
 * deadline, which a caller racing an outer SIGTERM cannot afford.
 */
export function toolArgs(tool: KernelLockTool, waitMs: number): string[] {
  if (tool === 'flock') {
    return waitMs < 1 ? ['-n', '3'] : ['-w', (Math.floor(waitMs) / 1000).toFixed(3), '3']
  }
  return ['-s', '-t', String(Math.floor(Math.max(0, waitMs) / 1000)), '3']
}

export type ToolOutcome =
  | { kind: 'exit'; status: number }
  | { kind: 'signal'; signal: string }
  | { kind: 'timeout'; ms: number }
  | { kind: 'absent' }
  | { kind: 'spawn-error'; detail: string }

export function errCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  if (typeof code === 'string') return code
  return err instanceof Error ? err.message : String(err)
}

/**
 * SIGKILL a timed-out tool's whole process group. Tools run `detached`, so
 * each is its own group leader and every descendant it forked shares the
 * group, even after it is reparented. Called for a child that timed out, and
 * at exit for an async tool still running (see liveAsyncTools).
 * In the sync path spawnSync has already SIGKILLed and reaped the leader, so
 * this reaches the descendants it left behind. POSIX does not reuse a PID
 * while a process group with that ID still has members, so if any remain
 * the signal can only reach them. If none remain, the call is ESRCH unless
 * the PID was reused, in those few microseconds, by a new group leader.
 */
export function killGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // ESRCH: the group is already gone.
  }
}

/**
 * Async tools still running. They are detached (their own process group), so
 * a signal sent to this process's group never reaches them. When this process
 * exits, it kills each one's group itself, so a timed-out or still-waiting
 * tool (and anything it forked) does not outlive it. Node emits 'exit' only
 * for an exit it performs (process.exit, an empty event loop, a handled
 * signal that exits), never for SIGKILL or an unhandled SIGTERM. A tool
 * leaves the set when it exits, so a reused PID is never signalled.
 */
const liveAsyncTools = new Set<number>()
/** How many async tools are live right now (read-only; for tests and diagnostics). */
export function liveAsyncToolCount(): number {
  return liveAsyncTools.size
}
let exitHookInstalled = false
function trackAsyncTool(pid: number | undefined): void {
  if (!pid || pid <= 0) return
  liveAsyncTools.add(pid)
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.on('exit', () => {
    for (const p of liveAsyncTools) killGroup(p)
  })
}

const STDIO = (fd: number): ['ignore', 'ignore', 'ignore', number] => [
  'ignore',
  'ignore',
  'ignore',
  fd,
]

/** Run TOOL on FD (as fd 3), killed with its group after HARD_MS. */
export function runToolSync(
  tool: KernelLockTool,
  fd: number,
  waitMs: number,
  hardMs: number,
  deps: KernelLockDeps
): ToolOutcome {
  const options: KernelLockSpawnSyncOptions = {
    stdio: STDIO(fd),
    timeout: Math.max(1, hardMs),
    killSignal: 'SIGKILL',
    detached: true,
  }
  const r = deps.spawnSync(tool, toolArgs(tool, waitMs), options)
  if (r.error) {
    const code = errCode(r.error)
    if (code === 'ENOENT') return { kind: 'absent' }
    if (code === 'ETIMEDOUT') {
      killGroup(r.pid)
      return { kind: 'timeout', ms: hardMs }
    }
    return { kind: 'spawn-error', detail: `${tool}: ${code}` }
  }
  if (r.signal) return { kind: 'signal', signal: r.signal }
  if (typeof r.status === 'number') return { kind: 'exit', status: r.status }
  return { kind: 'spawn-error', detail: `${tool}: no exit status` }
}

/** Async twin of runToolSync: the event loop keeps running while TOOL waits. */
export function runToolAsync(
  tool: KernelLockTool,
  fd: number,
  waitMs: number,
  hardMs: number,
  deps: KernelLockDeps
): Promise<ToolOutcome> {
  return new Promise((resolve) => {
    let settled = false
    // Assigned after spawn; `done` may run before that (a spawn throw).
    let timer: NodeJS.Timeout | undefined = undefined
    const done = (outcome: ToolOutcome): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(outcome)
    }
    let child: KernelLockChild
    try {
      child = deps.spawn(tool, toolArgs(tool, waitMs), { stdio: STDIO(fd), detached: true })
    } catch (err) {
      done({ kind: 'spawn-error', detail: `${tool}: spawn threw ${errCode(err)}` })
      return
    }
    const pid = child.pid
    trackAsyncTool(pid)
    child.on('error', (err) => {
      if (pid) liveAsyncTools.delete(pid)
      const code = errCode(err)
      done(
        code === 'ENOENT' ? { kind: 'absent' } : { kind: 'spawn-error', detail: `${tool}: ${code}` }
      )
    })
    child.on('exit', (code, signal) => {
      if (pid) liveAsyncTools.delete(pid)
      if (signal) done({ kind: 'signal', signal })
      else done({ kind: 'exit', status: code ?? -1 })
    })
    timer = setTimeout(
      () => {
        if (settled) return
        killGroup(child.pid)
        done({ kind: 'timeout', ms: hardMs })
      },
      Math.max(1, hardMs)
    )
  })
}

/**
 * 'same': FD is the file now at PATH. 'different': PATH is gone or is another
 * file (unlinked or replaced). 'fd-error': FD itself can't be inspected.
 */
export function compareIdentity(
  fd: number,
  path: string,
  deps: KernelLockDeps
): 'same' | 'different' | 'fd-error' {
  let a: KernelLockFileIdentity
  try {
    a = deps.fstatSync(fd)
  } catch {
    return 'fd-error'
  }
  let b: KernelLockFileIdentity
  try {
    b = deps.statSync(path)
  } catch {
    return 'different'
  }
  return String(a.dev) === String(b.dev) && String(a.ino) === String(b.ino) ? 'same' : 'different'
}

export function safeClose(fd: number, deps: KernelLockDeps): void {
  try {
    deps.closeSync(fd)
  } catch {
    // already closed: nothing to release
  }
}
