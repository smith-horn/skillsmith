#!/usr/bin/env node
/**
 * ruflo-launch-guard.mjs -- SMI-6744 A1.8, ADR-170 §§ 4, 7.
 *
 * Runs INSIDE the ruflo service container, piped into `node -` over
 * `docker exec -i`'s stdin by scripts/mcp-ruflo-launcher.sh, immediately
 * before that launcher execs the real server. Single file, one runtime
 * dependency (better-sqlite3, resolved by absolute path out of the served
 * image -- see § Mutex below), because it is piped into a bare `node -`
 * with no package.json and no node_modules of its own.
 *
 * Two things this does, both host-unreachable (no /proc on macOS, and the
 * writability/uid check must run as the server's own uid):
 *
 * 1. PER-SPAWN WRITABILITY PROBES (§ 4): exclusive-create-then-delete a
 *    probe file in <cwd>/.claude-flow/policy, <cwd>/.swarm (the database
 *    dir), and the cwd root. `mkdir -p` at container start proves a dir can
 *    be CREATED, not that it stays WRITABLE (a read-only remount still
 *    passes `mkdir -p` on an already-existing dir) -- why this reprobes.
 *
 * 2. SERIALIZING THE REAL-LOCK DECISION, then reading (never writing) the
 *    runtime's own `<cwd>/.claude-flow/policy/state.lock`.
 *
 * -- Mutex (replaces the A1.4 sibling-file protocol) ---------------------
 *
 * The A1.4 design serialized launchers with a sibling FILE
 * (`state.lock.launcher`) carrying pid + /proc start time, captured by
 * atomic rename and re-validated after capture. The SMI-6744 A1.8
 * cross-family pre-merge gate (GPT-5.6-Sol, pr-reviewer 1.4.3) BLOCKED it
 * on two paths that both end in a LIVE record being deleted, which is the
 * one outcome the guard exists to prevent:
 *
 *   (a) "checkRealLock() classifies one state.lock incarnation and then
 *       unlinks the current path -- a live runtime lock created between
 *       those two operations is deleted";
 *   (b) "with three contenders, B can capture A's live sibling by rename,
 *       C can wx-create on the now-empty path, B cannot rename back, and
 *       A's unconditional finally-cleanup deletes C's live record."
 *
 * Both are the same root cause: a lock made of ORDINARY FILES has to be
 * cleaned up by a PROCESS, so every crash leaves debris, every debris
 * sweep is a delete, and every delete can hit a successor. The gate asked
 * for "recovery-lock/incarnation-safe revalidation and ownership-checked
 * cleanup ... or stop pre-deleting the runtime lock". This file does both
 * halves by removing the file-shaped lock entirely:
 *
 *   The mutex is a SQLite database at
 *   `<cwd>/.claude-flow/policy/state.lock.launcher.db`, held across the
 *   real-lock decision with `BEGIN IMMEDIATE` and released with `COMMIT`.
 *   SQLite's RESERVED lock is a kernel fcntl(2) byte-range lock: the
 *   kernel drops it when the holder's file descriptors close, crash
 *   included. So there is NO staleness to detect, NO record to classify,
 *   and NOTHING to delete -- ever. A dead holder has already released;
 *   a live one releases when it exits. Measured, SMI-6744 A1.8: a holder
 *   SIGKILLed mid-hold let the next contender acquire in 14 ms.
 *
 *   ROLLBACK JOURNAL, NOT WAL (`journal_mode = delete`, SQLite's own
 *   default, set explicitly here): a contender that gets SQLITE_BUSY must
 *   still be able to READ the owner row to name who it lost to, and WAL
 *   would additionally leave `-wal`/`-shm` siblings in the policy dir --
 *   exactly the residue this redesign exists to eliminate.
 *
 *   `busy_timeout = 3000`: overlapping session starts should SERIALIZE,
 *   not refuse. The decision itself takes single-digit milliseconds and
 *   never sleeps (SMI-7320 D-9 removed the old 30 s stale-lock wait), so
 *   3 s absorbs any realistic overlap.
 *
 *   The `owner` row (pid, /proc start time, nonce, ISO timestamp) is
 *   upserted in its own short transaction BEFORE the mutex is taken, and
 *   is PURELY INFORMATIONAL -- nothing reads it to make a decision. It
 *   exists so a refusal can name who was last seen holding the mutex.
 *   Because it is written before the lock is taken, two launchers that
 *   start within the same couple of milliseconds can leave the loser's
 *   own pid in the row; the refusal message says so rather than
 *   pretending otherwise.
 *
 *   DEVIATION FROM ADR-170 § 4, recorded as ADR-170 v5.4 items 20/21:
 *   § 4's wording describes the sibling-FILE protocol (atomic `wx`
 *   create, pid + start-time record, owner removes it before exec). None
 *   of that survives here. What survives is § 4's actual requirement --
 *   "exactly one performs the staleness decision" -- now discharged by a
 *   kernel lock instead of a file this code has to clean up.
 *
 * -- The runtime's own state.lock: read, never written ------------------
 *
 * `state.lock`'s format and rules are owned by @claude-flow/cli, not this
 * repo. At 3.84.0 (cli/src/services/policy-runtime.ts) `acquireLock`
 * writes `{pid, acquiredAt, host, platform, pidns, boot, nonce}` (3.56.1
 * wrote the same less `nonce`; 3.42.4 only `{pid, acquiredAt}`), holds it
 * across one policy transaction, and on a CONTENDED acquire removes an
 * existing lock in exactly one case: `lockOwnerIsDead()` is true, checked
 * inside `reclaimDeadLock()` while holding a `state.lock.reclaim` guard file
 * created with O_EXCL. `lockOwnerIsDead()` is true only when ALL of:
 *   - the lock is a regular file of at most 1024 bytes, read without
 *     following a symlink, and parses as JSON;
 *   - its `host`, `platform`, `pidns` and `boot` are strictly equal to the
 *     runtime's own `os.hostname()`, `process.platform`,
 *     readlink('/proc/self/ns/pid') and /proc/sys/kernel/random/boot_id;
 *   - on Linux, that pid namespace and boot id were both readable;
 *   - `pid` is an integer in 1..0x7fffffff and `process.kill(pid, 0)`
 *     fails with ESRCH (any other error counts as alive);
 *   - a re-read of the lock is byte-identical to the first read.
 * There is NO age rule any more: 3.56.1's 30 s mtime self-heal is gone
 * ("unknown/foreign owners are never stolen merely because their mtime
 * aged"). A lock that fails the predicate stays until an operator removes
 * it, and every tool call times out meanwhile. An orphaned
 * `state.lock.reclaim` makes `reclaimDeadLock()` return without doing
 * anything, so no dead lock is ever reclaimed again; it too needs an
 * operator.
 *
 * So this guard (SMI-7320 D-9) evaluates that same predicate, field for
 * field, in the same place the runtime runs it. The launcher pipes this
 * file into `docker exec` of the ruflo container itself, the same
 * container (UTS, PID namespace, kernel) the server is exec'd into next, so
 * os.hostname(), process.platform, /proc/self/ns/pid and the boot id read
 * here are the values the server will read. It never waits a window, and
 * it never writes, renames or removes state.lock or state.lock.reclaim.
 * Its verdict is a snapshot: it can't hold the runtime's lock, so a live
 * server may take state.lock after a PROCEED. The new server then meets
 * ordinary contention, which the runtime resolves itself (it waits, or times
 * out with the bare retryable message). What the guard rules out is a start
 * on a lock that, as read, the runtime could never reclaim:
 *
 *   state.lock.reclaim present ->
 *     its owner identified and alive (a live server mid-reclaim) -> exit 5;
 *     anything else (dead, foreign, unreadable, recycled pid) -> exit 6.
 *   state.lock absent              -> authorized.
 *   state.lock passes the predicate -> PROCEED; the server reclaims it on
 *                                      its first contended acquire.
 *   state.lock owner identified and alive, start time corroborated
 *                                   -> exit 5 (a server is mid-transaction).
 *   state.lock changed between the two reads -> exit 5 (it changed hands).
 *   anything else: unreadable, not a regular file, not JSON, an identity
 *   field that does not match, an invalid pid, a recycled pid, or this
 *   container's own pid namespace / boot id unreadable -> exit 6, with the
 *   exact recovery steps.
 *
 * A live pid is distinguished from a RECYCLED one by converting
 * /proc/<pid>/stat field 22 (clock ticks since boot) plus /proc/stat's
 * `btime` to an epoch-ms start time: a start time later than the record's
 * `acquiredAt` (the file's mtime when the record has none, e.g. the
 * `.reclaim` guard) plus RUNTIME_RECYCLE_SLACK_MS means the pid was reused
 * by an unrelated process. The runtime cannot tell (it sees a live pid and
 * never reclaims), so that is exit 6, not a proceed.
 *
 * Proceeding is never unsafe here: the runtime re-runs the predicate itself
 * under its own guard, so a guard that proceeds wrongly costs timeouts,
 * never a stolen live lock. What this guard adds is a refusal that names
 * the cause and the recovery instead of silent per-call timeouts.
 *
 * This file deliberately does NOT reuse packages/core/src/config/
 * owned-lock* (the `V1Claim {v,pid,token,host,acquiredAt}` shape) even
 * though the shapes rhyme: piped into a bare `node -`, it can never
 * import from @skillsmith/core.
 *
 * Threat model: UNCHANGED from A1.4 -- excludes a same-uid process able
 * to forge files in the policy dir (it could forge a state.lock, or
 * corrupt the mutex database). Then this is advisory. The mutex removes a
 * CRASH-and-DEBRIS class of bug, not a hostile-local-process class.
 *
 * Exit codes (each prints one "[ruflo] guard: ..." line to stderr naming
 * the failing check; every refusal -- 3, 4, 5, 6 -- ends that line with
 * the recovery steps):
 *   0 authorized
 *   1 writability probe failed, OR (SMI-6744 L-5, post-merge governance
 *     retro on PR #2931) getconf CLK_TCK measured something other than the
 *     assumed 100 (see USER_HZ below) -- fails CLOSED rather than trusting
 *     an unverified constant classifyLiveOwner()/pidStartTimeEpochMs() depend
 *     on for the live-vs-recycled decision, because a wrong USER_HZ
 *     inflates a live owner's computed start time past the lock's own
 *     acquiredAt and misclassifies it as a recycled pid -- exit 6, whose
 *     recovery steps end in removing the file -- instead of refusing on it
 *     as live (exit 5). The message names the value read and the dependent
 *     function.
 *   2 entrypoint realpath mismatch
 *   3 launcher mutex held by another launcher (busy timeout elapsed)
 *   4 launcher mutex database unusable (cannot open / not a database)
 *   5 the runtime's real state.lock (or its state.lock.reclaim guard) is
 *     held by a LIVE server, or state.lock changed hands while it was read
 *     -- transient; retry
 *   6 (SMI-7320 D-9; the slot was kept free for exactly this) state.lock
 *     or state.lock.reclaim is in a state the 3.84.0 runtime will never
 *     clear by itself: unresolved, or failing its dead-owner predicate, or
 *     an orphaned .reclaim -- needs the operator recovery the line names
 *   7 internal error (a bug here, or a broken image: also the catch-all
 *     for any uncaught exception from main(), and for a better-sqlite3
 *     that cannot be loaded at all -- which is an image defect, not a
 *     refusal, and must NOT be answered with exit 4's "delete the
 *     database file" advice). Also a malformed
 *     RUFLO_GUARD_TEST_UNREADABLE_IDENTITY under vitest, which production
 *     cannot reach: outside vitest that seam is ignored.
 *   8 (SMI-7320 D-10) the vector store <cwd>/.swarm/agentdb-memory.db.ruvector
 *     is present but not redb, unreadable, or absent while no creation
 *     marker <cwd>/.swarm/.allow-store-create (a regular file) exists.
 *     Measured in a twin: with the file absent and the native backend
 *     failing, 3.84.0's RVF fallback creates this path as an RVF file, so
 *     absence is never served silently. The marker only permits ABSENCE,
 *     never a wrong file. The guard only reads it: the operator writes it
 *     for one supervised start (cutover step 7.6b, or the owner-approved
 *     store re-creation, both under a moratorium) and removes it once that
 *     start left a redb file. Never repaired in place.
 *
 * Operator override (honoured everywhere, NOT a test seam, not gated):
 *   RUFLO_GUARD_SQLITE_MODULE -- absolute path to better-sqlite3;
 *     defaults to the served image's copy. The exit-7 message for an
 *     unloadable driver tells operators to set it.
 *
 * Test seams (all read from the environment, honoured only under vitest):
 *   RUFLO_GUARD_TEST_HOLD_MS -- hold the mutex this long INSIDE the
 *     transaction, to make contention observable.
 *   RUFLO_GUARD_TEST_PAUSE_AFTER_REALLOCK_CLASSIFY_MS -- pause after
 *     classifying state.lock, before acting on that classification, so a
 *     test can replace the lock underneath a live guard and prove the
 *     guard still never deletes it. The classification line is printed
 *     BEFORE this pause on purpose, so such a test synchronises on an
 *     observed fact rather than on a guessed timing margin.
 *   RUFLO_GUARD_TEST_STDERR_PAD_BYTES -- emit one additional diagnostic
 *     line this many bytes long, via the same emitLine()/writeSync path as
 *     every other line, immediately before the successful exit. Exists to
 *     let a test push a single line past a pipe's buffer size and confirm
 *     it still arrives intact -- see emitLine()'s own doc comment for the
 *     hazard this guards against.
 *   RUFLO_GUARD_TEST_CLK_TCK -- override the measured USER_HZ value
 *     (SMI-6744 L-5) without actually calling getconf. Set to a non-100
 *     value to exercise the fail-closed refusal deterministically; the
 *     real container's own getconf CLK_TCK is confirmed 100 (measured
 *     2026-09-23), so a test cannot otherwise reach that refusal without
 *     this seam.
 *   RUFLO_GUARD_TEST_PROBE_SUFFIX -- override probeWritable()'s pid-scoped
 *     probe filename suffix (SMI-6744 L-F, post-merge governance retro on
 *     PR #2931). Lets a test pre-create the "leaked probe file" fixture at
 *     the EXACT path this process will open, before spawning it, instead
 *     of racing the spawn to write the leaked file at a pid this process
 *     had not been assigned yet. No-op (falls back to process.pid) unless
 *     set.
 *   RUFLO_GUARD_TEST_PAUSE_BETWEEN_READS_MS -- pause after the dead-owner
 *     predicate's liveness probe, before its byte-identical re-read, after
 *     printing a marker line, so a test can change the record between the
 *     two reads (SMI-7320 D-9 "changed between reads" arm).
 *   RUFLO_GUARD_TEST_PAUSE_BEFORE_START_TIME_MS -- pause after a live
 *     owner's signal-0 probe, before its /proc start-time read, after
 *     printing a marker line, so a test can kill the owner in that gap
 *     (an owner exiting there is 'changed', exit 5, not exit 6).
 *   RUFLO_GUARD_TEST_UNREADABLE_IDENTITY -- `pidns` or `boot`: treat this
 *     container's own pid namespace or boot id as unreadable (undefined),
 *     as the runtime does when /proc lacks it, to exercise the predicate's
 *     Linux arm. Any other value exits 7. Announces itself on stderr.
 *     (SMI-7320 removed SMI-7025's RUFLO_GUARD_TEST_STALE_WINDOW_MS with
 *     the 30 s wait it shortened.)
 *
 *   Every RUFLO_GUARD_TEST_* seam above is honoured ONLY when VITEST=true
 *   (testSeamEnv, SMI-7025). Outside vitest a set seam is ignored with one
 *   stderr line. Today the launcher shows the guard's output only when the
 *   guard refuses, so on a successful launch that line is not yet visible
 *   in the /mcp log; SMI-7062 forwards it.
 */
