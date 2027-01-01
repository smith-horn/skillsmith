#!/usr/bin/env tsx
// ruflo-bridge-probe.mjs (SMI-6744 A5.5.2 delta) — the bridge-verdict writer.
//
// Spawns the served ruflo MCP server over stdio through
// scripts/mcp-ruflo-launcher.sh (never any other path, so the launcher's own
// acceptance checks run first and its stderr is available as a `reason`),
// calls `memory_bridge_status` and then `embeddings_generate` on a fixed text in
// the same session, judges both with `embeddingVerdict()`
// (scripts/lib/ruflo-embedding-fingerprint.mjs: the label via `bridgeVerdict()`,
// then the vector against a committed reference -- SMI-7349, because a fallback
// embedder can answer under an `onnx` label), and persists the returned verdict
// and reason atomically to `~/.skillsmith/ruflo-bridge.state`.
//
// Invoked from `.husky/post-merge`, OUTSIDE its lockfile conditional (D1.1),
// bounded to SIGKILL at 65s. The bridge lock is a kernel lock (SMI-7368), so
// the kernel frees it when that SIGKILL ends the process; there is no stale
// window to keep the kill inside, see ruflo-bridge-state.ts. The hook wraps this with GNU
// `timeout -k 5 60` (or `gtimeout`) when available, falling back to a
// job-control SIGTERM/SIGKILL watchdog with the same 60s/65s timing when
// neither is on PATH — measured: stock macOS has NEITHER by default, so a
// bare `timeout` call would silently no-op the probe on every run there
// (`scripts/session-start-priming.sh`'s own capability-probe pattern is what
// this mirrors). Shebang is `tsx` (not plain `node`) because this file
// imports the TypeScript state module directly — `.husky/post-merge` invokes
// it via the repo's own `tsx` binary (falling back to `npx --no-install
// tsx`), matching `scripts/retrieval-autoheal-state.ts`'s established
// pattern.
//
// Exit codes: 0 on any outcome that isn't "could not reach the server at
// all" (including `degraded`/`not-evaluated`/`malformed`/`unrecognized` —
// those are recorded verdicts, not probe failures); 2 when the verdict ends
// up `unreadable` (server down, launcher refused, JSON-RPC timeout, or this
// process's own `timeout` wrapper SIGKILLs it at 65s). `.husky/post-merge`
// has no `set -e` and this is the last statement before its own `exit 0`, so
// this exit code is inert there by design (D1.1) — it exists for a human or
// CI running this script directly to observe.
//
// Spec: docs/internal/implementation/smi-6744-bridge-verdict-consumer.md.

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isMainModule } from './lib/is-main-module.mjs'
import { DERIVED_FROM } from './lib/ruflo-bridge-verdict.mjs'
import {
  embeddingVerdict,
  FINGERPRINT_FILE,
  loadFingerprint,
  readManifestedPin,
} from './lib/ruflo-embedding-fingerprint.mjs'
import { createBudget, NOMINAL, processStartMs } from './ruflo-bridge-probe.budget.mjs'
import { callMemoryBridgeStatus } from './ruflo-bridge-probe.client.mjs'
import { checkIndependentIdentity } from './ruflo-bridge-probe.identity.mjs'
import {
  acquireBridgeLock,
  BRIDGE_PROBE_DISABLE_VAR,
  foldLiveness,
  isValidCount,
  readState,
  releaseBridgeLock,
  resolveBridgeLogPath,
  resolveBridgePayloadPath,
  resolveMainRepoKey,
  shouldProbe,
  writeEntryIfOwned,
} from '../packages/doc-retrieval-mcp/src/retrieval-log/ruflo-bridge-state.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const LAUNCHER = join(HERE, 'mcp-ruflo-launcher.sh')
const UNREADABLE_EXIT = 2

// Mirrors scripts/mcp-ruflo-launcher.sh's own committed literals — duplicated
// rather than imported because the launcher is a bash script with no JS
// surface, same as ruflo-launch-guard.mjs duplicates them against it.
const CONTAINER_NAME = 'skillsmith-ruflo-1'
const SERVICE_CWD = '/srv/ruflo'
const AGENTDB_DB_PATH = `${SERVICE_CWD}/.swarm/agentdb-memory.db`
const AUTHORITY_FILE = join(process.env.HOME ?? '', '.skillsmith', 'ruflo-store.json')

