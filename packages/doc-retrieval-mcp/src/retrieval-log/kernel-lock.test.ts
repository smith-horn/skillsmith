/**
 * SMI-7368 Wave 2 -- tests for kernel-lock.ts (N1-N15), the Node twin of
 * scripts/tests/kernel-lock.test.sh (H1-H19).
 *
 * Holders are separate OS processes (`_lib/kernel-lock-holder.ts`, run with
 * `node --import tsx`, no wrapper fork, so a SIGKILL reaches the holder).
 * Runs on Linux (the flock path) and on a macOS host, where N1-N7 run a second
 * time with the lockf seam forced (the H11 twin).
 *
 *   N1 holder excludes a contender       N2 acquire at once after the holder exits
 *   N3 SIGKILLed holder frees the lock   N4 inheriting child keeps it after the holder dies
 *   N5 explicit release frees it         N6 two opens in one process exclude each other
 *   N7 a waiting acquire succeeds        N8 no fd leak across 50 failed acquires
 *   N9 `none` seam                       N10 a 64-exiting tool is rejected
 *   N11 injected failures close the exact fd (real fstatSync -> EBADF)
 *   N12 unlink+recreate while waiting    N13 an always-0 tool is rejected
 *   N14 kernelLockStillHeld              N15 probe hardening (H17, H17b, H18, H19)
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  acquireKernelLock,
  acquireKernelLockSync,
  kernelLockDetection,
  kernelLockStillHeld,
  kernelLockTool,
  releaseKernelLock,
  RETRY_PAUSE_MS,
  type KernelLockDeps,
  type KernelLockResult,
} from './kernel-lock.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOLDER = join(HERE, '..', '_lib', 'kernel-lock-holder.ts')
const TSX_LOADER = pathToFileURL(
  join(HERE, '..', '..', '..', '..', 'node_modules', 'tsx', 'dist', 'loader.mjs')
).href
const IS_MAC = process.platform === 'darwin'

const which = (name: string): string =>
  spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim()
const REAL_FLOCK = which('flock')
const REAL_LOCKF = which('lockf')

const ROOT = mkdtempSync(join(tmpdir(), 'kl-test-'))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))
let seq = 0
const newDir = (): string => {
  const d = join(ROOT, `d${++seq}`)
  mkdirSync(d)
  return d
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// ---- env and child bookkeeping -----------------------------------------------------

const ENV_KEYS = [
  'PATH',
  'TMPDIR',
  'SKILLSMITH_KERNEL_LOCK_TEST',
  'SKILLSMITH_KERNEL_LOCK_FORCE_TOOL',
] as const
let savedEnv: Record<string, string | undefined> = {}
const kids: ChildProcess[] = []

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
})

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  for (const kid of kids.splice(0)) {
    if (kid.exitCode === null && kid.signalCode === null) {
      kid.kill('SIGKILL')
      await new Promise((r) => kid.once('exit', r))
    }
  }
})

const exited = (kid: ChildProcess): Promise<void> =>
  kid.exitCode !== null || kid.signalCode !== null
    ? Promise.resolve()
    : new Promise((r) => kid.once('exit', () => r()))

async function waitFile(path: string, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms
  while (!existsSync(path)) {
    if (Date.now() > end) return false
    await sleep(20)
  }
  return true
}

/** Start a holder child; resolves once it reports `ok` (or fails the test). */
async function hold(file: string, mode = 'hold', ms = 0): Promise<ChildProcess> {
  const ready = `${file}.ready${++seq}`
  const kid = spawn(
    process.execPath,
    ['--import', TSX_LOADER, HOLDER, mode, file, ready, String(ms)],
    {
      stdio: ['ignore', 'ignore', 'inherit'],
      env: process.env,
    }
  )
  kids.push(kid)
  expect(await waitFile(ready), `holder (${mode}) never became ready`).toBe(true)
  expect(readFileSync(ready, 'utf8')).toBe('ok')
  return kid
}

/** Acquire and release at once: 'ok' or the failure reason. */
function tryAcquire(file: string, waitMs = 0): string {
  const r = acquireKernelLockSync(file, waitMs)
  if (r.ok) {
    releaseKernelLock(r.fd)
    return 'ok'
  }
  return r.reason
}