import {
  closeSync,
  constants as FS,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'

const TAG = '[ruflo] guard:'
const RUFLO_CONTAINER = 'skillsmith-ruflo-1'
// The served image has no `ps` -- measured live -- so every hint that wants
// to list live processes scans /proc directly instead. Field order matches
// `ps -eo pid,args`'s intent (pid, then the full argv) without depending on
// a binary this image does not ship. Kept as one constant (not inlined per
// hint) so the two exit-3/exit-5 hints can never drift from each other.
const PROC_SCAN_CMD_HINT =
  'sh -c \'for p in /proc/[0-9]*; do printf "%s " "${p#/proc/}"; tr "\\0" " " < "$p/cmdline"; echo; done\''
// .claude/development/claude-flow-guide.md carries a literal copy of this
// hint (L-1, post-merge governance retro on PR #2931) -- update the guide
// together with this constant, never one without the other.
// SMI-6744 L-5 (post-merge governance retro on PR #2931): this was an
// UNVERIFIED assumption -- pidStartTimeEpochMs() below divides by it to
// convert /proc/<pid>/stat's tick-based starttime into epoch ms, and
// classifyLiveOwner() uses that result to decide live vs. recycled. A wrong
// USER_HZ silently inflates or deflates every computed startedAtMs, which can
// misclassify a LIVE owner as a recycled pid (exit 6, whose recovery steps
// end in removing the file) instead of refusing on it as live (exit 5) --
// the exact failure mode a fail-OPEN wrong constant produces.
// verifyUserHz() (called once, at the top of main(), before any of that
// logic runs) measures the container's actual getconf CLK_TCK and refuses
// (fails CLOSED, exit 1) unless it equals this literal -- it never
// substitutes the measured value in its place, on purpose: this guard has
// no basis for trusting an unexpected tick rate's arithmetic either, so
// "measured but different" and "could not measure" get the same fail-closed
// treatment as "not measured at all".
const USER_HZ = 100
// A runtime-shaped lock's owning pid started strictly before acquiredAt --
// its start time can only ever be <= acquiredAt for a genuine owner. Slack
// absorbs clock/measurement noise (Date.now() ms vs. tick-derived ms);
// anything past it means the pid was recycled onto an unrelated process.
const RUNTIME_RECYCLE_SLACK_MS = 2000
// @claude-flow/cli 3.84.0 policy-runtime.ts's own LOCK_MAX_BYTES and pid
// ceiling, read from its source. Duplicated here (not imported) because that
// module is inside the served image, not this repo; keep them in step by hand
// on every pin bump (SMI-7320 V-5 diffs acquireLock/lockOwnerIsDead).
const RUNTIME_LOCK_MAX_BYTES = 1024
const RUNTIME_PID_MAX = 0x7fffffff
const MUTEX_BUSY_TIMEOUT_MS = 3000
const DEFAULT_SQLITE_MODULE = '/opt/ruflo-seed/node_modules/better-sqlite3'
const OWNER_TABLE_DDL =
  'CREATE TABLE IF NOT EXISTS launcher_owner (' +
  'id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, ' +
  'start_time TEXT NOT NULL, nonce TEXT NOT NULL, recorded_at TEXT NOT NULL)'
const OWNER_UPSERT_SQL =
  'INSERT INTO launcher_owner (id, pid, start_time, nonce, recorded_at) ' +
  'VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET ' +
  'pid = excluded.pid, start_time = excluded.start_time, ' +
  'nonce = excluded.nonce, recorded_at = excluded.recorded_at'

const errMsg = (err) => (err && err.message ? err.message : String(err))

/**
 * Writes one diagnostic line to stderr SYNCHRONOUSLY, via writeSync(2).
 *
 * NOT process.stderr.write. Stderr is always a pipe here (the launcher
 * captures the guard's output with `guard_out="$(docker exec ... )"`),
 * Node's stream write to a pipe is asynchronous, and `process.exit()` does
 * not drain what is still queued -- and this file's synchronous
 * Atomics.wait sleeps never yield to the event loop, so nothing else
 * drains it either.
 *
 * MEASURED, SMI-6744 A1.8, in this container, write-then-sleep-then-
 * write-then-process.exit(0) with stderr captured by command substitution:
 * with process.stderr.write, a 200-byte second line survived 40/40 runs
 * but a 200 KB second line was lost 20/20; with the writeSync loop below,
 * both survived 20/20. So the hazard is real but starts past the pipe
 * buffer, and it does NOT reach this guard's own few-hundred-byte lines.
 * (It is therefore NOT the cause of anything observed here -- an earlier
 * revision of this comment claimed it explained a flaky test; that was
 * wrong, and the real cause was a fractional-millisecond value in the
 * test's own regex. Retracted rather than quietly deleted.)
 *
 * The loop is kept anyway: it removes the whole hazard class for one line
 * of code, and a refusal whose explanation is silently truncated would be
 * exactly the invisible-success failure this guard exists to prevent.
 *
 * A short EAGAIN retry covers a non-blocking pipe whose buffer is
 * momentarily full; any other error is swallowed, because diagnostics must
 * never be the thing that breaks the guard.
 */
function emitLine(message) {
  const buf = Buffer.from(`${TAG} ${message}\n`, 'utf8')
  let offset = 0
  while (offset < buf.length) {
    try {
      offset += writeSync(2, buf, offset, buf.length - offset)
    } catch (err) {
      if (err && (err.code === 'EAGAIN' || err.code === 'EWOULDBLOCK')) {
        sleepMs(1)
        continue
      }
      return
    }
  }
}

const note = (message) => emitLine(message)

function fail(code, message) {
  emitLine(message)
  process.exit(code)
}

/** Recovery line for exit 3. The whole point of the mutex is that there is
 * never anything to remove, so this hint must not suggest removing one. */
function mutexHeldHint() {
  return (
    `recover: nothing to delete -- this mutex is an OS lock, so a live holder ` +
    `releases it on exit and a dead one released it already; just retry. If it ` +
    `never clears, list live launchers with docker exec ${RUFLO_CONTAINER} ${PROC_SCAN_CMD_HINT}`
  )
}

/** Recovery line for exit 4. Safe to state unconditionally: the mutex
 * database holds no state anyone needs -- only the informational owner row. */
function mutexUnusableHint(dbPath) {
  return (
    `recover: this file holds no state worth keeping -- docker exec ` +
    `${RUFLO_CONTAINER} rm -rf ${dbPath} (remove ONLY that path; never ` +
    `state.lock or state.json)`
  )
}

/** Recovery line for exit 5. It must not promise a self-heal: at 3.84.0 the
 * runtime removes a lock only when it can prove the owner dead, so a lock
 * that stays "live" on every retry is not going to clear by itself. */
function realLockLiveHint() {
  return (
    `recover: nothing to delete -- the owner releases the lock when its ` +
    `transaction ends; retry. If every retry says this, confirm the owner pid is ` +
    `a running ruflo server with docker exec ${RUFLO_CONTAINER} ${PROC_SCAN_CMD_HINT}`
  )
}

/** Recovery steps for exit 6: the runtime will never clear `path` itself. */
function lockRecoveryHint(path) {
  return (
    `recover: the runtime never removes this file by itself (it reclaims only a ` +
    `lock whose owner it proves dead in this container). 1) inspect the exact owner ` +
    `record: docker exec ${RUFLO_CONTAINER} cat ${path} ; 2) confirm no ruflo server ` +
    `is running in the container (stop those sessions first if any is): docker exec ` +
    `${RUFLO_CONTAINER} ${PROC_SCAN_CMD_HINT} ; 3) remove ONLY that file: docker exec ` +
    `${RUFLO_CONTAINER} rm -f ${path} (never state.json or state.lock.launcher.db); ` +
    `4) retry`
  )
}

/** Recovery line for exit 8. It never repairs in place and never deletes:
 * the steps are the owner-approved store re-creation (troubleshooting.md, the
 * "[ruflo] guard:" row, exit 8; claude-flow-guide.md's guard exit-code table). */
function storeRecoveryHint(target) {
  return (
    `recover (owner approval required; see troubleshooting.md's "[ruflo] guard:" row, ` +
    `exit 8): never repair this file in place. 1) record its first bytes, size and mtime; ` +
    `2) move it, and ${target}.idmap.json if present, into .swarm/backups/ with a dated ` +
    `name (delete nothing); 3) record agentdb-memory.db's entry count; 4) under a ` +
    `moratorium, write the creation marker (docker exec ${RUFLO_CONTAINER} touch ` +
    `${STORE_MARKER_HINT}), run one start, check the file is now redb with native init ` +
    `lines, then remove the marker`
  )
}

const STORE_FILE = 'agentdb-memory.db.ruvector'
const STORE_MARKER = '.allow-store-create'
const STORE_MARKER_HINT = `/srv/ruflo/.swarm/${STORE_MARKER}`

/**
 * SMI-7320 D-10 (exit 8). Reads only: the vector store and the creation
 * marker. Present: proceed only on `redb` magic, marker or not. Absent:
 * proceed only while the marker exists as a regular file. A symlink (live or
 * dangling), FIFO, directory or other non-regular file at the store path is
 * refused as unreadable, never treated as absent. The guard never
 * consumes the marker, so a refusal later in this guard (mutex, state.lock)
 * or a failed launch never spends it (SMI-7320 review); the operator removes
 * it after the supervised start is verified.
 */
function checkStore(swarmDir) {
  const target = join(swarmDir, STORE_FILE)
  // O_NOFOLLOW: a symlink at the store path (live or dangling) is ELOOP, refused as
  // unreadable below -- never read through, and never mistaken for an absent store.
  // O_NONBLOCK: a FIFO opens at once (rather than waiting for a writer) and fails
  // the regular-file check. Without O_NOFOLLOW there is no symlink check, so refuse.
  // Both are defined on Linux, so this refusal has no test there.
  if (FS.O_NOFOLLOW === undefined || FS.O_NONBLOCK === undefined) {
    fail(8, `vector store ${target}: this platform lacks O_NOFOLLOW/O_NONBLOCK`)
    return
  }
  let head
  try {
    const fd = openSync(target, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK)
    try {
      if (!fstatSync(fd).isFile()) {
        const e = new Error('not a regular file')
        e.code = 'ENOTREG'
        throw e
      }
      const buf = Buffer.alloc(16)
      const n = readSync(fd, buf, 0, 16, 0)
      head = buf.subarray(0, n)
    } finally {
      closeSync(fd)
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      fail(
        8,
        `vector store ${target} is unreadable: ${errMsg(err)} -- ${storeRecoveryHint(target)}`
      )
    }
    const marker = join(swarmDir, STORE_MARKER)
    let st
    try {
      st = lstatSync(marker)
    } catch (markerErr) {
      fail(
        8,
        markerErr && markerErr.code === 'ENOENT'
          ? `vector store ${target} is absent and no creation marker ${marker} exists -- ` +
              storeRecoveryHint(target)
          : `vector store ${target} is absent and the creation marker ${marker} is ` +
              `unreadable: ${errMsg(markerErr)} -- ${storeRecoveryHint(target)}`
      )
    }
    if (!st.isFile()) {
      fail(
        8,
        `vector store ${target} is absent and the creation marker ${marker} is not a regular ` +
          `file -- ${storeRecoveryHint(target)}`
      )
    }
    note(
      `vector store ${target} absent; creation marker present, so this start may create it ` +
        `(remove the marker once the store is verified redb)`
    )
    return
  }
  if (head.subarray(0, 4).toString('latin1') !== 'redb') {
    const kind = head.subarray(0, 4).toString('latin1') === 'SFVR' ? ' (RVF)' : ''
    fail(
      8,
      `vector store ${target} is not redb: first bytes ${head.toString('hex') || '(empty)'}${kind} -- ` +
        storeRecoveryHint(target)
    )
  }
}

/** /proc/<pid>/stat field 22 (starttime), as a decimal string of clock ticks
 * since boot. Throws on any read/parse failure. */
function readStartTime(pid) {
  const raw = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const close = raw.lastIndexOf(')')
  if (close === -1) throw new Error(`unparseable /proc/${pid}/stat (no comm delimiter)`)
  // rest[0] is field 3 (state); field 22 (starttime) is rest[19].
  const rest = raw
    .slice(close + 2)
    .trim()
    .split(/\s+/)
  const starttime = rest[19]
  if (!starttime || !/^\d+$/.test(starttime)) {
    throw new Error(`unparseable /proc/${pid}/stat (starttime field missing)`)
  }
  return starttime
}

/** System boot time in epoch seconds, from /proc/stat's `btime` line. Throws
 * on any read/parse failure. */
function readBootTimeEpochSec() {
  const raw = readFileSync('/proc/stat', 'utf8')
  const line = raw.split('\n').find((l) => l.startsWith('btime '))
  if (!line) throw new Error('no btime line in /proc/stat')
  const sec = Number(line.trim().split(/\s+/)[1])
  if (!Number.isFinite(sec)) throw new Error(`unparseable btime line in /proc/stat: ${line}`)
  return sec
}

/** `pid`'s process start time as epoch milliseconds. Throws on failure. */
function pidStartTimeEpochMs(pid) {
  const ticks = Number(readStartTime(pid))
  return readBootTimeEpochSec() * 1000 + (ticks / USER_HZ) * 1000
}

/** true = alive; false = confirmed absent (ENOENT); throws = cannot determine. */
function isPidAlive(pid) {
  try {
    readFileSync(`/proc/${pid}/stat`, 'utf8')
    return true
  } catch (err) {
    if (err && err.code === 'ENOENT') return false
    throw err
  }
}

/** Synchronous sleep. Atomics.wait, not a busy loop: this process has no
 * event loop work pending and must not spin a core through a test-seam hold. */
function sleepMs(ms) {
  if (!(ms > 0)) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // best-effort: a failed sleep only costs us the runtime's own retry,
    // never correctness -- the guard still never deletes anything.
  }
}

