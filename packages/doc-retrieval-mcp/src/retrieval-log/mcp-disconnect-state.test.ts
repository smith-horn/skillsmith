/**
 * SMI-5941 — unit + real-concurrency tests for the mcp-disconnect-state module.
 *
 * The concurrency tests spawn genuinely separate OS processes (via the
 * `_lib/mcp-disconnect-worker.ts` helper, run through `tsx`) rather than
 * in-process `Promise.all` — plan-review pass 3 correctly noted that
 * synchronous `mkdirSync`-based calls wrapped in `Promise.all` can execute
 * sequentially within one event-loop tick with no real overlap, which would
 * let a race test pass without ever exercising the lock.
 */

import { describe, it, expect, afterEach } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync as openSyncReal,
  readFileSync,
  rmSync,
  statSync as statSyncReal,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  MCP_DISCONNECT_DISABLE_VAR,
  probeContainerStatus,
  readAndAck,
  readAndAckResult,
  readState,
  recordDisconnect,
  renderDisconnectBanner,
  renderDisconnectBannerResult,
  resolveMcpDisconnectLogPath,
  resolveMcpDisconnectStatePath,
  resolveServerName,
  withLock,
  type McpDisconnectEntry,
} from './mcp-disconnect-state.js'
import type { KernelLockDeps } from './kernel-lock.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKER = join(HERE, '..', '_lib', 'mcp-disconnect-worker.ts')
// Workers run through `node --import <tsx loader>` (no wrapper fork), so a
// SIGKILL from a test reaches the very process that holds the kernel lock.
const TSX_LOADER = pathToFileURL(
  join(HERE, '..', '..', '..', '..', 'node_modules', 'tsx', 'dist', 'loader.mjs')
).href

// ── Helpers ────────────────────────────────────────────────────────────────────

const tmpDirs: string[] = []

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  }
  delete process.env.SKILLSMITH_MCP_DISCONNECT_HOME
  delete process.env.SKILLSMITH_MCP_DISCONNECT_LOCK_ACQUIRE_TIMEOUT_MS
  delete process.env.SKILLSMITH_KERNEL_LOCK_TEST
  delete process.env.SKILLSMITH_KERNEL_LOCK_FORCE_TOOL
  process.env.PATH = savedPath
})

const savedPath = process.env.PATH ?? ''

function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tmpDirs.push(d)
  return d
}

/** Points the module's default state path at a fresh, isolated tmp dir. */
function freshHome(): void {
  process.env.SKILLSMITH_MCP_DISCONNECT_HOME = tmpDir('mcp-disconnect-home')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForAsync(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('timeout waiting for condition')
    await sleep(5)
  }
}

/** Spawns the worker as a real OS process; resolves with its captured stdout on a clean exit. */
function startWorker(
  mode: string,
  readyFile: string,
  goFile: string,
  repoKey: string,
  server: string,
  extra: string[] = []
): ChildProcess {
  return spawn(
    process.execPath,
    ['--import', TSX_LOADER, WORKER, mode, readyFile, goFile, repoKey, server, ...extra],
    { env: process.env }
  )
}

function spawnWorker(
  mode: string,
  readyFile: string,
  goFile: string,
  repoKey: string,
  server: string,
  extra: string[] = []
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = startWorker(mode, readyFile, goFile, repoKey, server, extra)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d) => (stdout += d))
    child.stderr?.on('data', (d) => (stderr += d))
    child.on('exit', (code) =>
      code === 0 ? resolve({ stdout }) : reject(new Error(`worker exited ${code}: ${stderr}`))
    )
    child.on('error', reject)
  })
}

// ── Unit tests ─────────────────────────────────────────────────────────────────

describe('resolveServerName', () => {
  it('resolves mcp__skillsmith__* to skillsmith', () => {
    expect(resolveServerName('mcp__skillsmith__search')).toBe('skillsmith')
  })

  it('resolves mcp__skillsmith-doc-retrieval__* to skillsmith-doc-retrieval — never the shorter prefix', () => {
    expect(resolveServerName('mcp__skillsmith-doc-retrieval__skill_docs_search')).toBe(
      'skillsmith-doc-retrieval'
    )
  })

  it('returns null for anything else', () => {
    expect(resolveServerName('mcp__linear__save_issue')).toBeNull()
    expect(resolveServerName('Bash')).toBeNull()
  })
})