/**
 * SMI-6967 H-1: a producer EXISTING is strictly weaker than learning having
 * happened — `bridge.status === 'connected'` and/or a non-trivial
 * `agentdb.totalEntries` both count, independent of the embeddingBackend
 * verdict (a `degraded` mock-backend bridge can still be a real producer).
 *
 * SMI-6967 PR-gate (H-A) correction: `totalEntries` is validated through
 * {@link isValidCount}, the SAME validator the liveness fold uses for
 * `patternsLearned`/`trajectoriesRecorded` (`ruflo-bridge-state.liveness.ts`)
 * — one shared predicate, not a second copy. The prior inline check here
 * (`Number.isFinite(total) && total > 0`) wrongly accepted a fractional
 * `totalEntries` like `0.5`: finite and positive, but not a count any real
 * probe would ever produce, and `foldLiveness` LATCHES `everProducerPresent`
 * permanently on a single `true` reading — so one invalid fractional payload
 * could never be un-armed. `isValidCount` requires a non-negative INTEGER,
 * closing that gap.
 */
export function isProducerPresent(payload) {
  const total = payload?.agentdb?.totalEntries
  if (isValidCount(total) && total > 0) return true
  return payload?.bridge?.status === 'connected'
}

/**
 * SMI-6985 Medium: extraction seam for `intelligence.patternsLearned`/
 * `.trajectoriesRecorded`, exported so a test can drive it directly against
 * a payload shape (e.g. one with no `intelligence` block at all) without
 * spinning up the launcher — the same seam `isProducerPresent` already is
 * for `bridge`/`agentdb`. Raw values only (not yet validated as counts):
 * `foldLiveness` is the one place that calls `isValidCount` on them. Before
 * this was split out, nothing drove this exact expression from any test
 * (confirmed: `grep -n intelligence scripts/tests/*.ts
 * packages/doc-retrieval-mcp/src/retrieval-log/*.test.ts` returned a single
 * hit, a type declaration). An `intelligence` block that silently vanishes
 * upstream would still matter once a trajectory writer exists and the
 * liveness arm can arm — see `ruflo-bridge-state.liveness.ts`'s own SMI-6985
 * doc comment for why that follow-on is filed, not built, today.
 */
export function extractLearningCounters(payload) {
  return {
    patternsLearned: payload?.intelligence?.patternsLearned ?? null,
    trajectoriesRecorded: payload?.intelligence?.trajectoriesRecorded ?? null,
  }
}

// ---- Deadlines ------------------------------------------------------------
// The invariant is that this writer never terminates without having written
// something. The hook SIGTERMs at 60 s and SIGKILLs at 65 s, and SIGKILL
// cannot write. SMI-7349 (plan R-2) replaced fixed per-call deadlines with one
// budget from process start (./ruflo-bridge-probe.budget.mjs): every wait is
// min(nominal, time left), so a long lock wait or a slow D4 shortens what
// follows instead of pushing the write past the SIGTERM. The old comment here
// put D4 at "~10 s"; its docker calls run in sequence and could reach 40 s.