/**
 * SMI-7025: every RUFLO_GUARD_TEST_* seam is read through here, so each one
 * is honoured only under vitest (VITEST === 'true', the exact value vitest
 * sets). Outside vitest a set seam is ignored with one stderr line, and the
 * guard behaves as if it were unset. On an otherwise successful run that
 * line does NOT reach the /mcp log yet: mcp-ruflo-launcher.sh prints the
 * guard's captured output only when the guard exits non-zero (then it
 * prints all of it, this line included). SMI-7062 forwards it. The
 * launcher passes no host env through `docker exec`, so this is a second
 * layer, not the first: it stops a stray variable in the served container
 * from faking the CLK_TCK check or this container's own identity.
 * RUFLO_GUARD_SQLITE_MODULE is an operator escape hatch and does NOT go
 * through here.
 */
const announcedIgnoredSeams = new Set()
function testSeamEnv(name) {
  const value = process.env[name]
  if (value === undefined) return undefined
  if (process.env.VITEST !== 'true') {
    if (!announcedIgnoredSeams.has(name)) {
      announcedIgnoredSeams.add(name)
      note(`${name} is set outside vitest; ignored`)
    }
    return undefined
  }
  return value
}

/**
 * This container's own identity, read exactly as policy-runtime.ts reads its
 * PID_NAMESPACE and BOOT_ID (once, at start; undefined on any failure).
 * `host` is not captured here: the runtime calls os.hostname() at each
 * check, and so does classifyOwnerRecord(). Under vitest,
 * RUFLO_GUARD_TEST_UNREADABLE_IDENTITY ('pidns' or 'boot') makes one of the
 * two undefined, as a missing /proc does for the runtime; any other value
 * exits 7, echoed quoted and capped so it cannot split or flood the line.
 */