describe('renderDisconnectBanner', () => {
  it('names the server, the unacknowledged count, container status, and the reconnect instruction', () => {
    const entry: McpDisconnectEntry = {
      totalCount: 3,
      sinceAckCount: 2,
      lastTimestamp: '2026-01-01T00:00:00.000Z',
      lastTool: 'mcp__skillsmith__search',
      lastErrorExcerpt: 'transport closed',
      containerStatus: 'healthy',
    }
    const banner = renderDisconnectBanner('skillsmith', entry)
    expect(banner).toContain('skillsmith')
    expect(banner).toContain('2 unacknowledged')
    expect(banner).toContain('healthy')
    expect(banner).toContain('/mcp')
    expect(banner).toContain(MCP_DISCONNECT_DISABLE_VAR)
  })
})

describe('recordDisconnect / readAndAck — single-process round trip', () => {
  it('increments totalCount and sinceAckCount; ack resets sinceAckCount only', () => {
    freshHome()
    const repoKey = '/fake/repo'
    recordDisconnect(repoKey, 'skillsmith', {
      tool: 'mcp__skillsmith__search',
      errorExcerpt: 'transport closed',
      timestamp: new Date().toISOString(),
    })
    recordDisconnect(repoKey, 'skillsmith', {
      tool: 'mcp__skillsmith__search',
      errorExcerpt: 'transport closed',
      timestamp: new Date().toISOString(),
    })
    const acked = readAndAck(repoKey, 'skillsmith')
    expect(acked?.totalCount).toBe(2)
    expect(acked?.sinceAckCount).toBe(2)

    const after = readState()[repoKey]?.skillsmith
    expect(after?.sinceAckCount).toBe(0)
    expect(after?.totalCount).toBe(2) // lifetime count is never reset by an ack
  })

  it('tracks each MCP server namespace independently', () => {
    freshHome()
    const repoKey = '/fake/repo'
    recordDisconnect(repoKey, 'skillsmith', {
      tool: 'mcp__skillsmith__search',
      errorExcerpt: 'transport closed',
      timestamp: new Date().toISOString(),
    })
    recordDisconnect(repoKey, 'skillsmith-doc-retrieval', {
      tool: 'mcp__skillsmith-doc-retrieval__skill_docs_search',
      errorExcerpt: 'transport closed',
      timestamp: new Date().toISOString(),
    })
    const state = readState()
    expect(state[repoKey]?.skillsmith?.totalCount).toBe(1)
    expect(state[repoKey]?.['skillsmith-doc-retrieval']?.totalCount).toBe(1)
  })

  it('readAndAck returns null when there is nothing unacknowledged', () => {
    freshHome()
    expect(readAndAck('/fake/repo', 'skillsmith')).toBeNull()
  })

  it('a missing state file reads as empty rather than throwing', () => {
    freshHome()
    expect(readState('/definitely/does/not/exist.state')).toEqual({})
  })

  // The old version of this test (titled as covering "missing/corrupt" but
  // only ever exercising a nonexistent path) claimed coverage it didn't
  // have — split out so the corrupt case is actually exercised.
  it('a genuinely corrupt state file also reads as empty rather than throwing (readState stays fail-soft; readAndAckResult below does not)', () => {
    freshHome()
    const d = tmpDir('mcp-disconnect-readstate-corrupt')
    const path = join(d, 'corrupt.state')
    writeFileSync(path, '{not valid json')
    expect(readState(path)).toEqual({})
  })
})

describe('probeContainerStatus', () => {
  it('never throws and returns one of the documented states', () => {
    const status = probeContainerStatus()
    expect(['healthy', 'unhealthy-or-starting', 'down', 'unknown']).toContain(status)
  })
})

// ── SMI-6995: readAndAckResult / renderDisconnectBannerResult ──────────────

