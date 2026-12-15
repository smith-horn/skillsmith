/**
 * scripts/tests/ruflo-launch-guard.test.ts -- SMI-6744 A1.8, ADR-170 §§ 4, 7.
 *
 * Exercises scripts/ruflo-launch-guard.mjs, the per-spawn guard
 * scripts/mcp-ruflo-launcher.sh pipes into `docker exec -i <svc> node -`
 * immediately before it execs the real ruflo server.
 *
 * The guard reads /proc/<pid>/stat and holds its mutex with a SQLite
 * `BEGIN IMMEDIATE` (a kernel fcntl lock), so this suite needs Linux AND a
 * loadable better-sqlite3. It SKIPS cleanly, printing why, everywhere else
 * -- this host session's own `npx vitest run` of this file on macOS is
 * expected to report the skip reason, not a pass. That is the honest
 * never-ran state, not a green result.
 *
 * WHAT THESE ARMS PIN (A1.8 redesign). The cross-family pre-merge gate
 * blocked the A1.4 sibling-FILE protocol on two paths that both end in a
 * LIVE lock record being deleted. The replacement makes deletion
 * structurally impossible rather than merely unlikely, so the arms are
 * about two properties:
 *   (1) the mutex is an OS-released lock -- contenders SERIALIZE inside
 *       the busy timeout, REFUSE past it, and a SIGKILLed holder's lock is
 *       released by the kernel with nothing left to clean up;
 *   (2) the guard NEVER removes the runtime's state.lock, in any branch,
 *       including when the lock is replaced underneath it between
 *       classification and action;
 *   (3) (SMI-7320 D-9) it proceeds past an existing state.lock ONLY when the
 *       record passes @claude-flow/cli 3.84.0's full dead-owner predicate
 *       (host, platform, pidns, boot equal to this container's; this
 *       container's pidns and boot readable; pid an integer in
 *       1..0x7fffffff and dead; byte-identical on a re-read), refuses with
 *       exit 5 on a live owner and exit 6 with recovery steps on everything
 *       else, including an orphaned state.lock.reclaim, and never waits.
 *       One fixture per predicate arm, each differing from a passing record
 *       in exactly one respect, beside a passing control.
 *
 * All arms use a real temp cwd with `.claude-flow/policy` and `.swarm`
 * pre-created (what scripts/ruflo-service-entrypoint.sh does at container
 * start) and a real file for RUFLO_GUARD_CLI_PATH so the entrypoint
 * realpath check passes. Every arm prints its measured elapsed times, so a
 * timing-shaped regression is visible in the run output and not only in a
 * threshold that happened to still hold.
 *
 * RUFLO_GUARD_TEST_OVERRIDE_PATH points the whole suite at a different
 * guard file (a mutated scratch copy) without editing this file per
 * mutation -- used only for the red-test protocol (CLAUDE.md's "a
 * regression test you have not run against the unfixed code is
 * unverified"), never in normal runs.
 *
 * The M-14 (setpriv) arms additionally require the `setpriv` binary AND
 * real root (CAP_SETUID, to drop to an unprivileged uid) -- both true in
 * the dev/ruflo containers, but not guaranteed of every CI runner, so
 * those two arms carry their own independent skip guard and print why.
 */
import { describe, expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require_ = createRequire(import.meta.url)
const GUARD_PATH =
  process.env.RUFLO_GUARD_TEST_OVERRIDE_PATH ||
  fileURLToPath(new URL('../ruflo-launch-guard.mjs', import.meta.url))
const isLinux = process.platform === 'linux'

/**
 * The guard resolves better-sqlite3 by ABSOLUTE path (it is piped into a
 * bare `node -` with no node_modules of its own), defaulting to the served
 * ruflo image's copy. Inside the dev container that path does not exist, so
 * the suite resolves the workspace copy and hands it to the guard through
 * the RUFLO_GUARD_SQLITE_MODULE seam. A bare specifier would NOT work --
 * the guard resolves relative to its own cwd, which is a temp dir here.
 */
function resolveSqliteModule(): string | null {
  const servedImageCopy = '/opt/ruflo-seed/node_modules/better-sqlite3'
  for (const candidate of [servedImageCopy, 'better-sqlite3']) {
    try {
      return require_.resolve(candidate)
    } catch {
      // try the next candidate
    }
  }
  return null
}

const sqliteModule = isLinux ? resolveSqliteModule() : null
const canRun = isLinux && sqliteModule !== null
const skipReason = !isLinux
  ? `skipped: no /proc on ${process.platform} -- this suite requires Linux (the ruflo service container or CI)`
  : sqliteModule === null
    ? 'skipped: better-sqlite3 is not resolvable here -- the guard mutex cannot be exercised'
    : ''

function commandExists(cmd: string): boolean {
  return spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).status === 0
}

// M-14 arms need real root (to drop privilege with setpriv) and the
// setpriv binary itself; neither is guaranteed off the dev/ruflo containers.
const isRoot = isLinux && process.getuid?.() === 0
const hasSetpriv = canRun && isRoot && commandExists('setpriv')
// '' when the arms actually run, matching the skipReason convention above,
// so a running title never carries a stale "(skipped: ...)" label.
const setprivSkipReason = hasSetpriv
  ? ''
  : !canRun
    ? skipReason
    : !isRoot
      ? 'skipped: M-14 arms require running as root (to setpriv down to an unprivileged uid)'
      : 'skipped: setpriv binary not found on PATH'

/** A pid that cannot exist (above every Linux pid_max), so /proc says ENOENT
 * and kill(pid, 0) says ESRCH -- yet it is 0x7fffffff, the top of the
 * runtime's own valid range, so a record naming it passes the pid arm. */
const DEAD_PID = 2147483647

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** Measured timings go to stdout so every arm's numbers are in the run log. */
const note = (line: string) => process.stdout.write(`    [measured] ${line}\n`)

/** The redb header the 3.84.0 native backend writes (measured, D-10 reruns). */
const REDB_HEAD = Buffer.from('726564621a0aa90d0a02000000100000', 'hex')
const storePathOf = (cwd: string) => join(cwd, '.swarm', 'agentdb-memory.db.ruvector')
const markerPathOf = (cwd: string) => join(cwd, '.swarm', '.allow-store-create')

/** A cwd shaped like a served volume after cutover: the redb vector store is
 * present (SMI-7320 D-10), so every arm that isn't about the store gets past
 * the store check. The store arms replace or remove it. */
function makeCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ruflo-guard-test-'))
  mkdirSync(join(dir, '.claude-flow', 'policy'), { recursive: true })
  mkdirSync(join(dir, '.swarm'), { recursive: true })
  writeFileSync(storePathOf(dir), REDB_HEAD)
  return dir
}

function makeCliPath(cwd: string): string {
  const p = join(cwd, 'fake-cli.js')
  writeFileSync(p, '// fixture\n')
  return p
}

const policyDirOf = (cwd: string) => join(cwd, '.claude-flow', 'policy')
const mutexPathOf = (cwd: string) => join(policyDirOf(cwd), 'state.lock.launcher.db')
const realLockPathOf = (cwd: string) => join(policyDirOf(cwd), 'state.lock')

interface GuardRun {
  status: number | null
  signal: NodeJS.Signals | null
  output: string
  /** Absolute wall-clock bounds, so an arm can assert that one guard
   * finished AFTER another rather than trusting an absolute duration -- a
   * container-wide stall moves both, and only the relation survives it. */
  startedAt: number
  endedAt: number
  elapsed: number
}

/**
 * Starts the guard and returns the live child plus a promise of its result.
 * `spawn`, not `spawnSync`: the contention arms must start a second guard
 * while the first is still mid-hold, and the SIGKILL arm needs the holder's
 * real pid. stdout and stderr are merged -- every guard message is on
 * stderr, and an arm asserting a success-path message would read '' if
 * stderr were dropped.
 */
/** Child env for one guard run. An `extraEnv` value of `undefined` DELETES that
 * key, so an arm can run the guard with VITEST removed (SMI-7025 arm G). */
type GuardEnv = Record<string, string | undefined>

function guardEnv(cliPath: string, extraEnv: GuardEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RUFLO_GUARD_CLI_PATH: cliPath,
    ...(sqliteModule ? { RUFLO_GUARD_SQLITE_MODULE: sqliteModule } : {}),
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

function launchGuard(cwd: string, cliPath: string, extraEnv: GuardEnv = {}) {
  const startedAt = Date.now()
  const child = spawn('node', [GUARD_PATH], {
    cwd,
    env: guardEnv(cliPath, extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (d) => {
    output += String(d)
  })
  child.stderr.on('data', (d) => {
    output += String(d)
  })
  const done = new Promise<GuardRun>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (status, signal) => {
      const endedAt = Date.now()
      resolve({ status, signal, output, startedAt, endedAt, elapsed: endedAt - startedAt })
    })
  })
  // `seen` exposes the output accumulated SO FAR, so an arm can wait for
  // the guard to announce a decision instead of guessing how long it takes
  // to reach one.
  return { child, done, seen: () => output }
}