function readOwnIdentity() {
  let pidns
  let boot
  try {
    pidns = readlinkSync('/proc/self/ns/pid')
  } catch {
    pidns = undefined
  }
  try {
    boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
  } catch {
    boot = undefined
  }
  const seam = testSeamEnv('RUFLO_GUARD_TEST_UNREADABLE_IDENTITY')
  if (seam !== undefined) {
    if (seam !== 'pidns' && seam !== 'boot') {
      const shown = JSON.stringify(seam.slice(0, 40)) + (seam.length > 40 ? ' (truncated)' : '')
      fail(
        7,
        `RUFLO_GUARD_TEST_UNREADABLE_IDENTITY=${shown} is not 'pidns' or 'boot' -- a test ` +
          `seam, never set in production`
      )
    }
    if (seam === 'pidns') pidns = undefined
    else boot = undefined
    note(`TEST SEAM ACTIVE: this container's own ${seam} is treated as unreadable`)
  }
  return { platform: process.platform, pidns, boot }
}

function testSeamPauseBeforeStartTime(pid) {
  const ms = Number(testSeamEnv('RUFLO_GUARD_TEST_PAUSE_BEFORE_START_TIME_MS') || 0)
  if (!(ms > 0)) return
  note(`test seam: pausing ${ms}ms before reading pid ${pid}'s start time`)
  sleepMs(ms)
}