describe('readAndAckResult — missing vs malformed, same path, same reader (SMI-6995 cases a + d)', () => {
  it('missing then malformed on the SAME path, SAME reader: missing status + empty banner, then malformed status + non-empty banner naming it', () => {
    freshHome()
    const repoKey = '/fake/repo'
    const statePath = resolveMcpDisconnectStatePath()

    // (d) genuinely missing — no state file has been written yet.
    const missing = readAndAckResult(repoKey, 'skillsmith')
    expect(missing.status).toBe('missing')
    expect(renderDisconnectBannerResult('skillsmith', missing)).toBe('')

    // (a) SAME path, now written with unparseable bytes.
    mkdirSync(dirname(statePath), { recursive: true })
    writeFileSync(statePath, '{not valid json')
    const malformed = readAndAckResult(repoKey, 'skillsmith')
    expect(malformed.status).toBe('malformed')
    const banner = renderDisconnectBannerResult('skillsmith', malformed)
    expect(banner).not.toBe('')
    expect(banner).toContain('[mcp-disconnect]')
    expect(banner).toContain('could not be parsed')
  })
})

describe('readAndAckResult — unreadable (SMI-6995 case b)', () => {
  it('a directory standing where the state file is expected -> unreadable, detail carries the errno, banner non-empty', () => {
    // EISDIR at ANY uid, including root (this container runs as root —
    // chmod is a no-op there, which is exactly how another test in this
    // directory went unasserted for months; see reindex-state.test.ts's and
    // state-read.test.ts's identical note). Do NOT use chmod here.
    freshHome()
    const repoKey = '/fake/repo'
    const statePath = resolveMcpDisconnectStatePath()
    mkdirSync(statePath, { recursive: true })

    const result = readAndAckResult(repoKey, 'skillsmith')
    expect(result.status).toBe('unreadable')
    expect(result.status === 'unreadable' && result.detail).toContain('EISDIR')

    const banner = renderDisconnectBannerResult('skillsmith', result)
    expect(banner).not.toBe('')
    expect(banner).toContain('[mcp-disconnect]')
    expect(banner).toContain('could not be read')
    expect(banner).toContain('EISDIR')
  })
})

describe('readAndAckResult — valid JSON, invalid entry (SMI-6995 case c)', () => {
  it('a present entry that fails field validation reports malformed, not ok', () => {
    freshHome()
    const repoKey = '/fake/repo'
    const statePath = resolveMcpDisconnectStatePath()
    mkdirSync(dirname(statePath), { recursive: true })
    // `success`-shaped mistake: containerStatus holds a value outside the
    // documented literal union. A `typeof` spot-check would accept this
    // (it's a string) and read it as `ok`, recreating the exact collapse
    // this module exists to remove one layer down.
    writeFileSync(
      statePath,
      JSON.stringify({
        [repoKey]: {
          skillsmith: {
            totalCount: 3,
            sinceAckCount: 1,
            lastTimestamp: '2026-01-01T00:00:00.000Z',
            lastTool: 'mcp__skillsmith__search',
            lastErrorExcerpt: 'transport closed',
            containerStatus: 'banana',
          },
        },
      })
    )

    const result = readAndAckResult(repoKey, 'skillsmith')
    expect(result.status).toBe('malformed')

    const banner = renderDisconnectBannerResult('skillsmith', result)
    expect(banner).not.toBe('')
  })
})

describe('RULE 1 — a malformed or unreadable read must never ack (SMI-6995 case e)', () => {
  it('a malformed state file is left byte-for-byte identical by readAndAckResult', () => {
    freshHome()
    const repoKey = '/fake/repo'
    const statePath = resolveMcpDisconnectStatePath()
    mkdirSync(dirname(statePath), { recursive: true })
    const malformedBytes = '{not valid json'
    writeFileSync(statePath, malformedBytes)
    const before = readFileSync(statePath, 'utf8')

    const result = readAndAckResult(repoKey, 'skillsmith')
    expect(result.status).toBe('malformed')

    const after = readFileSync(statePath, 'utf8')
    expect(after).toBe(before)
    expect(after).toBe(malformedBytes)
  })
})