/** The real node:fs fstatSync on fd: 'open', or the error code (EBADF when closed). */
function fstatCode(fd: number | undefined): string {
  if (fd === undefined) return 'no fd recorded'
  try {
    fstatSync(fd)
    return 'open'
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? String(err)
  }
}

const openFdCount = (): number => readdirSync(IS_MAC ? '/dev/fd' : '/proc/self/fd').length

/** A PATH shim dir with NAME scripts running BODY ($REAL is the real tool, if any). */
function fakeBin(body: string, names: string[] = ['flock', 'lockf']): string {
  const bin = join(newDir(), 'bin')
  mkdirSync(bin)
  for (const name of names) {
    const real = name === 'flock' ? REAL_FLOCK : name === 'lockf' ? REAL_LOCKF : which(name)
    writeFileSync(join(bin, name), `#!/bin/sh\nREAL='${real}'\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  return bin
}
/** Shim only the tools this host really has (bodies that exec "$REAL"). */
const fakeRealBin = (body: string): string =>
  fakeBin(body, [REAL_FLOCK ? 'flock' : '', REAL_LOCKF ? 'lockf' : ''].filter(Boolean))
const withPath = (bin: string): void => {
  process.env.PATH = `${bin}:${savedEnv.PATH ?? ''}`
}

/** PIDs of live (non-zombie) processes whose command line contains MARK. */
function survivorPids(mark: string): number[] {
  if (IS_MAC) {
    const ps = spawnSync('ps', ['-A', '-o', 'pid=,stat=,command='], { encoding: 'utf8' }).stdout
    return ps
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter((f) => f.length > 2 && !f[1].startsWith('Z') && f.slice(2).join(' ').includes(mark))
      .map((f) => Number(f[0]))
  }
  const pids: number[] = []
  for (const p of readdirSync('/proc')) {
    if (!/^\d+$/.test(p)) continue
    try {
      const cmd = readFileSync(`/proc/${p}/cmdline`, 'utf8').replace(/\0/g, ' ')
      if (!cmd.includes(mark)) continue
      const st = readFileSync(`/proc/${p}/stat`, 'utf8')
      if (st.slice(st.lastIndexOf(') ') + 2).startsWith('Z')) continue
      pids.push(Number(p))
    } catch {
      // the process exited while we read it
    }
  }
  return pids
}
const survivors = (mark: string): number => survivorPids(mark).length
/** So a failed assertion cannot leave a long fake-tool sleep running. */
function killSurvivors(mark: string): void {
  for (const pid of survivorPids(mark)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
}

// ---- H0 -----------------------------------------------------------------------------

const HOST_TOOL = kernelLockTool()

it('N0 a working kernel lock tool exists on this host', () => {
  expect(HOST_TOOL).not.toBeNull()
})

// ---- N1-N7, plus the lockf pass on macOS (the H11 twin) -------------------------------

const variants: Array<{ name: string; env: Record<string, string> }> = [{ name: '', env: {} }]
if (IS_MAC && REAL_LOCKF) {
  variants.push({
    name: ' (lockf forced)',
    env: { SKILLSMITH_KERNEL_LOCK_TEST: '1', SKILLSMITH_KERNEL_LOCK_FORCE_TOOL: 'lockf' },
  })
}

describe.each(variants)('core$name', ({ env }) => {
  beforeEach(() => Object.assign(process.env, env))

  it('runs through the expected tool', () => {
    expect(kernelLockTool()).toBe(env.SKILLSMITH_KERNEL_LOCK_FORCE_TOOL ? 'lockf' : HOST_TOOL)
  })

  it('N1 a holder excludes a contender, which reports busy after its wait; N3 a SIGKILLed holder frees it', async () => {
    const F = join(newDir(), 'l')
    const h = await hold(F)
    const t0 = Date.now()
    expect(tryAcquire(F, 1000)).toBe('busy')
    expect(Date.now() - t0).toBeGreaterThanOrEqual(800)
    const ar = await acquireKernelLock(F, 0)
    expect(ar.ok ? 'ok' : ar.reason).toBe('busy')
    h.kill('SIGKILL')
    await exited(h)
    expect(tryAcquire(F, 0)).toBe('ok')
  })

  it('N2 after the holder exits the next acquire succeeds at once', async () => {
    const F = join(newDir(), 'l')
    const h = await hold(F, 'timed', 200)
    await exited(h)
    expect(h.exitCode).toBe(0)
    expect(tryAcquire(F, 0)).toBe('ok')
  })

  it('N4 a child given the fd keeps the lock after the holder is SIGKILLed, until it exits', async () => {
    const F = join(newDir(), 'l')
    const h = await hold(F, 'child')
    const t0 = Date.now()
    h.kill('SIGKILL')
    await exited(h)
    expect(tryAcquire(F, 0)).toBe('busy')
    await sleep(Math.max(0, 3600 - (Date.now() - t0)))
    expect(tryAcquire(F, 0)).toBe('ok')
  }, 15_000)

  it('N5 an explicit release frees the lock while the holder lives', async () => {
    const F = join(newDir(), 'l')
    const h = await hold(F, 'release')
    expect(tryAcquire(F, 0)).toBe('ok')
    expect(h.exitCode).toBeNull()
  })

  it('N6 two opens in one process exclude each other (the lock is per open file, not per process)', () => {
    const F = join(newDir(), 'l')
    const a = acquireKernelLockSync(F, 0)
    expect(a.ok).toBe(true)
    expect(tryAcquire(F, 0)).toBe('busy')
    if (a.ok) releaseKernelLock(a.fd)
    expect(tryAcquire(F, 0)).toBe('ok')
  })

  it('N7 a waiting acquire succeeds once the holder releases, without waiting out its timeout', async () => {
    const F = join(newDir(), 'l')
    await hold(F, 'timed', 1200)
    const t0 = Date.now()
    expect(tryAcquire(F, 8000)).toBe('ok')
    expect(Date.now() - t0).toBeLessThanOrEqual(5000)
  }, 15_000)

  it('N7b the async acquire waits without blocking the event loop', async () => {
    const F = join(newDir(), 'l')
    await hold(F, 'timed', 1200)
    let ticks = 0
    const iv = setInterval(() => ticks++, 50)
    const t0 = Date.now()
    const r = await acquireKernelLock(F, 8000)
    clearInterval(iv)
    expect(r.ok).toBe(true)
    if (r.ok) releaseKernelLock(r.fd)
    expect(Date.now() - t0).toBeLessThanOrEqual(5000)
    expect(ticks).toBeGreaterThanOrEqual(10)
  }, 15_000)
})

// ---- N8 -----------------------------------------------------------------------------

describe('N8 failed acquires leak no fd', () => {
  it('50 busy acquires (sync and async) close every fd they opened', async () => {
    const F = join(newDir(), 'l')
    await hold(F)
    expect(kernelLockTool()).toBe(HOST_TOOL) // cache detection: only acquire opens below
    const before = openFdCount()
    const states: string[] = []
    const opened: number[] = []
    const deps: Partial<KernelLockDeps> = {
      openSync: (p, f, m) => {
        const fd = openSync(p, f, m)
        opened.push(fd)
        return fd
      },
    }
    for (let i = 0; i < 25; i++) {
      const r = acquireKernelLockSync(F, 0, deps)
      states.push(`${r.ok ? 'ok' : r.reason}:${fstatCode(opened.at(-1))}`)
    }
    for (let i = 0; i < 25; i++) {
      const r = await acquireKernelLock(F, 0, deps)
      states.push(`${r.ok ? 'ok' : r.reason}:${fstatCode(opened.at(-1))}`)
    }
    expect(opened).toHaveLength(50)
    expect(new Set(states)).toEqual(new Set(['busy:EBADF']))
    expect(openFdCount()).toBe(before)
  })

  it('50 no-tool acquires open nothing', () => {
    process.env.SKILLSMITH_KERNEL_LOCK_TEST = '1'
    process.env.SKILLSMITH_KERNEL_LOCK_FORCE_TOOL = 'none'
    const F = join(newDir(), 'l')
    const before = openFdCount()
    const reasons = new Set<string>()
    for (let i = 0; i < 50; i++) {
      const r = acquireKernelLockSync(F, 0)
      reasons.add(r.ok ? 'ok' : r.reason)
    }
    expect(reasons).toEqual(new Set(['no-tool']))
    expect(openFdCount()).toBe(before)
    expect(existsSync(F)).toBe(false)
  })
})

// ---- N9, N10, N13: the seam and rejected tools ---------------------------------------

describe('N9 the none seam', () => {
  it('returns no-tool without creating the lock file', async () => {
    process.env.SKILLSMITH_KERNEL_LOCK_TEST = '1'
    process.env.SKILLSMITH_KERNEL_LOCK_FORCE_TOOL = 'none'
    const F = join(newDir(), 'l')
    expect(tryAcquire(F, 1000)).toBe('no-tool')
    const ar = await acquireKernelLock(F, 1000)
    expect(ar.ok ? 'ok' : ar.reason).toBe('no-tool')
    expect(existsSync(F)).toBe(false)
  })

  it('is ignored without SKILLSMITH_KERNEL_LOCK_TEST=1', () => {
    process.env.SKILLSMITH_KERNEL_LOCK_FORCE_TOOL = 'none'
    expect(tryAcquire(join(newDir(), 'l'), 1000)).toBe('ok')
  })
})

describe('N10, N13 a candidate must pass the exclusion probe', () => {
  it('N10 tools that exit 64 for the fd form are rejected: no tool', () => {
    withPath(fakeBin('exit 64'))
    const det = kernelLockDetection()
    expect([det.tool, det.conclusive]).toEqual([null, true])
    expect(det.detail).toContain('usage error (status 64)')
    expect(tryAcquire(join(newDir(), 'l'), 1000)).toBe('no-tool')
  })

  it('N10 forced lockf with a 64-exiting lockf: no tool', () => {
    withPath(fakeBin('exit 64', ['lockf']))
    process.env.SKILLSMITH_KERNEL_LOCK_TEST = '1'
    process.env.SKILLSMITH_KERNEL_LOCK_FORCE_TOOL = 'lockf'
    expect(kernelLockTool()).toBeNull()
  })

  it('N13 an always-0 tool fails the exclusion probe: no tool', () => {
    withPath(fakeBin('exit 0'))
    const det = kernelLockDetection()
    expect([det.tool, det.conclusive]).toEqual([null, true])
    expect(det.detail).toContain('let a second open lock a held file')
    expect(tryAcquire(join(newDir(), 'l'), 1000)).toBe('no-tool')
  })

  it('control: pass-through shims of the real tools are accepted', () => {
    withPath(fakeRealBin('exec "$REAL" "$@"'))
    expect(kernelLockTool()).toBe(HOST_TOOL)
  })
})

// ---- N11: injected failures close the exact fd ----------------------------------------

describe('N11 every failure after the open closes that fd', () => {
  const recorder = (): { fds: number[]; deps: Partial<KernelLockDeps> } => {
    const fds: number[] = []
    return {
      fds,
      deps: {
        openSync: (p, f, m) => {
          const fd = openSync(p, f, m)
          fds.push(fd)
          return fd
        },
      },
    }
  }
  const killedBySignal: KernelLockDeps['spawnSync'] = (_c, _a, o) =>
    spawnSync('sh', ['-c', 'kill -9 $$'], o)
  const eventsFake =
    (emit: (e: EventEmitter) => void): KernelLockDeps['spawn'] =>
    () => {
      const e = new EventEmitter()
      setImmediate(() => emit(e))
      return e as unknown as ReturnType<KernelLockDeps['spawn']>
    }
  const fstatThrows: KernelLockDeps['fstatSync'] = () => {
    throw Object.assign(new Error('injected'), { code: 'EIO' })
  }

  type Case = {
    name: string
    deps: Partial<KernelLockDeps>
    async: boolean
    expected: 'error' | 'no-tool'
  }
  const cases: Case[] = [
    {
      name: 'sync: spawnSync throws',
      async: false,
      expected: 'error',
      deps: {
        spawnSync: () => {
          throw new Error('injected spawnSync throw')
        },
      },
    },
    {
      name: 'sync: the tool is killed by SIGKILL',
      async: false,
      expected: 'error',
      deps: { spawnSync: killedBySignal },
    },
    {
      name: 'sync: fstatSync throws after the open',
      async: false,
      expected: 'error',
      deps: { fstatSync: fstatThrows },
    },
    {
      name: 'async: spawn throws',
      async: true,
      expected: 'error',
      deps: {
        spawn: () => {
          throw new Error('injected spawn throw')
        },
      },
    },
    {
      name: "async: the child emits 'error'",
      async: true,
      expected: 'error',
      deps: {
        spawn: eventsFake((e) =>
          e.emit('error', Object.assign(new Error('x'), { code: 'EACCES' }))
        ),
      },
    },
    {
      name: "async: the child emits 'error' ENOENT",
      async: true,
      expected: 'no-tool',
      deps: {
        spawn: eventsFake((e) =>
          e.emit('error', Object.assign(new Error('x'), { code: 'ENOENT' }))
        ),
      },
    },
    {
      name: 'async: the tool is killed by SIGKILL',
      async: true,
      expected: 'error',
      deps: { spawn: (_c, _a, o) => spawn('sh', ['-c', 'kill -9 $$'], o) },
    },
    {
      name: 'async: fstatSync throws after the open',
      async: true,
      expected: 'error',
      deps: { fstatSync: fstatThrows },
    },
  ]

  it.each(cases)('$name', async ({ deps, async, expected }) => {
    // Cache detection for this PATH first, so the injected deps reach acquire, not the probe.
    expect(kernelLockTool()).toBe(HOST_TOOL)
    expect(HOST_TOOL).not.toBeNull()
    const rec = recorder()
    const all = { ...rec.deps, ...deps }
    const F = join(newDir(), 'l')
    let r: KernelLockResult
    let code: string
    if (async) {
      r = await acquireKernelLock(F, 500, all)
      code = fstatCode(rec.fds[0])
    } else {
      r = acquireKernelLockSync(F, 500, all)
      code = fstatCode(rec.fds[0]) // the very next operation after the call
    }
    expect(code).toBe('EBADF')
    expect(rec.fds).toHaveLength(1)
    expect(r.ok ? 'ok' : r.reason).toBe(expected)
  })

  it('a spawnSync that throws during detection degrades to no-tool (inconclusive), closing the probe fds', () => {
    withPath(newDir()) // a fresh cache key, so the probe runs with the injected deps
    const rec = recorder()
    const throwing: Partial<KernelLockDeps> = {
      ...rec.deps,
      spawnSync: () => {
        throw new Error('injected spawnSync throw')
      },
    }
    const det = kernelLockDetection(throwing)
    const codes = rec.fds.map(fstatCode)
    expect(codes.length).toBeGreaterThan(0)
    expect(new Set(codes)).toEqual(new Set(['EBADF']))
    expect([det.tool, det.conclusive]).toEqual([null, false])
    expect(det.detail).toContain('spawn threw')
    let r: KernelLockResult | undefined
    expect(() => {
      r = acquireKernelLockSync(join(newDir(), 'l'), 0, throwing)
    }).not.toThrow()
    expect(r).toEqual({ ok: false, reason: 'no-tool' })
  })

  it('control: the same recorder with nothing injected keeps the fd open, then release closes it', async () => {
    for (const async of [false, true]) {
      const rec = recorder()
      const F = join(newDir(), 'l')
      const r = async
        ? await acquireKernelLock(F, 500, rec.deps)
        : acquireKernelLockSync(F, 500, rec.deps)
      expect(fstatCode(rec.fds[0])).toBe('open')
      expect(r).toEqual({ ok: true, fd: rec.fds[0] })
      releaseKernelLock(rec.fds[0])
      expect(fstatCode(rec.fds[0])).toBe('EBADF')
    }
  })
})

// ---- N12, N14: identity ----------------------------------------------------------------

describe('N12 the lock file is unlinked and recreated while a contender waits', () => {
  it('the contender retries and ends holding the file now at the path', async () => {
    const F = join(newDir(), 'l')
    const h = await hold(F)
    const contender = acquireKernelLock(F, 8000)
    await sleep(700)
    unlinkSync(F)
    writeFileSync(F, '')
    h.kill('SIGKILL')
    await exited(h)
    const r = await contender
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(kernelLockStillHeld(r.fd, F)).toBe(true)
    expect(tryAcquire(F, 0)).toBe('busy')
    releaseKernelLock(r.fd)
  }, 15_000)
})

describe('N14 kernelLockStillHeld', () => {
  it('true while held; false after unlink; false after replacement', () => {
    const F = join(newDir(), 'l')
    const r = acquireKernelLockSync(F, 1000)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const held = kernelLockStillHeld(r.fd, F)
    unlinkSync(F)
    const unlinked = kernelLockStillHeld(r.fd, F)
    writeFileSync(F, '')
    const replaced = kernelLockStillHeld(r.fd, F)
    releaseKernelLock(r.fd)
    expect({ held, unlinked, replaced }).toEqual({ held: true, unlinked: false, replaced: false })
  })
})

// ---- N15: probe hardening (H17, H17b, H18, H19) -----------------------------------------

describe('N15 probe hardening', () => {
  // A decimal, as in the shell suite: macOS sleep(1) rejects a long integer.
  const MARK = `5983.${process.pid}`

  it('control: the survivor scan sees a live process and not a killed one', async () => {
    const kid = spawn('sleep', [`${MARK}0`], { stdio: 'ignore' })
    kids.push(kid)
    await sleep(100)
    expect(survivors(`sleep ${MARK}0`)).toBe(1)
    kid.kill('SIGKILL')
    await exited(kid)
    expect(survivors(`sleep ${MARK}0`)).toBe(0)
  })

  it.each([
    { variant: 'hang', body: `exec sleep ${MARK}1`, mark: `sleep ${MARK}1` },
    { variant: 'grandchild', body: `sleep ${MARK}2 & wait`, mark: `sleep ${MARK}2` },
  ])(
    'H17 ($variant) a hung tool: bounded, inconclusive, no survivor, temp dir removed',
    async ({ body, mark }) => {
      const tmp = newDir()
      withPath(fakeBin(body))
      process.env.TMPDIR = tmp
      try {
        const t0 = Date.now()
        const det = kernelLockDetection()
        const elapsed = Date.now() - t0
        expect(det.detail).toContain('holder never locked (timeout)')
        expect([det.tool, det.conclusive]).toEqual([null, false])
        expect(elapsed).toBeLessThanOrEqual(6000)
        await sleep(200)
        expect(survivors(mark)).toBe(0)
        expect(readdirSync(tmp)).toEqual([])
      } finally {
        killSurvivors(mark)
      }
    },
    20_000
  )

  it('H17 a hung tool degrades acquire to no-tool', () => {
    withPath(fakeBin(`exec sleep ${MARK}3`))
    try {
      expect(tryAcquire(join(newDir(), 'l'), 1000)).toBe('no-tool')
    } finally {
      killSurvivors(`sleep ${MARK}3`)
    }
  }, 20_000)

  it('H17b a holder call killed by a signal is inconclusive and not cached', () => {
    const state = newDir()
    withPath(
      fakeRealBin(
        `echo x >> '${state}/runs'\nif [ ! -e '${state}/called' ]; then : > '${state}/called'; kill -9 $$; fi\nexec "$REAL" "$@"`
      )
    )
    // The fake tool counts its own runs, so every probe here uses Node's own
    // deps: only those may write the cache (N16).
    const runs = (): number => readFileSync(join(state, 'runs'), 'utf8').split('\n').length - 1
    const first = kernelLockDetection()
    expect(first.detail).toContain('killed by SIGKILL')
    expect([first.tool, first.conclusive]).toEqual([null, false])
    const afterFirst = runs()
    const second = kernelLockDetection()
    expect([second.tool, second.conclusive]).toEqual([HOST_TOOL, true])
    const afterSecond = runs()
    expect(afterSecond).toBeGreaterThan(afterFirst) // probed again: the failure was not cached
    expect(kernelLockDetection().tool).toBe(HOST_TOOL)
    expect(runs()).toBe(afterSecond) // the accepted result is cached
  })

  it('H18 no temp dir: inconclusive, not cached; once the cause is gone the tool is accepted', () => {
    withPath(newDir()) // a fresh cache key, so the probe really runs
    process.env.TMPDIR = join(ROOT, 'does-not-exist', 'x')
    const det = kernelLockDetection()
    expect(det.detail).toContain('cannot create a temp dir')
    expect([det.tool, det.conclusive]).toEqual([null, false])
    expect(tryAcquire(join(newDir(), 'l'), 1000)).toBe('no-tool')
    if (savedEnv.TMPDIR === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = savedEnv.TMPDIR
    expect(kernelLockTool()).toBe(HOST_TOOL)
  })

  it('H19 a tool slow to lock (1 s per call) does not make the probe reject it', () => {
    withPath(fakeRealBin('sleep 1\nexec "$REAL" "$@"'))
    const det = kernelLockDetection()
    expect([det.tool, det.conclusive]).toEqual([HOST_TOOL, true])
  }, 20_000)
})

describe('N16 a probe through injected deps never writes the detection cache (governance L1)', () => {
  const always0: KernelLockDeps['spawnSync'] = () => ({ pid: 0, status: 0, signal: null })

  it('a fake-driven verdict is not handed to a later default caller on the same PATH', () => {
    expect(HOST_TOOL).not.toBeNull()
    withPath(newDir()) // a fresh cache key
    const faked = kernelLockDetection({ spawnSync: always0 })
    // Positive control: the fakes really drove the probe (an always-0 tool is rejected).
    expect([faked.tool, faked.conclusive]).toEqual([null, true])
    expect(kernelLockTool()).toBe(HOST_TOOL)
  })

  it('control: a default probe does cache, and injected deps still read that verdict', () => {
    withPath(newDir())
    expect(kernelLockTool()).toBe(HOST_TOOL)
    const throwing: Partial<KernelLockDeps> = {
      spawnSync: () => {
        throw new Error('the probe must not run again')
      },
    }
    expect(kernelLockDetection(throwing).tool).toBe(HOST_TOOL)
  })
})

describe('N17 identity retries pause between attempts (governance L3)', () => {
  const WAIT_MS = 300
  const CEILING = Math.ceil(WAIT_MS / RETRY_PAUSE_MS) + 2
  let ino = 0n
  // Every stat sees a different file, so each locked attempt fails the identity check.
  const movingStat: KernelLockDeps['statSync'] = () => ({ dev: 1n, ino: ++ino })

  it('sync: a file that keeps changing gets a bounded number of attempts, then busy', () => {
    expect(kernelLockTool()).toBe(HOST_TOOL) // cached, so the fakes reach acquire only
    let calls = 0
    const r = acquireKernelLockSync(join(newDir(), 'l'), WAIT_MS, {
      statSync: movingStat,
      spawnSync: () => {
        calls++
        return { pid: 0, status: 0, signal: null }
      },
    })
    expect(r).toEqual({ ok: false, reason: 'busy' })
    expect(calls).toBeGreaterThanOrEqual(3) // it did retry
    expect(calls).toBeLessThanOrEqual(CEILING)
  })

  it('async: the same bound holds without blocking the event loop', async () => {
    expect(kernelLockTool()).toBe(HOST_TOOL)
    let calls = 0
    const r = await acquireKernelLock(join(newDir(), 'l'), WAIT_MS, {
      statSync: movingStat,
      spawn: () => {
        calls++
        const e = new EventEmitter()
        setImmediate(() => e.emit('exit', 0, null))
        return e as unknown as ReturnType<KernelLockDeps['spawn']>
      },
    })
    expect(r).toEqual({ ok: false, reason: 'busy' })
    expect(calls).toBeGreaterThanOrEqual(3)
    expect(calls).toBeLessThanOrEqual(CEILING)
  })
})