function testSeamPauseBetweenReads(path) {
  const ms = Number(testSeamEnv('RUFLO_GUARD_TEST_PAUSE_BETWEEN_READS_MS') || 0)
  if (!(ms > 0)) return
  note(`test seam: pausing ${ms}ms before re-reading ${path}`)
  sleepMs(ms)
}

function testSeamHold() {
  sleepMs(Number(testSeamEnv('RUFLO_GUARD_TEST_HOLD_MS') || 0))
}

function testSeamPauseAfterRealLockClassify() {
  sleepMs(Number(testSeamEnv('RUFLO_GUARD_TEST_PAUSE_AFTER_REALLOCK_CLASSIFY_MS') || 0))
}

/** No-op unless RUFLO_GUARD_TEST_STDERR_PAD_BYTES is set. Emits one line of
 * that many bytes through the SAME emitLine() path as every other guard
 * message, so a test can prove a line that size survives the pipe intact --
 * see emitLine()'s doc comment. */
function testSeamStderrPad() {
  const bytes = Number(testSeamEnv('RUFLO_GUARD_TEST_STDERR_PAD_BYTES') || 0)
  if (!(bytes > 0)) return
  note(`test-seam padding line follows: ${'x'.repeat(bytes)}`)
}

/**
 * Exclusive-create then delete a probe file under `dir`. Throws, naming
 * `dir`, on failure to create. The filename is fixed per-pid (not per-call
 * randomUUID()) so a swallowed unlink failure can never accumulate more
 * than one leaked probe per directory per running guard process (L-16) --
 * `.swarm` is the SQLite directory on a persistent volume, so unbounded
 * `.ruflo-guard-probe-*` litter there is a real accumulation risk, not
 * cosmetic. A failed unlink is warned to stderr, never swallowed: the probe
 * already proved writability by the time unlink is attempted, so this is
 * diagnostic, not a refusal.
 *
 * L-6 (post-merge governance retro on PR #2931): a probe file LEAKED at
 * this exact pid-scoped path by an earlier crashed run (its own unlink
 * above never ran) -- or, since pids get reused, a leaked probe from a
 * DIFFERENT process that once held this same pid -- makes the O_EXCL
 * create below fail with EEXIST even though `dir` genuinely IS writable.
 * That was previously indistinguishable from a real permission failure and
 * misreported as "cannot write to <dir>". On EEXIST specifically: unlink
 * the stale file once and retry the create; if the retry ALSO fails,
 * report that retry's own real error (never re-report the original EEXIST,
 * which would be stale information once the unlink succeeded).
 */