describe('RULE 2 — a lock-acquisition timeout reports lock-timeout, never missing (SMI-6995 case f)', () => {
  it('readAndAckResult reports lock-timeout (distinct from missing) when the lock cannot be acquired in time, reusing the existing hold-lock mechanism', async () => {
    freshHome()
    const repoKey = '/fake/repo'
    // Seed a real, valid, unacknowledged entry while the lock is free — this
    // proves `lock-timeout` is distinguishable from an unrelated `missing`
    // read (an empty state file would ALSO look like "nothing to report" if
    // the two were conflated), not merely the default when nothing is there.
    recordDisconnect(repoKey, 'skillsmith', {
      tool: 'mcp__skillsmith__search',
      errorExcerpt: 'transport closed',
      timestamp: new Date().toISOString(),
    })

    process.env.SKILLSMITH_MCP_DISCONNECT_LOCK_ACQUIRE_TIMEOUT_MS = '150'
    const dir = tmpDir('mcp-disconnect-timeout-result-reader')
    const ready = join(dir, 'ready')
    const go = join(dir, 'go')
    const holder = spawnWorker('hold-lock', ready, go, repoKey, 'skillsmith', ['3000'])
    await waitForAsync(() => existsSync(ready))
    writeFileSync(go, '1')
    await sleep(50) // let the holder acquire before we contend

    const result = readAndAckResult(repoKey, 'skillsmith')
    expect(result.status).toBe('lock-timeout')

    const banner = renderDisconnectBannerResult('skillsmith', result)
    expect(banner).not.toBe('')
    expect(banner).toContain('held the lock')
    expect(banner.toLowerCase()).not.toContain('missing')

    await holder
    // Nothing was lost — the seeded entry is still there, unacknowledged,
    // for the next attempt (same conservation property `readAndAck`'s own
    // lock-timeout test already proves for the legacy accessor).
    expect(readState()[repoKey]?.skillsmith?.sinceAckCount).toBe(1)
  }, 10_000)
})

// Hold times below are 3 s on purpose: macOS `lockf -t` waits whole seconds (a
// 150 ms budget waits 1 s), so a shorter hold lets the contender win on release.

// ── Real-concurrency tests (pass-3 C1/C2) ──────────────────────────────────────

describe('real OS-process concurrency: two-producer collision', () => {
  it('loses no updates across several iterations of two genuinely concurrent processes', async () => {
    freshHome()
    const repoKey = '/fake/repo'
    const ITERATIONS = 5
    for (let i = 0; i < ITERATIONS; i++) {
      const dir = tmpDir('mcp-disconnect-barrier')
      const ready1 = join(dir, 'ready1')
      const ready2 = join(dir, 'ready2')
      const go = join(dir, 'go')
      const p1 = spawnWorker('record', ready1, go, repoKey, 'skillsmith', [
        'toolA',
        'transport closed',
      ])
      const p2 = spawnWorker('record', ready2, go, repoKey, 'skillsmith', [
        'toolB',
        'transport closed',
      ])
      await waitForAsync(() => existsSync(ready1) && existsSync(ready2))
      writeFileSync(go, '1')
      await Promise.all([p1, p2])
    }
    const state = readState()
    expect(state[repoKey]?.skillsmith?.totalCount).toBe(ITERATIONS * 2)
    expect(state[repoKey]?.skillsmith?.sinceAckCount).toBe(ITERATIONS * 2)
  }, 30_000)
})

describe('real OS-process concurrency: producer/consumer interleave with seeded history', () => {
  it('never drops an event, accounting for history that predates the race (pass-3 #5)', async () => {
    freshHome()
    const repoKey = '/fake/repo'

    // Seed prior, already-existing (unacknowledged) history BEFORE the race —
    // the pass-2 revision's invariant only held for fresh state; this proves
    // the fix accounts for it.
    for (let i = 0; i < 3; i++) {
      recordDisconnect(repoKey, 'skillsmith', {
        tool: 'seed',
        errorExcerpt: 'transport closed',
        timestamp: new Date().toISOString(),
      })
    }
    const initial = readState()[repoKey]!.skillsmith!
    expect(initial.totalCount).toBe(3)

    const ITERATIONS = 4
    let acknowledgedThisRun = 0
    for (let i = 0; i < ITERATIONS; i++) {
      const dir = tmpDir('mcp-disconnect-interleave')
      const readyP = join(dir, 'readyP')
      const readyC = join(dir, 'readyC')
      const go = join(dir, 'go')
      const producer = spawnWorker('record', readyP, go, repoKey, 'skillsmith', [
        `tool${i}`,
        'transport closed',
      ])
      const consumer = spawnWorker('ack', readyC, go, repoKey, 'skillsmith')
      await waitForAsync(() => existsSync(readyP) && existsSync(readyC))
      writeFileSync(go, '1')
      const [, consumerResult] = await Promise.all([producer, consumer])
      const acked: McpDisconnectEntry | null = JSON.parse(consumerResult.stdout || 'null')
      if (acked) acknowledgedThisRun += acked.sinceAckCount
    }

    const final = readState()[repoKey]!.skillsmith!
    // Conservation invariant: everything ever produced (seed + this run) is
    // either reflected in the final unacknowledged count or was captured by
    // an ack during the run — nothing vanishes, regardless of which caller's
    // lock acquisition won each individual race.
    expect(final.totalCount).toBe(initial.totalCount + ITERATIONS)
    expect(final.sinceAckCount + acknowledgedThisRun).toBe(final.totalCount)
  }, 30_000)
})