/**
 * Resolves once the still-running guard has printed `marker`. Rejects with
 * everything it did print if it never does -- a silent timeout here would
 * turn a real regression into a differently-shaped assertion failure two
 * lines later.
 */
async function waitForOutput(
  guard: { seen: () => string },
  marker: string,
  timeoutMs = 15000
): Promise<number> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (guard.seen().includes(marker)) return Date.now() - startedAt
    await delay(20)
  }
  throw new Error(`guard never printed ${JSON.stringify(marker)}; saw: ${guard.seen()}`)
}

function runGuard(cwd: string, cliPath: string, extraEnv: GuardEnv = {}) {
  return launchGuard(cwd, cliPath, extraEnv).done
}

// ---- SMI-7320 D-9: lock records the 3.84.0 runtime would or would not reclaim

/**
 * This container's own identity, read the way policy-runtime.ts (3.84.0)
 * reads it. The guard child is spawned in this same container, so these are
 * also the guard's values -- a record built from them is one the runtime
 * here would accept as its own. Linux only (callers are all skipIf(!canRun)).
 */
function ownIdentity(): { host: string; platform: string; pidns: string; boot: string } {
  return {
    host: hostname(),
    platform: process.platform,
    pidns: readlinkSync('/proc/self/ns/pid'),
    boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
  }
}

type Fields = Record<string, unknown>

/** A 3.84.0-shaped record (pid, acquiredAt, host, platform, pidns, boot,
 * nonce) from THIS container whose pid is dead: it passes the runtime's
 * whole dead-owner predicate. `overrides` replaces fields; a value of
 * `undefined` removes that field from the record. */
function passingRecord(overrides: Fields = {}): Fields {
  const base: Fields = {
    pid: DEAD_PID,
    acquiredAt: Date.now() - 600000,
    ...ownIdentity(),
    nonce: '6f1b1a0e-0000-4000-8000-00000000d009',
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete base[key]
    else base[key] = value
  }
  return base
}

/** Writes `content` (a record, or raw bytes) at `path`, optionally backdating
 * its mtime by `ageMs`, and returns the exact bytes written. */
function writeLockFile(path: string, content: Fields | string, ageMs = 0): string {
  const raw = typeof content === 'string' ? content : JSON.stringify(content)
  writeFileSync(path, raw)
  if (ageMs !== 0) {
    const when = new Date(Date.now() - ageMs)
    utimesSync(path, when, when)
  }
  return raw
}

/** Exit-6 output must carry the exact recovery steps for the named file. */
function expectRecoverySteps(output: string, path: string): void {
  expect(output, `output: ${output}`).toContain(`cat ${path}`)
  expect(output, `output: ${output}`).toContain(`rm -f ${path}`)
  expect(output, `output: ${output}`).toContain('/proc/[0-9]*')
  expect(output, `output: ${output}`).toContain('never removes this file by itself')
}

/** The pre-3.84.0 promise, in any of the wordings this guard ever used. */
const SELF_HEAL_PROMISE = /clears its own lock|staleness (?:rule|window)|after \d+ms/

/**
 * Directly asks the kernel whether the launcher mutex is held right now, by
 * attempting the same `BEGIN IMMEDIATE` with a zero busy timeout. Used as a
 * KNOWN-POSITIVE before the SIGKILL arm kills its holder: without it, an
 * arm that killed a holder which had not yet acquired anything would pass
 * while proving nothing about kernel release.
 */
function mutexIsHeld(dbPath: string): boolean {
  const Database = require_(sqliteModule as string)
  const db = new Database(dbPath)
  try {
    db.pragma('busy_timeout = 0')
    db.exec('BEGIN IMMEDIATE')
    db.exec('COMMIT')
    return false
  } catch (err) {
    return String((err as { code?: string }).code || '').startsWith('SQLITE_BUSY')
  } finally {
    try {
      db.close()
    } catch {
      // best-effort
    }
  }
}

/** A real, currently-running pid (a detached sleeper), plus its killer. */
function spawnSleeper(): { pid: number; kill: () => void } {
  // stdio detached to /dev/null: otherwise the backgrounded `sleep`
  // inherits this `sh`'s pipe and spawnSync blocks for the full sleep.
  const r = spawnSync('sh', ['-c', 'sleep 120 </dev/null >/dev/null 2>&1 & echo $!'], {
    encoding: 'utf8',
  })
  const pid = Number(r.stdout.trim())
  expect(Number.isInteger(pid) && pid > 0, `sleeper spawn stderr: ${r.stderr}`).toBe(true)
  return {
    pid,
    kill: () => {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // already gone -- fine
      }
    },
  }
}