function probeWritable(dir) {
  // L-F (SMI-6744 A1.8 retro): RUFLO_GUARD_TEST_PROBE_SUFFIX lets a test
  // pre-create the leaked-probe fixture at this EXACT path BEFORE spawning
  // this process, rather than racing a real crashed-earlier-run scenario
  // against this process's own pid-scoped filename (which the test could
  // not know in advance). No-op in production -- falls back to the real
  // pid.
  const p = join(
    dir,
    `.ruflo-guard-probe-${testSeamEnv('RUFLO_GUARD_TEST_PROBE_SUFFIX') ?? process.pid}`
  )
  let fd
  try {
    fd = openSync(p, FS.O_CREAT | FS.O_EXCL | FS.O_WRONLY)
  } catch (err) {
    if (!err || err.code !== 'EEXIST') {
      throw new Error(`cannot write to ${dir}: ${errMsg(err)}`)
    }
    try {
      unlinkSync(p)
    } catch (unlinkErr) {
      throw new Error(
        `cannot write to ${dir}: a stale probe ${p} exists (from an earlier crashed run, or a ` +
          `reused pid) and could not be removed: ${errMsg(unlinkErr)}`
      )
    }
    try {
      fd = openSync(p, FS.O_CREAT | FS.O_EXCL | FS.O_WRONLY)
    } catch (retryErr) {
      throw new Error(`cannot write to ${dir}: ${errMsg(retryErr)}`)
    }
  }
  closeSync(fd)
  try {
    unlinkSync(p)
  } catch (err) {
    note(`warning: could not remove probe file ${p}: ${errMsg(err)}`)
  }
}

/**
 * policy-runtime.ts's readLockFile(), reproduced: reads `lockPath` only if
 * it is a regular file of at most RUNTIME_LOCK_MAX_BYTES, never following a
 * symlink and never blocking on a FIFO. Returns undefined for anything else;
 * throws what lstat/open/read throw (ENOENT included).
 */
function readLockFile(lockPath) {
  if (!lstatSync(lockPath).isFile()) return undefined
  const fd = openSync(lockPath, FS.O_RDONLY | (FS.O_NOFOLLOW ?? 0) | (FS.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > RUNTIME_LOCK_MAX_BYTES) return undefined
    const buffer = Buffer.alloc(RUNTIME_LOCK_MAX_BYTES)
    return buffer.toString('utf8', 0, readSync(fd, buffer, 0, RUNTIME_LOCK_MAX_BYTES, 0))
  } finally {
    closeSync(fd)
  }
}

/** policy-runtime.ts's isPidAlive(): signal 0, and ONLY ESRCH means dead
 * (EPERM, or any other error, means alive). Deliberately not this file's
 * /proc-based isPidAlive(): the question here is what the RUNTIME will
 * conclude, so it is asked the way the runtime asks it. */
function runtimeSeesPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return !err || err.code !== 'ESRCH'
  }
}

const show = (v) => (v === undefined ? 'absent' : JSON.stringify(v))

/**
 * A live pid named by an identified record: corroborate it with the pid's
 * start time against the record's acquiredAt (the file's mtime when the
 * record has none, as the .reclaim guard's does not). A pid that started
 * later is a RECYCLED pid -- the runtime sees it alive and never reclaims,
 * so that is unreclaimable, not live.
 */
function classifyLiveOwner(pid, owner, mtimeMs) {
  const hasAcquiredAt = Number.isFinite(owner.acquiredAt)
  const since = hasAcquiredAt ? owner.acquiredAt : mtimeMs
  const sinceLabel = hasAcquiredAt ? 'acquiredAt' : 'file mtime'
  testSeamPauseBeforeStartTime(pid)
  let startedAtMs
  try {
    startedAtMs = pidStartTimeEpochMs(pid)
  } catch (err) {
    // The owner exited between the signal-0 probe and this read: the lock
    // is mid-change, and a plain retry re-classifies it (dead, and so
    // reclaimable). Exit 5's "retry", never exit 6's removal steps.
    if (err && err.code === 'ENOENT') {
      return {
        status: 'changed',
        reason: `pid ${pid} was alive at the liveness probe but exited before its start time was read`,
      }
    }
    return {
      status: 'unresolved',
      reason:
        `pid ${pid} is alive but its start time is unreadable (${errMsg(err)}), so a live ` +
        `owner cannot be told from a recycled pid`,
    }
  }
  if (startedAtMs > since + RUNTIME_RECYCLE_SLACK_MS) {
    return {
      status: 'unreclaimable',
      reason:
        `pid ${pid} started at ${startedAtMs}, after the record's ${sinceLabel} ${since}: a ` +
        `recycled pid, which the runtime treats as a live owner and never reclaims`,
    }
  }
  return {
    status: 'live',
    reason: `pid ${pid} (started ${startedAtMs}, ${sinceLabel} ${since}) is the live owner`,
  }
}

/**
 * Classifies one runtime-owned file (state.lock, or its state.lock.reclaim
 * guard) by policy-runtime.ts's lockOwnerIsDead() predicate: the same
 * fields, the same strict comparisons, the same pid range, the same signal-0
 * probe and the same byte-identical re-read -- reporting WHICH step decided.
 * Never throws; never writes, renames or removes anything. Returns
 * {status, reason}, status one of:
 *   absent        no file
 *   dead          passes the full predicate: the runtime will reclaim it
 *   live          identified, alive, start time corroborated
 *   changed       it changed hands meanwhile: the re-read differed, or a live
 *                 owner exited before its start time could be read
 *   unresolved    cannot be read or parsed as a record at all
 *   unreclaimable a record the runtime can never prove dead
 */