describe('lock-acquisition timeout — fail-soft (the durable write may be skipped, but nothing throws)', () => {
  it('recordDisconnect returns false and does not persist when the lock cannot be acquired in time', async () => {
    freshHome()
    process.env.SKILLSMITH_MCP_DISCONNECT_LOCK_ACQUIRE_TIMEOUT_MS = '150'

    const dir = tmpDir('mcp-disconnect-timeout-producer')
    const ready = join(dir, 'ready')
    const go = join(dir, 'go')
    const holder = spawnWorker('hold-lock', ready, go, '/fake/repo', 'skillsmith', ['3000'])
    await waitForAsync(() => existsSync(ready))
    writeFileSync(go, '1')
    await sleep(50) // let the holder acquire before we contend

    const persisted = recordDisconnect('/fake/repo', 'skillsmith', {
      tool: 'mcp__skillsmith__search',
      errorExcerpt: 'transport closed',
      timestamp: new Date().toISOString(),
    })
    expect(persisted).toBe(false)
    expect(readState()['/fake/repo']?.skillsmith).toBeUndefined()

    await holder
  }, 10_000)

  it('readAndAck returns null and does not crash when the lock cannot be acquired in time', async () => {
    freshHome()
    // Seed an unacknowledged entry while the lock is free.
    recordDisconnect('/fake/repo', 'skillsmith', {
      tool: 'mcp__skillsmith__search',
      errorExcerpt: 'transport closed',
      timestamp: new Date().toISOString(),
    })

    process.env.SKILLSMITH_MCP_DISCONNECT_LOCK_ACQUIRE_TIMEOUT_MS = '150'
    const dir = tmpDir('mcp-disconnect-timeout-consumer')
    const ready = join(dir, 'ready')
    const go = join(dir, 'go')
    const holder = spawnWorker('hold-lock', ready, go, '/fake/repo', 'skillsmith', ['3000'])
    await waitForAsync(() => existsSync(ready))
    writeFileSync(go, '1')
    await sleep(50)

    expect(readAndAck('/fake/repo', 'skillsmith')).toBeNull()

    await holder
    // Nothing was lost — the seeded entry is still there, unacknowledged, for the next attempt.
    expect(readState()['/fake/repo']?.skillsmith?.sinceAckCount).toBe(1)
  }, 10_000)
})

// ── SMI-7368 Wave 2: kernel lock (M1-M6) ───────────────────────────────────────

const lockFilePath = (): string => `${resolveMcpDisconnectStatePath()}.flock`
const legacyLockDir = (): string => `${resolveMcpDisconnectStatePath()}.lock`
const readSkipLog = (): string => {
  try {
    return readFileSync(resolveMcpDisconnectLogPath(new Date()), 'utf8')
  } catch {
    return ''
  }
}
const EVENT = (): {
  tool: string
  errorExcerpt: string
  timestamp: string
} => ({ tool: 'mcp__skillsmith__search', errorExcerpt: 'transport closed', timestamp: 'now' })