// ---- Host-resolved key (D3) -----------------------------------------------
// Identical derivation to retrieval-autoheal.sh's MAIN_REPO resolution: the
// first `worktree` line of `git worktree list --porcelain`, run against THIS
// SCRIPT's own directory (never process.cwd(), and never a container-side
// computation) — the main checkout regardless of which worktree invoked it.
// Exported for scripts/tests/ruflo-bridge-probe.test.ts (SMI-6976 stderr test).
export function resolveHostKey() {
  const override = process.argv.includes('--key')
    ? process.argv[process.argv.indexOf('--key') + 1]
    : null
  if (override) return override
  const key = resolveMainRepoKey(HERE)
  if (key) return key
  try {
    return execFileSync('git', ['-C', HERE, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      // SMI-6976: stdio must capture stderr so a git failure never reaches the
      // user's terminal; the `catch` below already degrades to the default key.
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch {
    return join(HERE, '..')
  }
}

// ---- Stdio JSON-RPC client: ./ruflo-bridge-probe.client.mjs (SMI-7349 split) ----

// ---- D4: independent identity + write-free freshness fallback -------------
//
// D4's identity check lives in ./ruflo-bridge-probe.identity.mjs — split out
// when the three-way outcome crossed the 500-line gate. Its constants are
// passed in so there is exactly one definition of each.

// ---- main -------------------------------------------------------------
//
// SMI-7349 (PR 3377 gate): main()'s body is runProbe(d), with every side effect
// passed in, so tests drive the real orchestration: the lock wait, the budget,
// the fingerprint reply reaching embeddingVerdict, the written entry, and the
// exit code. main() passes the real dependencies (realDeps(), below).
//
// Exit codes are this writer's, not the detector's: 0 for every RECORDED verdict
// (healthy, degraded, degraded-embeddings, reference-stale, vector-invalid,
// unverified, ...), 2 only when the verdict is `unreadable`. The hook ignores the
// code by design (header, D1.1); a recorded verdict reaches the reader through the
// state file and the banner.

export async function runProbe(d) {
  const { budget, key } = d
  const logLines = []
  const log = (line) => logLines.push(`${new Date(d.now()).toISOString()} ${line}`)

  // The lock wait is inside the one deadline: a live holder past it means this
  // process logs and exits before the hook's SIGTERM, instead of being killed
  // mid-wait with nothing written (the holder writes the state).
  const lock = await d.acquireBridgeLock(budget.remaining())
  if (!lock.ok) {
    // SMI-7368: each failure names its own cause. A missing tool or a failing
    // lock file is permanent, not contention, and must not read as "another
    // probe is live". All three exit 0 without probing (the hook must not fail).
    if (lock.reason === 'busy') {
      log('lock not acquired within budget — another probe is live; exiting without probing')
    } else if (lock.reason === 'no-tool') {
      log(
        'no kernel lock tool (flock or lockf with the fd form) is available — cannot take the bridge lock; exiting without probing'
      )
    } else {
      log(`kernel lock error: ${lock.detail ?? 'unknown'} — exiting without probing`)
    }
    d.flushLog(logLines)
    return 0
  }
  const handle = lock.handle

  try {
    const prior = d.readState()[key] ?? null
    if (!d.shouldProbe(prior, d.now())) {
      log(`debounced — prior entry at ${prior?.evaluatedAt} is within the 24h window`)
      return 0
    }

    log('probing memory_bridge_status and embeddings_generate via the launcher')
    const firstMs = budget.slice(NOMINAL.firstCall)
    const first =
      firstMs > 0
        ? await d.callMemoryBridgeStatus(LAUNCHER, firstMs, () => budget.slice(NOMINAL.generate))
        : { ok: false, reason: 'probe deadline reached before the server was asked (lock wait)' }
    let entry
    let exitCode = 0

    if (!first.ok) {
      log(`unreadable: ${first.reason}`)
      // SMI-6967 H-1: the server could not even be reached, so there is no
      // payload to read a producer signal from either — `null`, the same
      // "could not ask" treatment the counters themselves get.
      const fold = foldLiveness(prior, null, null, null)
      entry = {
        evaluatedAt: new Date(d.now()).toISOString(),
        verdict: 'unreadable',
        reason: first.reason,
        observedBackend: null,
        derivedFromVersion: DERIVED_FROM.version,
        patternsLearned: null,
        trajectoriesRecorded: null,
        consecutiveNoLearning: fold.consecutiveNoLearning,
        everProducerPresent: fold.everProducerPresent,
        everLearned: fold.everLearned,
        countersRegressed: fold.countersRegressed,
        lastObservedPatternsLearned: fold.lastObservedPatternsLearned,
        lastObservedTrajectoriesRecorded: fold.lastObservedTrajectoriesRecorded,
      }
      exitCode = UNREADABLE_EXIT
    } else {
      d.writePayload(first.payload)
      // SMI-7349: the label verdict, then the vector against the committed reference.
      const generate = first.generate
      if (generate && !generate.ok) log(`fingerprint call failed: ${generate.reason}`)
      const verdict = embeddingVerdict({
        status: first.payload,
        reply: generate?.ok ? generate.reply : null,
        fingerprint: d.loadFingerprint(),
        pin: d.readPin(),
      })
      log(
        verdict.vector
          ? `fingerprint: ${verdict.vector.verdict} maxAbsDiff=${verdict.vector.maxAbsDiff ?? 'n/a'} -- ${verdict.vector.reason}`
          : `fingerprint: not compared (label verdict ${verdict.verdict})`
      )
      const { patternsLearned, trajectoriesRecorded } = extractLearningCounters(first.payload)

      let finalVerdict = verdict.verdict
      let finalReason =
        verdict.verdict === 'vector-invalid' && generate && !generate.ok
          ? `${verdict.reason}: ${generate.reason}`
          : verdict.reason
      if (finalVerdict === 'healthy' || finalVerdict === 'degraded') {
        const secondMs = budget.slice(NOMINAL.secondCall)
        const second =
          secondMs > 0
            ? await d.callMemoryBridgeStatus(LAUNCHER, secondMs)
            : { ok: false, reason: 'probe deadline reached' }
        const secondTotal = second.ok ? second.payload?.agentdb?.totalEntries : undefined
        const d4 = d.checkIdentity(first.payload, secondTotal, log, budget.child(NOMINAL.d4))
        // Three outcomes, never two. 'contradicted' is an active problem and
        // reads as degraded; 'inconclusive' is the could-not-ask case and gets
        // its OWN verdict rather than passing as healthy — collapsing it into
        // either neighbour is what let a cached answer render nothing.
        // It is deliberately NOT the detector's 'malformed', which means the
        // payload contradicted itself and carries a different remedy.
        if (d4.status === 'contradicted') {
          log(`D4 contradicted: ${d4.detail}`)
          finalVerdict = 'degraded'
          finalReason = `the served store contradicts the authority: ${d4.detail}`
        } else if (d4.status === 'inconclusive') {
          log(`D4 inconclusive: ${d4.detail}`)
          finalVerdict = 'unverified'
          finalReason = `backend read clean (${verdict.reason}) but could not be corroborated: ${d4.detail}`
        }
      }

      // SMI-6967 H-1: producer presence is read from the FIRST call's own
      // payload, independent of `finalVerdict` — a degraded (mock-backend)
      // bridge, or one D4 could not corroborate, is still a real producer.
      const producerPresentThisProbe = isProducerPresent(first.payload)
      const fold = foldLiveness(
        prior,
        patternsLearned,
        trajectoriesRecorded,
        producerPresentThisProbe
      )
      entry = {
        evaluatedAt: new Date(d.now()).toISOString(),
        verdict: finalVerdict,
        reason: finalReason,
        observedBackend: verdict.observed?.['agentdb.embeddingBackend'] ?? null,
        derivedFromVersion: DERIVED_FROM.version,
        patternsLearned,
        trajectoriesRecorded,
        consecutiveNoLearning: fold.consecutiveNoLearning,
        everProducerPresent: fold.everProducerPresent,
        everLearned: fold.everLearned,
        countersRegressed: fold.countersRegressed,
        lastObservedPatternsLearned: fold.lastObservedPatternsLearned,
        lastObservedTrajectoriesRecorded: fold.lastObservedTrajectoriesRecorded,
      }
      log(`verdict: ${finalVerdict} -- ${finalReason}`)
    }

    const wrote = d.writeEntryIfOwned(key, entry, handle)
    if (!wrote) {
      log('lock-lost: the lock file was replaced while this probe ran; the verdict was not written')
    }
    return exitCode
  } finally {
    d.releaseBridgeLock(handle)
    d.flushLog(logLines)
  }
}

/**
 * The real dependencies runProbe() is driven with outside tests. `io` exists so a
 * test can check this wiring itself (what D4 is handed) without touching docker
 * or the authority file; production calls realDeps() with no argument.
 */
export function realDeps(io = { execFileSync, readFileSync }) {
  return {
    budget: createBudget(processStartMs()),
    key: resolveHostKey(),
    now: Date.now,
    acquireBridgeLock: (timeoutMs) => acquireBridgeLock(timeoutMs),
    releaseBridgeLock,
    readState,
    shouldProbe,
    writeEntryIfOwned,
    callMemoryBridgeStatus,
    loadFingerprint: () => loadFingerprint(FINGERPRINT_FILE),
    readPin: () => readManifestedPin(join(HERE, '..')),
    writePayload,
    flushLog,
    checkIdentity: (payload, secondTotal, log, budget) =>
      checkIndependentIdentity(payload, secondTotal, log, {
        execFileSync: io.execFileSync,
        readFileSync: io.readFileSync,
        CONTAINER_NAME,
        AGENTDB_DB_PATH,
        AUTHORITY_FILE,
        budget,
      }),
  }
}

async function main() {
  if (process.env[BRIDGE_PROBE_DISABLE_VAR] === '1') {
    return 0
  }
  return runProbe(realDeps())
}

function writePayload(payload) {
  try {
    mkdirSync(dirname(resolveBridgePayloadPath()), { recursive: true })
    writeFileSync(resolveBridgePayloadPath(), `${JSON.stringify(payload, null, 2)}\n`)
  } catch {
    // side-file write is diagnostic only — never block on it
  }
}

function flushLog(lines) {
  if (lines.length === 0) return
  try {
    const path = resolveBridgeLogPath(new Date())
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${lines.join('\n')}\n`, { flag: 'a' })
  } catch {
    // logging must never fail the probe
  }
}

// SMI-6967 PR-gate (H-A) test-gap fix: entry-point guard (scripts/lib/
// is-main-module.mjs, the same pattern ruflo-bridge-verdict.mjs uses) so
// importing this module FOR ITS EXPORTS (isProducerPresent and resolveHostKey,
// in scripts/tests/ruflo-bridge-probe.test.ts) never also spawns the launcher,
// takes the bridge lock, or writes state as a side effect of the import.
// `.husky/post-merge`'s `tsx scripts/ruflo-bridge-probe.mjs` invocation sets
// argv[1] to this file, so main() still runs exactly as before there.
if (isMainModule(import.meta.url)) {
  main()
    .then((code) => process.exit(code))
    .catch((e) => {
      process.stderr.write(`ruflo-bridge-probe fatal: ${e?.stack ?? e}\n`)
      process.exit(UNREADABLE_EXIT)
    })
}