function classifyOwnerRecord(path, own) {
  let mtimeMs
  try {
    mtimeMs = lstatSync(path).mtimeMs
  } catch (err) {
    if (err && err.code === 'ENOENT') return { status: 'absent' }
    return { status: 'unresolved', reason: `cannot stat it (${errMsg(err)})` }
  }
  let first
  try {
    first = readLockFile(path)
  } catch (err) {
    if (err && err.code === 'ENOENT') return { status: 'absent' }
    return { status: 'unresolved', reason: `cannot read it (${errMsg(err)})` }
  }
  if (first === undefined) {
    return {
      status: 'unresolved',
      reason: `not a regular file of at most ${RUNTIME_LOCK_MAX_BYTES} bytes`,
    }
  }
  let owner
  try {
    owner = JSON.parse(first)
  } catch (err) {
    return { status: 'unresolved', reason: `not valid JSON (${err.message})` }
  }
  if (!owner) return { status: 'unresolved', reason: `the record is ${show(owner)}` }

  const failed = []
  const mine = { host: hostname(), platform: own.platform, pidns: own.pidns, boot: own.boot }
  for (const field of ['host', 'platform', 'pidns', 'boot']) {
    if (owner[field] !== mine[field]) {
      failed.push(`${field} ${show(owner[field])} is not this container's ${show(mine[field])}`)
    }
  }
  if (own.platform === 'linux') {
    if (own.pidns === undefined) failed.push("this container's own pid namespace is unreadable")
    if (own.boot === undefined) failed.push("this container's own boot id is unreadable")
  }
  if (failed.length > 0) {
    return {
      status: 'unreclaimable',
      reason: `the runtime cannot identify its owner: ${failed.join('; ')}`,
    }
  }
  const pid = owner.pid
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid > RUNTIME_PID_MAX) {
    return {
      status: 'unreclaimable',
      reason: `pid ${show(pid)} is not an integer in 1..${RUNTIME_PID_MAX}`,
    }
  }
  if (runtimeSeesPidAlive(pid)) return classifyLiveOwner(pid, owner, mtimeMs)

  testSeamPauseBetweenReads(path)
  let second
  try {
    second = readLockFile(path)
  } catch (err) {
    second = err && err.code === 'ENOENT' ? null : undefined
  }
  if (second !== first) {
    return {
      status: 'changed',
      reason:
        second === null
          ? `pid ${pid} is not running, but the file was removed before the re-read`
          : `pid ${pid} is not running, but the record changed between two reads`,
    }
  }
  return {
    status: 'dead',
    reason: `pid ${pid} is not running, and host, platform, pidns and boot match this container`,
  }
}

/**
 * The A1.4 sibling FILE is inert under this design -- nothing reads it and
 * nothing writes it. Remove one left behind by a pre-A1.8 launcher ONLY
 * when it is provably harmless to remove: it parses as the old record
 * shape AND its pid is confirmed not running. Anything else (unparseable,
 * a foreign shape, a live pid, an undeterminable pid) is LEFT IN PLACE and
 * warned about -- this guard does not delete files it cannot account for,
 * and an inert file costs nothing.
 */
function cleanupLegacySibling(siblingPath) {
  let raw
  try {
    raw = readFileSync(siblingPath, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') return
    note(`warning: legacy ${siblingPath} is unreadable (${errMsg(err)}); left in place (inert)`)
    return
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    note(`warning: legacy ${siblingPath} is not valid JSON; left in place (inert)`)
    return
  }
  const isLegacyShape =
    parsed !== null &&
    typeof parsed === 'object' &&
    Number.isInteger(parsed.pid) &&
    typeof parsed.startTime === 'string' &&
    /^\d+$/.test(parsed.startTime)
  if (!isLegacyShape) {
    note(`warning: legacy ${siblingPath} is not the pre-A1.8 record shape; left in place (inert)`)
    return
  }
  let alive
  try {
    alive = isPidAlive(parsed.pid)
  } catch {
    note(
      `warning: legacy ${siblingPath} names pid ${parsed.pid}, whose liveness is ` +
        `undeterminable; left in place (inert)`
    )
    return
  }
  if (alive) {
    note(
      `warning: legacy ${siblingPath} names pid ${parsed.pid}, which is still ` +
        `running; left in place (inert)`
    )
    return
  }
  try {
    unlinkSync(siblingPath)
    note(`removed inert pre-A1.8 ${siblingPath} (its pid ${parsed.pid} is not running)`)
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      note(`warning: could not remove inert legacy ${siblingPath}: ${errMsg(err)}`)
    }
  }
}

/** better-sqlite3, by ABSOLUTE path out of the served image. A failure here
 * is an image defect, not a refusal -- exit 7, never exit 4, whose recovery
 * advice (delete the database file) would be actively wrong. */
function loadSqliteDriver() {
  const modulePath = process.env.RUFLO_GUARD_SQLITE_MODULE || DEFAULT_SQLITE_MODULE
  try {
    // createRequire needs a base FILE path; the module path itself is
    // absolute, so the base only has to be syntactically valid.
    return createRequire(join(process.cwd(), 'ruflo-launch-guard.require-base.cjs'))(modulePath)
  } catch (err) {
    fail(
      7,
      `could not load better-sqlite3 from ${modulePath} (${errMsg(err)}) -- the served ` +
        `image is missing the guard's only dependency; set RUFLO_GUARD_SQLITE_MODULE to ` +
        `an absolute path if it lives elsewhere`
    )
  }
}

const isBusy = (err) => typeof err?.code === 'string' && err.code.startsWith('SQLITE_BUSY')

/** The informational owner row, read back to name a refusal's counterparty. */
function readOwner(db) {
  try {
    return db.prepare('SELECT pid, start_time, recorded_at FROM launcher_owner WHERE id = 1').get()
  } catch {
    return undefined
  }
}

function describeOwner(owner) {
  if (!owner) return 'no launcher has recorded itself in it yet'
  if (owner.pid === process.pid) {
    return (
      `the last recorded owner is THIS process (pid ${owner.pid}) -- the actual ` +
      `holder started within a millisecond or so of us and had not recorded itself yet`
    )
  }
  return `last recorded owner: pid ${owner.pid} (start ${owner.start_time}), recorded at ${owner.recorded_at}`
}

/**
 * Runs `decide` while holding the launcher mutex, then releases it.
 *
 * Every statement before BEGIN IMMEDIATE can itself block on another
 * launcher's RESERVED lock (measured: a contender blocks at the owner
 * upsert, not at BEGIN IMMEDIATE, because the upsert is the first write it
 * attempts). SQLITE_BUSY from ANY of them means the same thing -- another
 * launcher holds the mutex -- so they share one handler.
 *
 * Nothing in here ever removes the database: a crashed holder's lock is
 * released by the kernel, so there is no debris to sweep.
 */
function withLauncherMutex(dbPath, decide) {
  const Database = loadSqliteDriver()
  let db
  try {
    db = new Database(dbPath)
  } catch (err) {
    fail(
      4,
      `launcher mutex ${dbPath} could not be opened (${errMsg(err)}). ${mutexUnusableHint(dbPath)}`
    )
  }
  let holding = false
  try {
    const mode = db.pragma('journal_mode = delete', { simple: true })
    if (mode !== 'delete') {
      note(
        `warning: launcher mutex ${dbPath} is in journal_mode=${mode}, not the ` +
          `rollback journal this guard expects; the mutex still serializes, but ` +
          `may leave -wal/-shm files in the policy dir`
      )
    }
    db.pragma(`busy_timeout = ${MUTEX_BUSY_TIMEOUT_MS}`)
    db.exec(OWNER_TABLE_DDL)
    let startTime
    try {
      startTime = readStartTime(process.pid)
    } catch {
      startTime = 'unknown'
    }
    db.prepare(OWNER_UPSERT_SQL).run(process.pid, startTime, randomUUID(), new Date().toISOString())
    db.exec('BEGIN IMMEDIATE')
    holding = true
  } catch (err) {
    if (isBusy(err)) {
      fail(
        3,
        `launcher mutex ${dbPath} is held by another launcher after ` +
          `${MUTEX_BUSY_TIMEOUT_MS}ms (${describeOwner(readOwner(db))}). ${mutexHeldHint()}`
      )
    }
    fail(4, `launcher mutex ${dbPath} is unusable (${errMsg(err)}). ${mutexUnusableHint(dbPath)}`)
  }
  try {
    testSeamHold()
    decide()
  } finally {
    // Best-effort: a failed COMMIT (or a process.exit() from a refusal
    // inside `decide`, which skips this block entirely) still releases the
    // kernel lock when this process's descriptors close.
    if (holding) {
      try {
        db.exec('COMMIT')
      } catch (err) {
        note(`warning: could not commit the launcher mutex (${errMsg(err)}); exit releases it`)
      }
    }
  }
}