/** Start `hold-lock` for holdMs and wait until it holds the kernel lock. */
async function holdLockFor(holdMs: number, label: string): Promise<ChildProcess> {
  const dir = tmpDir(label)
  const ready = join(dir, 'ready')
  const go = join(dir, 'go')
  const holder = startWorker('hold-lock', ready, go, '/fake/repo', 'skillsmith', [String(holdMs)])
  await waitForAsync(() => existsSync(ready))
  writeFileSync(go, '1')
  await sleep(250) // past go: the holder has acquired the lock
  return holder
}

describe('M1 two writers never overlap (interval log)', () => {
  it('four concurrent processes take turns: every enter is followed by its own exit', async () => {
    freshHome()
    process.env.SKILLSMITH_MCP_DISCONNECT_LOCK_ACQUIRE_TIMEOUT_MS = '15000'
    const ITERATIONS = 3
    const WORKERS = 4
    for (let i = 0; i < ITERATIONS; i++) {
      const dir = tmpDir('mcp-disconnect-m1')
      const log = join(dir, 'intervals.log')
      const go = join(dir, 'go')
      const readies = Array.from({ length: WORKERS }, (_, w) => join(dir, `ready${w}`))
      const kids = readies.map((r) =>
        spawnWorker('interval', r, go, '/fake/repo', 'skillsmith', [log, '40'])
      )
      await waitForAsync(() => readies.every((r) => existsSync(r)))
      writeFileSync(go, '1')
      await Promise.all(kids)
      const lines = readFileSync(log, 'utf8').trim().split('\n')
      // presence: all four took the lock; absence: no interleaving
      expect(lines).toHaveLength(WORKERS * 2)
      for (let k = 0; k < lines.length; k += 2) {
        const [enterWord, pid] = lines[k]!.split(' ')
        expect(enterWord).toBe('enter')
        expect(lines[k + 1]).toBe(`exit ${pid}`)
      }
    }
  }, 60_000)
})

describe('M2 legacy .lock directories no longer block a write (the stranding states, plus a reclaimable one)', () => {
  const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid
  const states: Array<[string, (dir: string) => void]> = [
    ['ownerless', () => {}],
    ['ownerless with a subdirectory', (d) => mkdirSync(join(d, '.reclaiming'))],
    ['empty owner file', (d) => writeFileSync(join(d, 'owner'), '')],
    ['unparseable owner file', (d) => writeFileSync(join(d, 'owner'), 'not-a-pid')],
    [
      'dead owner with a subdirectory',
      (d) => {
        writeFileSync(join(d, 'owner'), String(deadPid()))
        mkdirSync(join(d, '.reclaiming'))
      },
    ],
  ]
  it.each(states)('%s', (_name, seed) => {
    freshHome()
    process.env.SKILLSMITH_MCP_DISCONNECT_LOCK_ACQUIRE_TIMEOUT_MS = '300'
    const legacy = legacyLockDir()
    mkdirSync(legacy, { recursive: true })
    seed(legacy)
    const old = new Date(Date.now() - 60_000)
    utimesSync(legacy, old, old) // past the old 10 s stale threshold
    const before = readdirSyncSafe(legacy)

    expect(recordDisconnect('/fake/repo', 'skillsmith', EVENT())).toBe(true)
    expect(readState()['/fake/repo']?.skillsmith?.totalCount).toBe(1)
    // the legacy directory is ignored, never removed or altered
    expect(existsSync(legacy)).toBe(true)
    expect(readdirSyncSafe(legacy)).toEqual(before)
  })
})

function readdirSyncSafe(dir: string): string[] {
  return spawnSync('ls', ['-A', dir], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean)
}

describe('M3 a SIGKILLed writer frees the lock', () => {
  it('a contender is refused (busy) while the holder lives and acquires at once after SIGKILL', async () => {
    freshHome()
    process.env.SKILLSMITH_MCP_DISCONNECT_LOCK_ACQUIRE_TIMEOUT_MS = '150'
    const holder = await holdLockFor(30_000, 'mcp-disconnect-m3')
    const exited = new Promise((r) => holder.once('exit', r))
    const during = withLock(() => 'x')
    expect(during).toMatchObject({ acquired: false, reason: 'busy' })

    holder.kill('SIGKILL')
    await exited
    process.env.SKILLSMITH_MCP_DISCONNECT_LOCK_ACQUIRE_TIMEOUT_MS = '2000'
    expect(withLock(() => 'ok')).toMatchObject({ acquired: true, result: 'ok' })
  }, 20_000)
})