describe('ruflo-launch-guard.mjs (ADR-170 §§ 4, 7)', () => {
  const dirs: string[] = []
  function scratchCwd(): string {
    const dir = makeCwd()
    dirs.push(dir)
    return dir
  }

  // ---- 1-4: the mutex is an OS-released lock --------------------------

  it.skipIf(!canRun)(
    `arm 1: a contender WAITS inside the busy timeout rather than refusing (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      const a = launchGuard(cwd, cliPath, { RUFLO_GUARD_TEST_HOLD_MS: '1500' })
      await delay(200)
      const b = launchGuard(cwd, cliPath)
      const [ar, br] = await Promise.all([a.done, b.done])
      note(
        `arm 1: A exit=${ar.status} elapsed=${ar.elapsed}ms | B exit=${br.status} elapsed=${br.elapsed}ms | B ended ${br.endedAt - ar.endedAt}ms after A`
      )
      expect(ar.status, `A output: ${ar.output}`).toBe(0)
      expect(br.status, `B output: ${br.output}`).toBe(0)
      // The load-independent property: B cannot finish before A releases,
      // because it is waiting on A. A container-wide stall moves both
      // endpoints together, so only this RELATION is evidence -- an
      // absolute duration is not. Deferred BEGIN (no lock taken at all) and
      // a zero busy timeout both put B's end WELL before A's.
      expect(br.endedAt - ar.endedAt, `B output: ${br.output}`).toBeGreaterThanOrEqual(-50)
      // And it WAITED rather than refusing.
      expect(br.elapsed, `B output: ${br.output}`).toBeGreaterThanOrEqual(1000)
      expect(br.output).not.toContain('held by another launcher')
    },
    30000
  )

  it.skipIf(!canRun)(
    `arm 2: a contender REFUSES with exit 3, naming the holder, once the busy timeout elapses (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      const a = launchGuard(cwd, cliPath, { RUFLO_GUARD_TEST_HOLD_MS: '5000' })
      await delay(200)
      const br = await runGuard(cwd, cliPath)
      note(`arm 2: B exit=${br.status} elapsed=${br.elapsed}ms (holder pid ${a.child.pid})`)
      // Exit 3 is itself the proof that it REFUSED rather than outlasting
      // A's hold (acquiring late would have been exit 0), so no upper bound
      // is needed -- and an upper bound would only add a stall-shaped
      // flake. The floor is what matters: it must have waited out the full
      // busy timeout, which a zero busy_timeout would cut to ~50ms.
      expect(br.status, `B output: ${br.output}`).toBe(3)
      expect(br.elapsed, `B output: ${br.output}`).toBeGreaterThanOrEqual(2800)
      expect(br.output).toContain('held by another launcher')
      expect(br.output).toContain(`pid ${a.child.pid}`)
      // The refusal must not tell anyone to delete anything.
      expect(br.output).toContain('nothing to delete')
      const ar = await a.done
      note(`arm 2: A exit=${ar.status} elapsed=${ar.elapsed}ms`)
      expect(ar.status, `A output: ${ar.output}`).toBe(0)
    },
    30000
  )

  it.skipIf(!canRun)(
    `arm 3: three contenders all proceed and leave only the mutex db behind (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      // 600ms, not 1500ms: all three must complete INSIDE the 3000ms busy
      // timeout, and this container has been measured stalling for over 3s
      // at a time, so the convoy needs most of that budget as headroom
      // rather than spending it on the hold itself.
      const a = launchGuard(cwd, cliPath, { RUFLO_GUARD_TEST_HOLD_MS: '600' })
      await delay(50)
      const b = launchGuard(cwd, cliPath)
      await delay(50)
      const c = launchGuard(cwd, cliPath)
      const [ar, br, cr] = await Promise.all([a.done, b.done, c.done])
      note(
        `arm 3: A exit=${ar.status} elapsed=${ar.elapsed}ms | B exit=${br.status} elapsed=${br.elapsed}ms | C exit=${cr.status} elapsed=${cr.elapsed}ms`
      )
      const diag = `A: ${ar.output}\nB: ${br.output}\nC: ${cr.output}`
      expect([ar.status, br.status, cr.status], diag).toEqual([0, 0, 0])
      // The whole point of replacing the sibling-file protocol: no debris
      // to sweep, so nothing that a later sweep could delete out from under
      // a successor. No `.stale.<pid>`, no `state.lock.launcher`, no
      // leaked probe files, no `-wal`/`-shm`.
      expect(readdirSync(policyDirOf(cwd)).sort(), diag).toEqual(['state.lock.launcher.db'])
    },
    30000
  )

  it.skipIf(!canRun)(
    `arm 4: the kernel releases a SIGKILLed holder's mutex -- no staleness, nothing to recover (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      const mutexPath = mutexPathOf(cwd)
      const a = launchGuard(cwd, cliPath, { RUFLO_GUARD_TEST_HOLD_MS: '20000' })
      // KNOWN-POSITIVE first: confirm the mutex really is held before the
      // kill, so a pass cannot come from killing a holder that never held.
      let held = false
      const pollStartedAt = Date.now()
      for (let i = 0; i < 200 && !held; i++) {
        await delay(50)
        held = existsSync(mutexPath) && mutexIsHeld(mutexPath)
      }
      note(
        `arm 4: holder observed holding after ${Date.now() - pollStartedAt}ms (pid ${a.child.pid})`
      )
      expect(held, 'the holder never acquired the mutex -- the kill would prove nothing').toBe(true)
      process.kill(a.child.pid as number, 'SIGKILL')
      const ar = await a.done
      expect(ar.signal).toBe('SIGKILL')
      const br = await runGuard(cwd, cliPath)
      note(`arm 4: successor exit=${br.status} elapsed=${br.elapsed}ms`)
      expect(br.status, `successor output: ${br.output}`).toBe(0)
      // Exit 0 already proves release (a still-held lock ends in exit 3
      // after the busy timeout). The bound adds "immediately": it stays
      // under the 3000ms timeout with room for a container stall, rather
      // than pinning the ~25ms this actually measures.
      expect(br.elapsed, `successor output: ${br.output}`).toBeLessThan(2500)
      expect(readdirSync(policyDirOf(cwd)).sort()).toEqual(['state.lock.launcher.db'])
    },
    40000
  )

  // ---- 5-7: the guard never writes or removes the runtime's state.lock -

  it.skipIf(!canRun)(
    `arm 5: a state.lock REPLACED after classification survives untouched (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      const lockPath = realLockPathOf(cwd)
      // Pre-seed a record the guard will classify DEAD: it passes the
      // runtime's whole dead-owner predicate, so the guard proceeds.
      writeLockFile(lockPath, passingRecord())
      const sleeper = spawnSleeper()
      try {
        // The replacement must land strictly BETWEEN the guard's
        // classification and its action, and NO fixed delay can guarantee
        // that: this container has been measured stalling for over 3s,
        // which is long enough to put a 100ms (or an 800ms) write on the
        // wrong side of the guard's own first read -- the guard would then
        // classify the LIVE record and exit 5, a different arm entirely.
        // So the arm waits for the guard to ANNOUNCE its classification and
        // writes the replacement only then, inside the seam pause. That is
        // an observed fact rather than a timing guess.
        const g = launchGuard(cwd, cliPath, {
          RUFLO_GUARD_TEST_PAUSE_AFTER_REALLOCK_CLASSIFY_MS: '6000',
        })
        const sawAt = await waitForOutput(g, `classified dead (pid ${DEAD_PID} is not running`)
        const liveRecord = JSON.stringify(
          passingRecord({ pid: sleeper.pid, acquiredAt: Date.now() })
        )
        writeFileSync(lockPath, liveRecord)
        const r = await g.done
        note(
          `arm 5: classification seen at +${sawAt}ms, replacement written immediately after; guard exit=${r.status} elapsed=${r.elapsed}ms`
        )
        expect(r.status, `guard output: ${r.output}`).toBe(0)
        // It classified the pre-seeded DEAD record, not the replacement.
        expect(r.output, `guard output: ${r.output}`).toContain(`pid ${DEAD_PID} is not running`)
        // And it was still inside the seam pause when the replacement
        // landed -- otherwise this arm proves nothing about that window.
        expect(r.elapsed, `guard output: ${r.output}`).toBeGreaterThan(sawAt)
        // And the LIVE successor record is still there, byte for byte.
        expect(existsSync(lockPath), `guard output: ${r.output}`).toBe(true)
        expect(readFileSync(lockPath, 'utf8')).toBe(liveRecord)
      } finally {
        sleeper.kill()
      }
    },
    30000
  )

  // ---- D-9 (SMI-7320): the 3.84.0 runtime's dead-owner predicate ---------
  //
  // Each refusing fixture differs from passingRecord() in exactly ONE
  // respect, so the passing controls below prove that respect alone is what
  // flips the outcome. Refusing fixtures backdate the lock's mtime by 60 s
  // (past 3.56.1's old 30 s window), so a guard still modelling that window
  // PROCEEDS on them at once instead of refusing; the passing controls keep
  // a fresh mtime, so a guard that still WAITS a window fails their
  // no-wait ceiling. Every row also pins the lock's bytes afterwards: no
  // branch may write or remove it.

  interface PredicateRow {
    arm: string
    record: () => Fields | string
    exit: 0 | 5 | 6
    /** Substring of the classification reason that names the deciding arm. */
    reason: string
    env?: GuardEnv
  }
  const predicateRows: PredicateRow[] = [
    // Passing controls.
    {
      arm: 'a 3.84.0 record (with nonce) from this container, pid dead',
      record: () => passingRecord(),
      exit: 0,
      reason: `pid ${DEAD_PID} is not running, and host, platform, pidns and boot match`,
    },
    {
      arm: 'a 3.56.1-shaped record (no nonce) from this container, pid dead',
      record: () => passingRecord({ nonce: undefined }),
      exit: 0,
      reason: `pid ${DEAD_PID} is not running, and host, platform, pidns and boot match`,
    },
    // Identity arms: strict equality with this container's own values.
    {
      arm: 'host mismatch',
      record: () => passingRecord({ host: 'd9-other-host' }),
      exit: 6,
      reason: 'host "d9-other-host" is not this container\'s',
    },
    {
      arm: 'platform mismatch',
      record: () => passingRecord({ platform: 'darwin' }),
      exit: 6,
      reason: 'platform "darwin" is not this container\'s "linux"',
    },
    {
      arm: 'pidns mismatch',
      record: () => passingRecord({ pidns: 'pid:[1]' }),
      exit: 6,
      reason: 'pidns "pid:[1]" is not this container\'s',
    },
    {
      arm: 'boot mismatch',
      record: () => passingRecord({ boot: '00000000-0000-4000-8000-000000000000' }),
      exit: 6,
      reason: 'boot "00000000-0000-4000-8000-000000000000" is not this container\'s',
    },
    {
      arm: 'a 3.42.4 record ({pid, acquiredAt} only: no host, platform, pidns, boot)',
      record: () => ({ pid: DEAD_PID, acquiredAt: Date.now() - 600000 }),
      exit: 6,
      reason: "pidns absent is not this container's",
    },
    // Linux arm: the runtime refuses when its own pidns / boot id is
    // undefined. The record omits that same field, so the equality arm
    // PASSES (undefined === undefined) and only the Linux arm can refuse.
    {
      arm: "this container's own pid namespace unreadable",
      record: () => passingRecord({ pidns: undefined }),
      env: { RUFLO_GUARD_TEST_UNREADABLE_IDENTITY: 'pidns' },
      exit: 6,
      reason: "this container's own pid namespace is unreadable",
    },
    {
      arm: "this container's own boot id unreadable",
      record: () => passingRecord({ boot: undefined }),
      env: { RUFLO_GUARD_TEST_UNREADABLE_IDENTITY: 'boot' },
      exit: 6,
      reason: "this container's own boot id is unreadable",
    },
    // Pid arm: an integer in 1..0x7fffffff.
    {
      arm: 'non-integer pid (1.5)',
      record: () => passingRecord({ pid: 1.5 }),
      exit: 6,
      reason: 'pid 1.5 is not an integer in 1..2147483647',
    },
    {
      arm: 'non-number pid ("123")',
      record: () => passingRecord({ pid: '123' }),
      exit: 6,
      reason: 'pid "123" is not an integer in 1..2147483647',
    },
    {
      arm: 'out-of-range pid (0x80000000)',
      record: () => passingRecord({ pid: 2147483648 }),
      exit: 6,
      reason: 'pid 2147483648 is not an integer in 1..2147483647',
    },
    {
      arm: 'out-of-range pid (0)',
      record: () => passingRecord({ pid: 0 }),
      exit: 6,
      reason: 'pid 0 is not an integer in 1..2147483647',
    },
    // Unresolved: not a record the runtime can read at all.
    {
      arm: 'unresolved: not JSON',
      record: () => 'not json at all',
      exit: 6,
      reason: 'not valid JSON',
    },
    {
      arm: 'unresolved: empty file (an owner that died before recording itself)',
      record: () => '',
      exit: 6,
      reason: 'not valid JSON',
    },
    {
      arm: 'unresolved: JSON null',
      record: () => 'null',
      exit: 6,
      reason: 'the record is null',
    },
  ]

  it.skipIf(!canRun).each(predicateRows)(
    `D-9 predicate: $arm -> exit $exit (${skipReason})`,
    async ({ record, exit, reason, env }) => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      const lockPath = realLockPathOf(cwd)
      const raw = writeLockFile(lockPath, record(), exit === 0 ? 0 : 60000)
      const r = await runGuard(cwd, cliPath, env ?? {})
      note(`D-9 predicate: exit=${r.status} elapsed=${r.elapsed}ms`)
      expect(r.status, `output: ${r.output}`).toBe(exit)
      expect(r.output, `output: ${r.output}`).toContain(reason)
      if (exit === 0) {
        expect(r.output, `output: ${r.output}`).toContain(
          "passes the runtime's dead-owner predicate; proceeding"
        )
        // Never waits a window: 3.56.1's guard slept up to 30 s here.
        expect(r.elapsed, `output: ${r.output}`).toBeLessThan(10000)
      } else {
        expect(r.output, `output: ${r.output}`).toContain('the runtime will never reclaim it')
        expectRecoverySteps(r.output, lockPath)
      }
      expect(r.output, `output: ${r.output}`).not.toMatch(SELF_HEAL_PROMISE)
      expect(readFileSync(lockPath, 'utf8'), `output: ${r.output}`).toBe(raw)
    },
    45000
  )

  it.skipIf(!canRun)(
    `D-9 predicate: a directory at the lock path is unresolved -> exit 6, left in place (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const lockPath = realLockPathOf(cwd)
      mkdirSync(lockPath)
      const r = await runGuard(cwd, makeCliPath(cwd))
      expect(r.status, `output: ${r.output}`).toBe(6)
      expect(r.output, `output: ${r.output}`).toContain('not a regular file of at most 1024 bytes')
      expect(existsSync(lockPath), `output: ${r.output}`).toBe(true)
    },
    30000
  )

  it.skipIf(!canRun)(
    `D-9 predicate: a live pid from this container refuses with exit 5, no self-heal promised; a recycled one exits 6 (${skipReason})`,
    async () => {
      const sleeper = spawnSleeper()
      try {
        // Live: identity matches, pid alive, started before acquiredAt.
        const liveCwd = scratchCwd()
        const liveLock = realLockPathOf(liveCwd)
        const liveRaw = writeLockFile(
          liveLock,
          passingRecord({ pid: sleeper.pid, acquiredAt: Date.now() }),
          60000
        )
        const live = await runGuard(liveCwd, makeCliPath(liveCwd))
        note(`D-9 live pid: exit=${live.status} elapsed=${live.elapsed}ms`)
        expect(live.status, `output: ${live.output}`).toBe(5)
        expect(live.output, `output: ${live.output}`).toContain('held by a live server')
        expect(live.output, `output: ${live.output}`).toContain('is the live owner')
        expect(live.output, `output: ${live.output}`).toContain('nothing to delete')
        expect(live.output, `output: ${live.output}`).not.toMatch(SELF_HEAL_PROMISE)
        expect(readFileSync(liveLock, 'utf8')).toBe(liveRaw)

        // Recycled: the same live pid, but the record's acquiredAt predates
        // the pid's own start. The runtime sees a live pid and never
        // reclaims, so this must not proceed and must not say "retry".
        const recCwd = scratchCwd()
        const recLock = realLockPathOf(recCwd)
        const recRaw = writeLockFile(
          recLock,
          passingRecord({ pid: sleeper.pid, acquiredAt: Date.now() - 600000 }),
          60000
        )
        const rec = await runGuard(recCwd, makeCliPath(recCwd))
        note(`D-9 recycled pid: exit=${rec.status} elapsed=${rec.elapsed}ms`)
        expect(rec.status, `output: ${rec.output}`).toBe(6)
        expect(rec.output, `output: ${rec.output}`).toContain('a recycled pid')
        expectRecoverySteps(rec.output, recLock)
        expect(readFileSync(recLock, 'utf8')).toBe(recRaw)
      } finally {
        sleeper.kill()
      }
    },
    30000
  )

  it.skipIf(!canRun)(
    `D-9 predicate: a record changed between the two reads refuses with exit 5 and survives (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const lockPath = realLockPathOf(cwd)
      // A fresh mtime, so a guard still waiting out a 30 s window would be
      // asleep (never reaching the re-read) when the rewrite lands.
      writeLockFile(lockPath, passingRecord())
      const g = launchGuard(cwd, makeCliPath(cwd), {
        RUFLO_GUARD_TEST_PAUSE_BETWEEN_READS_MS: '4000',
      })
      // Synchronised on the guard's own announcement: it has done the first
      // read and the liveness probe, and has not yet re-read.
      const sawAt = await waitForOutput(g, `pausing 4000ms before re-reading ${lockPath}`)
      // The next owner's record always differs (here: nonce and acquiredAt).
      const successor = JSON.stringify(
        passingRecord({ acquiredAt: Date.now(), nonce: '6f1b1a0e-0000-4000-8000-0000000000aa' })
      )
      writeFileSync(lockPath, successor)
      const r = await g.done
      note(`D-9 changed record: pause seen at +${sawAt}ms; exit=${r.status} elapsed=${r.elapsed}ms`)
      expect(r.status, `output: ${r.output}`).toBe(5)
      expect(r.output, `output: ${r.output}`).toContain('changed between two reads')
      expect(r.output, `output: ${r.output}`).toContain('changed hands while this guard read it')
      expect(readFileSync(lockPath, 'utf8')).toBe(successor)
    },
    30000
  )

  it.skipIf(!canRun)(
    `D-9 predicate: an owner that exits between the liveness probe and its start-time read is 'changed' (exit 5, retry), not exit 6 (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const lockPath = realLockPathOf(cwd)
      // A DIRECT child, not spawnSleeper()'s orphan: node reaps it on exit,
      // so /proc/<pid> really disappears (an unreaped zombie keeps it).
      const owner = spawn('sleep', ['120'], { stdio: 'ignore' })
      const ownerPid = owner.pid as number
      const exited = new Promise((resolve) => owner.on('exit', resolve))
      const raw = writeLockFile(lockPath, passingRecord({ pid: ownerPid, acquiredAt: Date.now() }))
      const g = launchGuard(cwd, makeCliPath(cwd), {
        RUFLO_GUARD_TEST_PAUSE_BEFORE_START_TIME_MS: '4000',
      })
      // The guard has probed the pid alive and not yet read its start time.
      const sawAt = await waitForOutput(
        g,
        `pausing 4000ms before reading pid ${ownerPid}'s start time`
      )
      owner.kill('SIGKILL')
      await exited
      // Known positive for the gap: the owner is really gone before the
      // guard resumes, so the read it is about to make hits ENOENT.
      expect(existsSync(`/proc/${ownerPid}`), 'owner still visible in /proc').toBe(false)
      const r = await g.done
      note(`D-9 owner exits mid-probe: pause seen at +${sawAt}ms; exit=${r.status}`)
      expect(r.status, `output: ${r.output}`).toBe(5)
      expect(r.output, `output: ${r.output}`).toContain(
        `pid ${ownerPid} was alive at the liveness probe but exited before its start time was read`
      )
      expect(r.output, `output: ${r.output}`).not.toContain('rm -f')
      expect(readFileSync(lockPath, 'utf8')).toBe(raw)
    },
    30000
  )

  it.skipIf(!canRun)(
    `D-9 reclaim guard: an orphaned state.lock.reclaim refuses with exit 6 (dead, unidentified or unreadable owner); a live reclaimer exits 5; none is removed (${skipReason})`,
    async () => {
      const run = async (reclaim: Fields | string, ageMs: number, withLock: boolean) => {
        const cwd = scratchCwd()
        const lockPath = realLockPathOf(cwd)
        const reclaimPath = `${lockPath}.reclaim`
        // The runtime's guard record: {pid, nonce, host, platform, pidns, boot}.
        const raw = writeLockFile(reclaimPath, reclaim, ageMs)
        const lockRaw = withLock ? writeLockFile(lockPath, passingRecord()) : null
        const r = await runGuard(cwd, makeCliPath(cwd))
        expect(readFileSync(reclaimPath, 'utf8'), `output: ${r.output}`).toBe(raw)
        if (lockRaw !== null) expect(readFileSync(lockPath, 'utf8')).toBe(lockRaw)
        return { r, reclaimPath }
      }
      const guardRecord = (overrides: Fields = {}) =>
        passingRecord({ acquiredAt: undefined, ...overrides })

      // Orphaned with no state.lock at all: still refused, because the next
      // crash would leave a lock nothing can ever reclaim.
      const bare = await run(guardRecord(), 60000, false)
      note(`D-9 orphaned .reclaim (no state.lock): exit=${bare.r.status}`)
      expect(bare.r.status, `output: ${bare.r.output}`).toBe(6)
      expect(bare.r.output, `output: ${bare.r.output}`).toContain('is orphaned')
      expect(bare.r.output, `output: ${bare.r.output}`).toContain(`pid ${DEAD_PID} is not running`)
      expectRecoverySteps(bare.r.output, bare.reclaimPath)

      // Orphaned beside a state.lock that WOULD pass on its own: the
      // runtime cannot reclaim it while the guard file exists, so no proceed.
      const beside = await run(guardRecord(), 60000, true)
      expect(beside.r.status, `output: ${beside.r.output}`).toBe(6)
      expect(beside.r.output, `output: ${beside.r.output}`).toContain('is orphaned')
      expect(beside.r.output, `output: ${beside.r.output}`).not.toContain('proceeding')

      // An owner the runtime cannot identify, and one it cannot read.
      const foreign = await run(guardRecord({ pidns: 'pid:[1]' }), 60000, false)
      expect(foreign.r.status, `output: ${foreign.r.output}`).toBe(6)
      expect(foreign.r.output, `output: ${foreign.r.output}`).toContain('pidns "pid:[1]"')
      const garbage = await run('{"pid":', 60000, false)
      expect(garbage.r.status, `output: ${garbage.r.output}`).toBe(6)
      expect(garbage.r.output, `output: ${garbage.r.output}`).toContain('not valid JSON')

      // A live reclaimer from this container (fresh mtime, after the pid's
      // start): a server is mid-reclaim, so retry, exit 5.
      const sleeper = spawnSleeper()
      try {
        await delay(50)
        const live = await run(guardRecord({ pid: sleeper.pid }), 0, false)
        note(`D-9 live .reclaim: exit=${live.r.status}`)
        expect(live.r.status, `output: ${live.r.output}`).toBe(5)
        expect(live.r.output, `output: ${live.r.output}`).toContain('reclaiming a dead lock')
        expect(live.r.output, `output: ${live.r.output}`).not.toMatch(SELF_HEAL_PROMISE)
      } finally {
        sleeper.kill()
      }
    },
    60000
  )

  it.skipIf(!canRun)(
    `D-9: a malformed RUFLO_GUARD_TEST_UNREADABLE_IDENTITY exits 7 before the mutex; 'pidns' is accepted (${skipReason})`,
    async () => {
      for (const bad of ['', 'host', 'PIDNS', 'pidns ', '9'.repeat(50)]) {
        const cwd = scratchCwd()
        const r = await runGuard(cwd, makeCliPath(cwd), {
          RUFLO_GUARD_TEST_UNREADABLE_IDENTITY: bad,
        })
        expect(r.status, `value ${JSON.stringify(bad)}; output: ${r.output}`).toBe(7)
        expect(r.output, `output: ${r.output}`).toContain("is not 'pidns' or 'boot'")
        expect(r.output, `output: ${r.output}`).not.toContain('9'.repeat(41))
        expect(existsSync(mutexPathOf(cwd)), `value ${JSON.stringify(bad)} reached the mutex`).toBe(
          false
        )
      }
      // Presence control: an accepted value gets past the check and does
      // create the mutex db -- the partner for the absence assertion above.
      const cwd = scratchCwd()
      const ok = await runGuard(cwd, makeCliPath(cwd), {
        RUFLO_GUARD_TEST_UNREADABLE_IDENTITY: 'pidns',
      })
      expect(ok.status, `output: ${ok.output}`).toBe(0)
      expect(ok.output, `output: ${ok.output}`).toContain('TEST SEAM ACTIVE')
      expect(existsSync(mutexPathOf(cwd)), `output: ${ok.output}`).toBe(true)
    },
    30000
  )

  // ---- OD-5: every RUFLO_GUARD_TEST_* seam is gated on VITEST -----------

  it.skipIf(!canRun).each([
    {
      seam: 'RUFLO_GUARD_TEST_HOLD_MS',
      // Honoured, this holds 15 s; ignored, the run takes well under 10 s
      // even with a multi-second container stall.
      value: '15000',
      check: (r: GuardRun) =>
        expect(r.elapsed, `held anyway; output: ${r.output}`).toBeLessThan(10000),
    },
    {
      seam: 'RUFLO_GUARD_TEST_PAUSE_AFTER_REALLOCK_CLASSIFY_MS',
      value: '15000',
      check: (r: GuardRun) =>
        expect(r.elapsed, `paused anyway; output: ${r.output}`).toBeLessThan(10000),
    },
    {
      seam: 'RUFLO_GUARD_TEST_STDERR_PAD_BYTES',
      value: '3000',
      check: (r: GuardRun) => expect(r.output).not.toContain('test-seam padding line follows'),
    },
    {
      // The dangerous one: 100 would fake the fail-closed getconf PASS.
      // 7 would refuse with exit 1 if honoured.
      seam: 'RUFLO_GUARD_TEST_CLK_TCK',
      value: '7',
      check: (r: GuardRun) => expect(r.output).not.toContain('measured 7'),
    },
    {
      // SMI-7320 D-9. Honoured, this pauses 15 s before the re-read.
      seam: 'RUFLO_GUARD_TEST_PAUSE_BETWEEN_READS_MS',
      value: '15000',
      check: (r: GuardRun) =>
        expect(r.elapsed, `paused anyway; output: ${r.output}`).toBeLessThan(10000),
    },
    {
      // SMI-7320 D-9. Honoured, the passing lock below would refuse (exit 6:
      // own pid namespace unreadable); ignored, it passes and the run exits 0.
      seam: 'RUFLO_GUARD_TEST_UNREADABLE_IDENTITY',
      value: 'pidns',
      check: (r: GuardRun) => expect(r.output).not.toContain('TEST SEAM ACTIVE'),
    },
  ])(
    `OD-5: $seam set outside vitest is ignored, with one line (${skipReason})`,
    async ({ seam, value, check }) => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      // The PAUSE seams and the identity seam only act once a state.lock is
      // classified, so give every row a lock that passes the predicate.
      writeLockFile(realLockPathOf(cwd), passingRecord())
      const r = await runGuard(cwd, cliPath, { [seam]: value, VITEST: undefined })
      note(`OD-5 ${seam}: exit=${r.status} elapsed=${r.elapsed}ms`)
      const ignoredLine = `${seam} is set outside vitest; ignored`
      expect(r.output, `output: ${r.output}`).toContain(ignoredLine)
      expect(r.output.split(ignoredLine).length - 1, `output: ${r.output}`).toBe(1)
      check(r)
      expect(r.status, `output: ${r.output}`).toBe(0)
    },
    30000
  )

  it.skipIf(!canRun)(
    `OD-5: RUFLO_GUARD_TEST_PAUSE_BEFORE_START_TIME_MS set outside vitest is ignored, with one line (${skipReason})`,
    async () => {
      // This seam is read only on the live-owner path, so the row in the
      // table above (a dead-pid lock) would never reach it: use a live one.
      const cwd = scratchCwd()
      const sleeper = spawnSleeper()
      try {
        writeLockFile(
          realLockPathOf(cwd),
          passingRecord({ pid: sleeper.pid, acquiredAt: Date.now() })
        )
        const seam = 'RUFLO_GUARD_TEST_PAUSE_BEFORE_START_TIME_MS'
        const r = await runGuard(cwd, makeCliPath(cwd), { [seam]: '15000', VITEST: undefined })
        note(`OD-5 ${seam}: exit=${r.status} elapsed=${r.elapsed}ms`)
        const ignoredLine = `${seam} is set outside vitest; ignored`
        expect(r.output.split(ignoredLine).length - 1, `output: ${r.output}`).toBe(1)
        expect(r.elapsed, `paused anyway; output: ${r.output}`).toBeLessThan(10000)
        expect(r.status, `output: ${r.output}`).toBe(5)
      } finally {
        sleeper.kill()
      }
    },
    30000
  )

  it.skipIf(!canRun)(
    `OD-5: RUFLO_GUARD_TEST_PROBE_SUFFIX set outside vitest is ignored -- a pre-created sentinel survives (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      // If the suffix were honoured, the guard's EEXIST retry would unlink
      // these (the L-6 behaviour). A "no file" check without sentinels
      // would pass either way.
      const suffix = `od5-${process.pid}-${Date.now()}`
      const sentinels = [policyDirOf(cwd), join(cwd, '.swarm'), cwd].map((dir) =>
        join(dir, `.ruflo-guard-probe-${suffix}`)
      )
      for (const f of sentinels) writeFileSync(f, 'sentinel')
      const r = await runGuard(cwd, cliPath, {
        RUFLO_GUARD_TEST_PROBE_SUFFIX: suffix,
        VITEST: undefined,
      })
      note(`OD-5 PROBE_SUFFIX: exit=${r.status}`)
      const ignoredLine = 'RUFLO_GUARD_TEST_PROBE_SUFFIX is set outside vitest; ignored'
      expect(r.output, `output: ${r.output}`).toContain(ignoredLine)
      // probeWritable() reads the seam once per directory; it is announced once.
      expect(r.output.split(ignoredLine).length - 1, `output: ${r.output}`).toBe(1)
      for (const f of sentinels)
        expect(readFileSync(f, 'utf8'), `${f}; output: ${r.output}`).toBe('sentinel')
      expect(r.status, `output: ${r.output}`).toBe(0)
    },
    20000
  )

  // (SMI-7320 D-9 retired arms 6, 6c, G, V, 7, 7c and 9: each was premised on
  //  3.56.1's 30 s mtime window, which 3.84.0 removed. Their properties are
  //  now carried by the D-9 predicate arms above -- the passing controls'
  //  no-wait ceiling replaces the window arithmetic, the live-pid arm
  //  replaces 7a, the unresolved rows replace 7b's warn-and-proceed with a
  //  refusal, and the identity rows replace 7c's two-vs-six-field
  //  equivalence, which no longer holds: a 3.42.4 record now refuses.)

  // ---- 8: an unusable mutex database is a distinct, self-describing refusal

  it.skipIf(!canRun)(
    `arm 8: an unusable mutex database refuses with exit 4, naming the file (${skipReason})`,
    async () => {
      const dirCwd = scratchCwd()
      const dirCli = makeCliPath(dirCwd)
      const dirMutex = mutexPathOf(dirCwd)
      mkdirSync(dirMutex)
      const asDir = await runGuard(dirCwd, dirCli)
      note(`arm 8a (directory at the mutex path): exit=${asDir.status} elapsed=${asDir.elapsed}ms`)
      expect(asDir.status, `output: ${asDir.output}`).toBe(4)
      expect(asDir.output).toContain(dirMutex)

      const fileCwd = scratchCwd()
      const fileCli = makeCliPath(fileCwd)
      const fileMutex = mutexPathOf(fileCwd)
      writeFileSync(fileMutex, 'this file is emphatically not a SQLite database\n')
      const notDb = await runGuard(fileCwd, fileCli)
      note(`arm 8b (non-database file): exit=${notDb.status} elapsed=${notDb.elapsed}ms`)
      expect(notDb.status, `output: ${notDb.output}`).toBe(4)
      expect(notDb.output).toContain(fileMutex)
    },
    30000
  )

  // ---- 10: recovery hints name a command this image actually has --------

  it.skipIf(!canRun)(
    `arm 10: exit-3, exit-5 and exit-6 recovery hints scan /proc, not ps -eo, which this image lacks (${skipReason})`,
    async () => {
      const cwd3 = scratchCwd()
      const cli3 = makeCliPath(cwd3)
      const a = launchGuard(cwd3, cli3, { RUFLO_GUARD_TEST_HOLD_MS: '5000' })
      await delay(200)
      const exit3 = await runGuard(cwd3, cli3)
      note(`arm 10 (exit 3 hint): exit=${exit3.status}`)
      expect(exit3.status, `output: ${exit3.output}`).toBe(3)
      expect(exit3.output, `output: ${exit3.output}`).toContain('/proc/[0-9]*')
      expect(exit3.output, `output: ${exit3.output}`).not.toContain('ps -eo')
      await a.done

      const cwd5 = scratchCwd()
      const cli5 = makeCliPath(cwd5)
      const lock5 = realLockPathOf(cwd5)
      const sleeper = spawnSleeper()
      try {
        // A live owner the 3.84.0 runtime would identify as its own.
        writeLockFile(lock5, passingRecord({ pid: sleeper.pid, acquiredAt: Date.now() }))
        const exit5 = await runGuard(cwd5, cli5)
        note(`arm 10 (exit 5 hint): exit=${exit5.status}`)
        expect(exit5.status, `output: ${exit5.output}`).toBe(5)
        expect(exit5.output, `output: ${exit5.output}`).toContain('/proc/[0-9]*')
        expect(exit5.output, `output: ${exit5.output}`).not.toContain('ps -eo')
      } finally {
        sleeper.kill()
      }

      // SMI-7320 D-9: exit 6's recovery steps use the same /proc scan.
      const cwd6 = scratchCwd()
      writeLockFile(realLockPathOf(cwd6), 'not json at all')
      const exit6 = await runGuard(cwd6, makeCliPath(cwd6))
      note(`arm 10 (exit 6 hint): exit=${exit6.status}`)
      expect(exit6.status, `output: ${exit6.output}`).toBe(6)
      expect(exit6.output, `output: ${exit6.output}`).toContain('/proc/[0-9]*')
      expect(exit6.output, `output: ${exit6.output}`).not.toContain('ps -eo')
    },
    30000
  )

  // ---- 11: the mutex db is a rollback journal, not WAL (direct check) ---
  // Cheap and direct rather than relying on the -wal/-shm sidecar-file
  // absence arms 3/4 already assert incidentally: a WAL mutation is
  // measured to already fail those arms (WAL leaves -wal/-shm files behind,
  // which arm 3's/4's directory-listing assertion catches), so this is
  // belt-and-braces for the header's own explicit "ROLLBACK JOURNAL, NOT
  // WAL" claim, asserted against the property itself rather than a
  // byproduct of it.

  it.skipIf(!canRun)(
    `arm 11: the launcher mutex db is opened in journal_mode=delete, per the header's own claim (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      const r = await runGuard(cwd, cliPath)
      expect(r.status, `output: ${r.output}`).toBe(0)
      const Database = require_(sqliteModule as string)
      const db = new Database(mutexPathOf(cwd))
      try {
        const mode = db.pragma('journal_mode', { simple: true })
        note(`arm 11: journal_mode=${mode}`)
        expect(mode).toBe('delete')
      } finally {
        db.close()
      }
    },
    30000
  )

  // ---- 12: a large diagnostic line survives the pipe intact -------------

  it.skipIf(!canRun)(
    `arm 12: a line past the pipe buffer size arrives intact (writeSync loop, not process.stderr.write) (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      const PAD_BYTES = 300000
      const padding = 'x'.repeat(PAD_BYTES)
      for (let i = 0; i < 5; i++) {
        const r = await runGuard(cwd, cliPath, {
          RUFLO_GUARD_TEST_STDERR_PAD_BYTES: String(PAD_BYTES),
        })
        note(`arm 12 run ${i + 1}: exit=${r.status} captured length=${r.output.length}`)
        expect(r.status, `run ${i + 1} output length ${r.output.length}`).toBe(0)
        // The whole padding line, byte for byte -- a truncation at the pipe
        // buffer boundary (measured against a process.stderr.write mutant:
        // 5/5 runs cut off mid-line at 65636 captured bytes) would fail
        // this exact assertion, not merely shrink a length check.
        expect(
          r.output,
          `run ${i + 1}: line truncated, captured length ${r.output.length}`
        ).toContain(padding)
      }
    },
    30000
  )

  // ---- legacy sweep: the A1.4 sibling file is inert, not load-bearing --

  it.skipIf(!canRun)(
    `legacy: a dead-pid pre-A1.8 sibling file is swept; anything else is left in place (${skipReason})`,
    async () => {
      const deadCwd = scratchCwd()
      const deadCli = makeCliPath(deadCwd)
      const deadSibling = join(policyDirOf(deadCwd), 'state.lock.launcher')
      writeFileSync(
        deadSibling,
        JSON.stringify({ formatVersion: 1, pid: DEAD_PID, startTime: '1', nonce: 'x' })
      )
      const swept = await runGuard(deadCwd, deadCli)
      note(`legacy (dead pid): exit=${swept.status} elapsed=${swept.elapsed}ms`)
      expect(swept.status, `output: ${swept.output}`).toBe(0)
      expect(existsSync(deadSibling), `output: ${swept.output}`).toBe(false)

      const keepCwd = scratchCwd()
      const keepCli = makeCliPath(keepCwd)
      const keepSibling = join(policyDirOf(keepCwd), 'state.lock.launcher')
      writeFileSync(keepSibling, 'not json at all')
      const kept = await runGuard(keepCwd, keepCli)
      note(`legacy (unparseable): exit=${kept.status} elapsed=${kept.elapsed}ms`)
      expect(kept.status, `output: ${kept.output}`).toBe(0)
      expect(readFileSync(keepSibling, 'utf8')).toBe('not json at all')
    },
    30000
  )

  // ---- L-5: USER_HZ verification (post-merge governance retro, PR #2931) --
  it.skipIf(!canRun)(
    `L-5: a measured CLK_TCK that disagrees with the assumed USER_HZ=100 refuses, fail closed (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      const r = await runGuard(cwd, cliPath, { RUFLO_GUARD_TEST_CLK_TCK: '250' })
      note(`L-5 (CLK_TCK=250): exit=${r.status} elapsed=${r.elapsed}ms`)
      expect(r.status, `output: ${r.output}`).toBe(1)
      expect(r.output).toContain('250')
      expect(r.output).toContain('USER_HZ=100')
    },
    15000
  )

  it.skipIf(!canRun)(
    `L-5: a measured CLK_TCK equal to the assumed USER_HZ=100 authorizes normally (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      const r = await runGuard(cwd, cliPath, { RUFLO_GUARD_TEST_CLK_TCK: '100' })
      note(`L-5 (CLK_TCK=100): exit=${r.status} elapsed=${r.elapsed}ms`)
      expect(r.status, `output: ${r.output}`).toBe(0)
    },
    15000
  )

  // ---- L-6: a leaked same-pid probe file is retried, not misreported -----
  it.skipIf(!canRun)(
    `L-6: a leaked probe file at the guard's own pid is unlinked and retried, not misreported as unwritable (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      // L-F (SMI-6744 A1.8 retro): the previous version of this arm read
      // the spawned child's real pid and raced it to write the leaked
      // files before main()'s writability-probe loop ran -- node startup
      // (~30ms) vs three synchronous writes gave a large margin, but a
      // lost race would fail LOUD (existsSync would stay true), not
      // silently pass, so it was a flake risk rather than a decorative
      // test. RUFLO_GUARD_TEST_PROBE_SUFFIX removes the race entirely: the
      // leaked files exist at the guard's exact probe path BEFORE it is
      // even spawned.
      const suffix = `l6-${process.pid}-${Date.now()}`
      const leaked = [policyDirOf(cwd), join(cwd, '.swarm'), cwd].map((dir) =>
        join(dir, `.ruflo-guard-probe-${suffix}`)
      )
      for (const f of leaked) writeFileSync(f, 'stale leaked probe from a prior crashed run')
      const result = await runGuard(cwd, cliPath, { RUFLO_GUARD_TEST_PROBE_SUFFIX: suffix })
      note(`L-6: exit=${result.status} elapsed=${result.elapsed}ms`)
      expect(result.status, `output: ${result.output}`).toBe(0)
      for (const f of leaked) {
        expect(existsSync(f), `output: ${result.output}`).toBe(false)
      }
    },
    15000
  )

  // ---- M-14: writability-probe failure arms (setpriv-gated) -----------
  // The dev/ruflo containers run as root, which bypasses every permission
  // check these arms depend on -- so they must drop to an unprivileged uid
  // via setpriv to actually observe a directory refusing a write. Measured
  // live: mkdirSync's default mode here is 0755 owned by root -- "others"
  // (uid 1000, outside the owning group) get only r-x on EVERY probed
  // directory by default, so cwd/.claude-flow/the non-target probe dir must
  // be explicitly opened to 0777 wherever the test does NOT want that
  // directory to be the one that fails -- otherwise the FIRST directory in
  // main()'s probe order ([policyDir, swarmDir, cwd]) fails regardless of
  // which one the test means to target. Only the ONE directory each arm is
  // actually testing is set to 0555 (read+execute, no write).

  function runAsUid1000(cwd: string, cliPath: string) {
    const r = spawnSync(
      'setpriv',
      ['--reuid=1000', '--regid=1000', '--clear-groups', 'node', GUARD_PATH],
      {
        cwd,
        env: {
          ...process.env,
          RUFLO_GUARD_CLI_PATH: cliPath,
          ...(sqliteModule ? { RUFLO_GUARD_SQLITE_MODULE: sqliteModule } : {}),
        },
        encoding: 'utf8',
      }
    )
    if (r.error) throw r.error
    return r
  }

  it.skipIf(!hasSetpriv)(
    `M-14: writable cwd, read-only .claude-flow/policy -- exit 1 naming that path (${setprivSkipReason})`,
    () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      const policyDir = policyDirOf(cwd)
      chmodSync(cwd, 0o777)
      chmodSync(join(cwd, '.claude-flow'), 0o777)
      chmodSync(join(cwd, '.swarm'), 0o777)
      chmodSync(policyDir, 0o555)
      try {
        const r = runAsUid1000(cwd, cliPath)
        expect(r.status, `stderr: ${r.stderr}`).toBe(1)
        expect(r.stderr).toContain(policyDir)
      } finally {
        chmodSync(policyDir, 0o755)
      }
    }
  )

  it.skipIf(!hasSetpriv)(
    `M-14: writable cwd, read-only .swarm -- exit 1 naming that path (${setprivSkipReason})`,
    () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      const swarmDir = join(cwd, '.swarm')
      chmodSync(cwd, 0o777)
      chmodSync(join(cwd, '.claude-flow'), 0o777)
      chmodSync(policyDirOf(cwd), 0o777)
      chmodSync(swarmDir, 0o555)
      try {
        const r = runAsUid1000(cwd, cliPath)
        expect(r.status, `stderr: ${r.stderr}`).toBe(1)
        expect(r.stderr).toContain(swarmDir)
      } finally {
        chmodSync(swarmDir, 0o755)
      }
    }
  )

  // ---- S: static -- nothing that configures the served container sets a
  //      test seam or VITEST (SMI-7025). Platform-independent: runs on the
  //      macOS host too, where every arm above skips.
  it('arm S: no launcher exec line, compose file, Dockerfile or MCP config sets a RUFLO_GUARD_TEST_* seam or VITEST', () => {
    const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
    const seamRef = /RUFLO_GUARD_TEST_/
    const vitestAssign = /\bVITEST\s*[:=]/
    const offends = (text: string) => seamRef.test(text) || vitestAssign.test(text)

    // Controls first: the matchers must see a known positive and pass a
    // known negative, or a clean result below means nothing.
    expect(offends('docker exec -i -e RUFLO_GUARD_TEST_UNREADABLE_IDENTITY=pidns cid node -')).toBe(
      true
    )
    expect(offends('      - VITEST=true')).toBe(true)
    expect(offends('docker exec -i -e RUFLO_GUARD_CLI_PATH="$CLI_PATH" "$cid" node -')).toBe(false)

    // The launcher: only the commands that actually run `docker exec`.
    // Backslash continuations are joined first, so a `-e VAR=...` on a
    // continuation line is still part of its exec command.
    const execCommands = (script: string) =>
      script
        .replace(/\\\n/g, ' ')
        .split('\n')
        .filter((l) => /\bdocker exec\b/.test(l) && !/^\s*#/.test(l))
    const split = execCommands('docker exec -i \\\n  -e VITEST=true "$cid" node -\n')
    expect(split, 'control: a two-line exec must be seen as one command').toHaveLength(1)
    expect(offends(split[0]), 'control: a seam on a continuation line must be caught').toBe(true)
    const launcher = readFileSync(join(repoRoot, 'scripts', 'mcp-ruflo-launcher.sh'), 'utf8')
    const execLines = execCommands(launcher)
    expect(
      execLines.length,
      'denominator: no docker exec lines found in the launcher'
    ).toBeGreaterThan(0)
    for (const line of execLines) expect(offends(line), line).toBe(false)

    // Whole files. Every docker-compose*.yml present is scanned (the
    // gitignored per-worktree override too, when it exists), but only
    // docker-compose.yml is required, since CI has no override.
    const composeFiles = readdirSync(repoRoot).filter((n) => /^docker-compose.*\.ya?ml$/.test(n))
    expect(composeFiles, 'denominator: docker-compose.yml missing').toContain('docker-compose.yml')
    const scanned = [
      ...composeFiles,
      'Dockerfile',
      join('scripts', 'ruflo-service-up.sh'),
      '.mcp.json',
    ]
    for (const rel of scanned) {
      const text = readFileSync(join(repoRoot, rel), 'utf8')
      expect(text.length, `denominator: ${rel} is empty`).toBeGreaterThan(0)
      expect(offends(text), `${rel} sets a test seam or VITEST`).toBe(false)
    }
    note(`arm S: ${execLines.length} launcher exec line(s), ${scanned.length} file(s) scanned`)
  })

  if (!canRun) {
    it(`prints its skip reason (${skipReason})`, () => {
      // A non-skipped canary so a `vitest run` of this file where the suite
      // cannot run always reports at least one PASS naming why the rest
      // skipped, rather than a suite of silent skips with no visible reason.
      expect(skipReason).not.toBe('')
    })
  }

  // ---- SMI-7320 D-10 (exit 8): the vector store must be redb; absence needs the marker

  /** Exit-8 output names the store and points to the owner-approved re-creation. */
  function expectStoreRecovery(output: string, cwd: string): void {
    expect(output, `output: ${output}`).toContain(storePathOf(cwd))
    expect(output, `output: ${output}`).toContain('owner approval required')
    expect(output, `output: ${output}`).toContain('never repair this file in place')
    expect(output, `output: ${output}`).toContain('.swarm/backups/')
  }

  it.skipIf(!canRun)(
    `store: a redb store proceeds and is left byte-identical (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const before = readFileSync(storePathOf(cwd))
      const r = await runGuard(cwd, makeCliPath(cwd))
      expect(r.status, `output: ${r.output}`).toBe(0)
      expect(readFileSync(storePathOf(cwd)).equals(before)).toBe(true)
      expect(existsSync(markerPathOf(cwd))).toBe(false)
    }
  )

  for (const [name, bytes, shown] of [
    [
      'an RVF file (the D-10 rerun)',
      Buffer.concat([Buffer.from('SFVR'), Buffer.alloc(12)]),
      '(RVF)',
    ],
    ['a SQLite file', Buffer.from('SQLite format 3\0'), '53514c69'],
    ['an empty file', Buffer.alloc(0), '(empty)'],
    // Near misses: every byte of the 4-byte magic is checked, not a prefix of it.
    ['"rubb"', Buffer.from('rubb\x1a\x0a'), '72756262'],
    ['"redx"', Buffer.from('redx\x1a\x0a'), '72656478'],
    ['"r" (1 byte)', Buffer.from('r'), 'first bytes 72 '],
    ['"re" (2 bytes)', Buffer.from('re'), 'first bytes 7265 '],
    ['"red" (3 bytes)', Buffer.from('red'), 'first bytes 726564 '],
  ] as const) {
    it.skipIf(!canRun)(
      `store: ${name} refuses with exit 8 and is left untouched (${skipReason})`,
      async () => {
        const cwd = scratchCwd()
        writeFileSync(storePathOf(cwd), bytes)
        const r = await runGuard(cwd, makeCliPath(cwd))
        expect(r.status, `output: ${r.output}`).toBe(8)
        expect(r.output).toContain('is not redb')
        expect(r.output).toContain(shown)
        expectStoreRecovery(r.output, cwd)
        expect(readFileSync(storePathOf(cwd)).equals(Buffer.from(bytes))).toBe(true)
      }
    )
  }

  it.skipIf(!canRun)(
    `store: an RVF file refuses even with a marker present (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      writeFileSync(storePathOf(cwd), Buffer.from('SFVR'))
      writeFileSync(markerPathOf(cwd), '')
      const r = await runGuard(cwd, makeCliPath(cwd))
      expect(r.status, `output: ${r.output}`).toBe(8)
      // The marker authorises creating an absent store, never accepting a wrong one.
      expect(existsSync(markerPathOf(cwd))).toBe(true)
    }
  )

  it.skipIf(!canRun)(
    `store: an absent store without a marker refuses with exit 8 (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      rmSync(storePathOf(cwd))
      const r = await runGuard(cwd, makeCliPath(cwd))
      expect(r.status, `output: ${r.output}`).toBe(8)
      expect(r.output).toContain('is absent and no creation marker')
      expectStoreRecovery(r.output, cwd)
      expect(existsSync(storePathOf(cwd))).toBe(false)
    }
  )

  it.skipIf(!canRun)(
    `store: an unreadable store (a directory at its path) refuses with exit 8, not as absent (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      rmSync(storePathOf(cwd))
      mkdirSync(storePathOf(cwd))
      writeFileSync(markerPathOf(cwd), '')
      const r = await runGuard(cwd, makeCliPath(cwd))
      expect(r.status, `output: ${r.output}`).toBe(8)
      expect(r.output).toContain('is unreadable')
      // A marker present doesn't turn "unreadable" into "absent".
      expect(r.output).not.toContain('creation marker present')
      expect(existsSync(markerPathOf(cwd))).toBe(true)
    }
  )

  // A symlink at the store path is refused as unreadable, whatever it points at: a redb
  // referent, an RVF one, or nothing (dangling, with a marker present -- never "absent").
  for (const [name, referent] of [
    ['a symlink to a redb file', REDB_HEAD],
    ['a symlink to an RVF file', Buffer.from('SFVR0000', 'latin1')],
    ['a dangling symlink, marker present', null],
  ] as const) {
    it.skipIf(!canRun)(
      `store: ${name} refuses with exit 8 as unreadable; link and referent untouched (${skipReason})`,
      async () => {
        const cwd = scratchCwd()
        const ref = join(cwd, 'elsewhere.ruvector')
        if (referent) writeFileSync(ref, referent)
        rmSync(storePathOf(cwd))
        symlinkSync(ref, storePathOf(cwd))
        writeFileSync(markerPathOf(cwd), '')
        const r = await runGuard(cwd, makeCliPath(cwd))
        expect(r.status, `output: ${r.output}`).toBe(8)
        expect(r.output).toContain('is unreadable')
        expect(r.output).not.toContain('creation marker present')
        expect(readlinkSync(storePathOf(cwd))).toBe(ref)
        if (referent) expect(readFileSync(ref).equals(referent)).toBe(true)
        else expect(existsSync(ref)).toBe(false)
      }
    )
  }

  it.skipIf(!canRun)(
    `store: a FIFO at the store path refuses with exit 8 as unreadable, without blocking (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      rmSync(storePathOf(cwd))
      const mk = spawnSync('mkfifo', [storePathOf(cwd)])
      expect(mk.status, `mkfifo: ${mk.stderr}`).toBe(0)
      const r = await runGuard(cwd, makeCliPath(cwd))
      expect(r.status, `output: ${r.output}`).toBe(8)
      expect(r.output).toContain('is unreadable')
      expect(r.output).toContain('not a regular file')
    }
  )

  it.skipIf(!canRun)(
    `store: an absent store with a marker proceeds; the guard never consumes the marker or creates the store (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      const cliPath = makeCliPath(cwd)
      rmSync(storePathOf(cwd))
      writeFileSync(markerPathOf(cwd), '')
      for (const n of [1, 2]) {
        const r = await runGuard(cwd, cliPath)
        expect(r.status, `start ${n} output: ${r.output}`).toBe(0)
        expect(r.output).toContain('creation marker present')
        expect(existsSync(markerPathOf(cwd)), `start ${n}`).toBe(true)
        expect(existsSync(storePathOf(cwd)), `start ${n}`).toBe(false)
      }
      // Once the operator removes the marker, absence refuses again.
      rmSync(markerPathOf(cwd))
      const after = await runGuard(cwd, cliPath)
      expect(after.status, `output: ${after.output}`).toBe(8)
      expect(after.output).toContain('no creation marker')
    }
  )

  it.skipIf(!canRun)(
    `store: a later refusal (a live state.lock, exit 5) leaves the marker in place (${skipReason})`,
    async () => {
      const sleeper = spawnSleeper()
      try {
        const cwd = scratchCwd()
        rmSync(storePathOf(cwd))
        writeFileSync(markerPathOf(cwd), '')
        writeLockFile(
          realLockPathOf(cwd),
          passingRecord({ pid: sleeper.pid, acquiredAt: Date.now() }),
          60000
        )
        const r = await runGuard(cwd, makeCliPath(cwd))
        expect(r.status, `output: ${r.output}`).toBe(5)
        // It got past the store check (the marker permitted absence) and refused later.
        expect(r.output).toContain('creation marker present')
        expect(existsSync(markerPathOf(cwd))).toBe(true)
      } finally {
        sleeper.kill()
      }
    }
  )

  it.skipIf(!canRun)(
    `store: a marker that is not a regular file refuses with exit 8 (${skipReason})`,
    async () => {
      const cwd = scratchCwd()
      rmSync(storePathOf(cwd))
      mkdirSync(markerPathOf(cwd))
      const r = await runGuard(cwd, makeCliPath(cwd))
      expect(r.status, `output: ${r.output}`).toBe(8)
      expect(r.output).toContain('is not a regular file')
      expectStoreRecovery(r.output, cwd)
    }
  )

  // Cleanup happens per-process-exit (mktemp dirs under the OS tmpdir), but
  // best-effort explicit cleanup keeps a long-lived CI runner tidy too.
  it.skipIf(!canRun)('cleanup', () => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })
})