/**
 * Decides, from the runtime's own state.lock.reclaim and state.lock, whether
 * a new server may be spawned (SMI-7320 D-9 -- see the header). NEVER
 * writes, renames, or unlinks either file, and never waits.
 */
function checkRealLock(lockPath, own) {
  // The guard file first: while an orphan exists, reclaimDeadLock() returns
  // at its O_EXCL create and no dead lock is ever reclaimed again, whatever
  // state.lock itself holds right now.
  const reclaimPath = `${lockPath}.reclaim`
  const reclaim = classifyOwnerRecord(reclaimPath, own)
  if (reclaim.status !== 'absent') {
    note(`state.lock.reclaim ${reclaimPath} classified ${reclaim.status} (${reclaim.reason})`)
    if (reclaim.status === 'live' || reclaim.status === 'changed') {
      fail(
        5,
        `state.lock.reclaim ${reclaimPath} is held by a live server reclaiming a dead lock -- ` +
          `${reclaim.reason}. ${realLockLiveHint()}`
      )
    }
    fail(
      6,
      `state.lock.reclaim ${reclaimPath} is orphaned -- ${reclaim.reason}. While it exists the ` +
        `runtime reclaims no dead lock at all. ${lockRecoveryHint(reclaimPath)}`
    )
  }

  const verdict = classifyOwnerRecord(lockPath, own)
  if (verdict.status === 'absent') {
    note(`no state.lock at ${lockPath} -- authorized`)
    return
  }
  // Printed BEFORE the seam pause, and deliberately separate from the
  // action lines below: what this guard CONCLUDED and what it DID are two
  // different facts, and a reader diagnosing a refusal needs both. It also
  // gives the successor-replacement test (arm 5) a real signal to
  // synchronise on instead of a guessed millisecond margin.
  note(`state.lock ${lockPath} classified ${verdict.status} (${verdict.reason})`)

  testSeamPauseAfterRealLockClassify()

  if (verdict.status === 'dead') {
    note(
      `state.lock ${lockPath} passes the runtime's dead-owner predicate; proceeding -- the ` +
        `server reclaims it on its first contended acquire (this guard never deletes state.lock)`
    )
    return
  }
  if (verdict.status === 'live') {
    fail(
      5,
      `state.lock ${lockPath} held by a live server -- ${verdict.reason}. ${realLockLiveHint()}`
    )
  }
  if (verdict.status === 'changed') {
    fail(
      5,
      `state.lock ${lockPath} changed hands while this guard read it, so a server is using it ` +
        `-- ${verdict.reason}. ${realLockLiveHint()}`
    )
  }
  // unresolved or unreclaimable: at 3.84.0 nothing but an operator clears
  // it, and every tool call of the server about to start would time out.
  fail(
    6,
    `state.lock ${lockPath} is ${verdict.status} and the runtime will never reclaim it -- ` +
      `${verdict.reason}. ${lockRecoveryHint(lockPath)}`
  )
}

/**
 * SMI-6744 L-5 (post-merge governance retro on PR #2931): measure the
 * container's actual clock-ticks-per-second once, at the very start of
 * main(), and refuse (exit 1, fail CLOSED) unless it equals the USER_HZ
 * literal pidStartTimeEpochMs() assumes. RUFLO_GUARD_TEST_CLK_TCK overrides
 * the measured value without invoking getconf, for deterministic tests --
 * see this file's header for why this seam exists (a real container's own
 * getconf CLK_TCK is confirmed 100).
 */
function verifyUserHz() {
  const override = testSeamEnv('RUFLO_GUARD_TEST_CLK_TCK')
  let raw
  if (override !== undefined) {
    raw = override
  } else {
    const result = spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' })
    if (result.error || result.status !== 0) {
      const detail = result.error ? errMsg(result.error) : `exit ${result.status}: ${result.stderr}`
      fail(
        1,
        `getconf CLK_TCK could not be measured (${detail}) -- refusing rather than trusting ` +
          `the unverified USER_HZ=${USER_HZ} assumption pidStartTimeEpochMs() depends on for its ` +
          `live-vs-recycled classification`
      )
    }
    raw = result.stdout.trim()
  }
  const measured = Number(raw)
  if (!Number.isFinite(measured) || !Number.isInteger(measured)) {
    fail(
      1,
      `getconf CLK_TCK returned a non-numeric value '${raw}' -- refusing rather than trusting the ` +
        `unverified USER_HZ=${USER_HZ} assumption pidStartTimeEpochMs() depends on for its ` +
        `live-vs-recycled classification`
    )
  }
  if (measured !== USER_HZ) {
    fail(
      1,
      `getconf CLK_TCK measured ${measured}, not the assumed USER_HZ=${USER_HZ} this guard's ` +
        `pidStartTimeEpochMs() (used by classifyLiveOwner() to decide live vs. recycled) ` +
        `depends on -- refusing rather than risk misclassifying a LIVE state.lock owner as a ` +
        `recycled pid`
    )
  }
}

function main() {
  verifyUserHz()
  const cliPath = process.env.RUFLO_GUARD_CLI_PATH
  if (!cliPath) fail(7, 'RUFLO_GUARD_CLI_PATH not set -- launcher must pass it via docker exec -e')
  let resolved
  try {
    resolved = realpathSync(cliPath)
  } catch (err) {
    fail(2, `entrypoint realpath failed for ${cliPath}: ${errMsg(err)}`)
  }
  if (resolved !== cliPath) fail(2, `entrypoint realpath ${resolved} != expected ${cliPath}`)

  const cwd = process.cwd()
  const policyDir = join(cwd, '.claude-flow', 'policy')
  const swarmDir = join(cwd, '.swarm')
  for (const dir of [policyDir, swarmDir, cwd]) {
    try {
      probeWritable(dir)
    } catch (err) {
      fail(1, errMsg(err))
    }
  }
  // SMI-7320 D-10: after the probes (so .swarm is known writable, which
  // consuming the marker needs), before the mutex.
  checkStore(swarmDir)

  cleanupLegacySibling(join(policyDir, 'state.lock.launcher'))
  const mutexPath = join(policyDir, 'state.lock.launcher.db')
  const realLockPath = join(policyDir, 'state.lock')
  // Read before the mutex so a malformed seam value (exit 7) never reaches
  // the mutex at all.
  const own = readOwnIdentity()
  withLauncherMutex(mutexPath, () => checkRealLock(realLockPath, own))

  testSeamStderrPad()
  process.exit(0)
}

try {
  main()
} catch (err) {
  fail(7, 'internal error: ' + errMsg(err))
}