describe('M4 no kernel lock tool: the write is skipped and the log says why', () => {
  it('the none seam makes recordDisconnect skip and log "no kernel lock tool"', () => {
    freshHome()
    process.env.SKILLSMITH_KERNEL_LOCK_TEST = '1'
    process.env.SKILLSMITH_KERNEL_LOCK_FORCE_TOOL = 'none'
    expect(recordDisconnect('/fake/repo', 'skillsmith', EVENT())).toBe(false)
    expect(existsSync(resolveMcpDisconnectStatePath())).toBe(false)
    expect(readSkipLog()).toContain('no kernel lock tool')
    expect(withLock(() => 'x')).toMatchObject({ acquired: false, reason: 'no-tool' })
  })
})

describe('M5 readAndAckResult reports each failure as itself; the state file is untouched', () => {
  const seed = (): Buffer => {
    recordDisconnect('/fake/repo', 'skillsmith', EVENT())
    return readFileSync(resolveMcpDisconnectStatePath())
  }

  it('M5a busy: another process holds the kernel lock -> lock-timeout, "held the lock"', async () => {
    freshHome()
    const before = seed()
    process.env.SKILLSMITH_MCP_DISCONNECT_LOCK_ACQUIRE_TIMEOUT_MS = '150'
    const holder = await holdLockFor(3000, 'mcp-disconnect-m5a')
    const result = readAndAckResult('/fake/repo', 'skillsmith')
    expect(result.status).toBe('lock-timeout')
    expect(renderDisconnectBannerResult('skillsmith', result)).toContain('held the lock')
    expect(readFileSync(resolveMcpDisconnectStatePath()).equals(before)).toBe(true)
    await new Promise((r) => holder.once('exit', r))
  }, 15_000)

  it('M5b no tool -> lock-unavailable/no-tool with its own wording, not "held the lock"', () => {
    freshHome()
    const before = seed()
    process.env.SKILLSMITH_KERNEL_LOCK_TEST = '1'
    process.env.SKILLSMITH_KERNEL_LOCK_FORCE_TOOL = 'none'
    const result = readAndAckResult('/fake/repo', 'skillsmith')
    expect(result).toMatchObject({ status: 'lock-unavailable', cause: 'no-tool' })
    const banner = renderDisconnectBannerResult('skillsmith', result)
    expect(banner).toContain('flock')
    expect(banner).toContain('lockf')
    expect(banner).toContain('cannot be recorded')
    expect(banner).not.toContain('held the lock')
    expect(readFileSync(resolveMcpDisconnectStatePath()).equals(before)).toBe(true)
  })

  it('M5c tool failure (injected through deps) -> lock-unavailable/error carrying the detail', () => {
    freshHome()
    const before = seed()
    const failOpen: Partial<KernelLockDeps> = {
      openSync: (path, flags, mode) => {
        if (path.endsWith('.flock')) throw Object.assign(new Error('injected'), { code: 'EACCES' })
        return openSyncReal(path, flags, mode)
      },
    }
    const result = readAndAckResult('/fake/repo', 'skillsmith', failOpen)
    expect(result).toMatchObject({ status: 'lock-unavailable', cause: 'error' })
    expect(result).not.toHaveProperty('inconclusive')
    const banner = renderDisconnectBannerResult('skillsmith', result)
    expect(banner).toContain('EACCES')
    expect(banner).toContain('next: inspect')
    expect(banner).not.toContain('next: retry')
    expect(banner).not.toContain('held the lock')
    expect(readFileSync(resolveMcpDisconnectStatePath()).equals(before)).toBe(true)
  })

  it('M5d an inconclusive lock-tool check -> lock-unavailable/error, inconclusive, "next: retry" (not inspect)', () => {
    freshHome()
    const before = seed()
    const savedTmp = process.env.TMPDIR
    // A fresh PATH is a fresh detection-cache key, so the probe really runs; with
    // no temp dir it cannot decide.
    process.env.PATH = `${tmpDir('mcp-disconnect-m5d-path')}:${savedPath}`
    process.env.TMPDIR = join(tmpDir('mcp-disconnect-m5d-tmp'), 'does-not-exist')
    try {
      const result = readAndAckResult('/fake/repo', 'skillsmith')
      expect(result).toMatchObject({
        status: 'lock-unavailable',
        cause: 'error',
        inconclusive: true,
        detail: expect.stringContaining('cannot create a temp dir'),
      })
      const banner = renderDisconnectBannerResult('skillsmith', result)
      expect(banner).toContain('inconclusive')
      expect(banner).toContain('next: retry')
      expect(banner).not.toContain('inspect')
      expect(banner).not.toContain('held the lock')
    } finally {
      if (savedTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = savedTmp
    }
    expect(readFileSync(resolveMcpDisconnectStatePath()).equals(before)).toBe(true)
  })

  it('M5e a tool exit status (not busy) -> lock-unavailable/error, "next: inspect" (not retry)', () => {
    freshHome()
    const before = seed() // also caches detection for this PATH, so the fake reaches acquire
    const exit7: Partial<KernelLockDeps> = {
      spawnSync: () => ({ pid: 0, status: 7, signal: null }),
    }
    const result = readAndAckResult('/fake/repo', 'skillsmith', exit7)
    expect(result).toMatchObject({
      status: 'lock-unavailable',
      cause: 'error',
      detail: expect.stringContaining('status 7'),
    })
    expect(result).not.toHaveProperty('inconclusive')
    const banner = renderDisconnectBannerResult('skillsmith', result)
    expect(banner).toContain('next: inspect')
    expect(banner).not.toContain('next: retry')
    expect(readFileSync(resolveMcpDisconnectStatePath()).equals(before)).toBe(true)
  })
})

describe('M6 the lock file is replaced after acquire and before the write', () => {
  it('the write is skipped, the result is lock-lost, and the reader maps it to lock-unavailable/error', () => {
    freshHome()
    const state = resolveMcpDisconnectStatePath()
    // A `docker` shim runs inside the lock (recordDisconnect's container probe)
    // and swaps the lock file for a new one, as an unlink-and-recreate would.
    const bin = join(tmpDir('mcp-disconnect-m6-bin'), 'bin')
    mkdirSync(bin)
    const shim = join(bin, 'docker')
    writeFileSync(shim, `#!/bin/sh\nrm -f '${lockFilePath()}'\n: > '${lockFilePath()}'\n`)
    chmodSync(shim, 0o755)
    process.env.PATH = `${bin}:${savedPath}`

    expect(recordDisconnect('/fake/repo', 'skillsmith', EVENT())).toBe(false)
    expect(existsSync(state)).toBe(false)
    expect(readSkipLog()).toContain('lock-lost')

    // Reader: seed the file while the shim is off, then lose the lock during the ack.
    process.env.PATH = savedPath
    expect(recordDisconnect('/fake/repo', 'skillsmith', EVENT())).toBe(true)
    const before = readFileSync(state)
    const swapAtStat: Partial<KernelLockDeps> = {
      statSync: (path) => {
        const real = statSyncReal(path, { bigint: true })
        if (path.endsWith('.flock')) {
          rmSync(path)
          writeFileSync(path, '')
        }
        return real
      },
    }
    const result = readAndAckResult('/fake/repo', 'skillsmith', swapAtStat)
    expect(result).toMatchObject({ status: 'lock-unavailable', cause: 'error' })
    expect(result).not.toHaveProperty('inconclusive')
    const banner = renderDisconnectBannerResult('skillsmith', result)
    expect(banner).toContain('next: inspect')
    expect(banner).not.toContain('next: retry')
    expect(readFileSync(state).equals(before)).toBe(true)
  })
})

describe('contention keeps its meaning with a real held kernel lock', () => {
  it('a live holder is never displaced, however long the lock is held', async () => {
    freshHome()
    process.env.SKILLSMITH_MCP_DISCONNECT_LOCK_ACQUIRE_TIMEOUT_MS = '400'
    const holder = await holdLockFor(3000, 'mcp-disconnect-live')
    expect(withLock(() => 'stolen')).toMatchObject({ acquired: false, reason: 'busy' })
    await new Promise((r) => holder.once('exit', r))
    expect(withLock(() => 'ok').acquired).toBe(true)
  }, 15_000)
})
