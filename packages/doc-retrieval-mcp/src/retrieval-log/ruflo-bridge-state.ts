/**
 * SMI-6744 A5.5.2(b)/(c) delta — ruflo bridge-verdict consumer: shared state +
 * single-flight lock + liveness-counter fold + banner module.
 *
 * Mirrors `reindex-state.ts`'s shape (writer/reader split, atomic write, the
 * SMI-5419 cross-language-parity lesson), but — unlike the reindex/liveness/
 * autoheal writers, each a single fire-and-forget cron/hook — this writer now
 * fires on every merging pull, per worktree, against one singleton served
 * service (D1.3 of the spec below). That makes two of its invocations able to
 * genuinely race, so the lock here is real (acquired before the probe, held
 * through classification and the atomic write, revalidated at rename
 * time), rather than the sibling modules' fire-and-forget pattern. SMI-7368
 * (ADR-187): the lock is a kernel file lock (`kernel-lock.ts`), not a
 * directory plus owner PID, so there is no stale-holder reclaim to get wrong.
 *
 * Two axes, never collapsed into one (the defect this delta's correction-of-
 * record section names, and A5.5.2 round-4 finding 3): the detector's VERDICT
 * (healthy / degraded / not-evaluated / malformed / unrecognized, plus
 * `unreadable`, which the detector itself never returns — it is this
 * writer's own classification for "could not even reach the server to ask")
 * is one field, persisted verbatim; the READER's own result — `ok` / `missing`
 * / `malformed` / `unreadable`, about reading *this state file* — is a
 * separate one. A state-file parse failure is never reported as "no entry",
 * and an entry whose own `verdict` field holds a token outside the known six
 * renders as not-evaluated on the verdict axis, never promoted to the
 * reader's own `malformed`.
 *
 * State file: `~/.skillsmith/ruflo-bridge.state` (or
 * `$SKILLSMITH_STATE_DIR_OVERRIDE/ruflo-bridge.state`, matching
 * `reindex-state.ts`'s override), keyed by `resolveMainRepoKey()` — resolved
 * on the HOST, never container-side (D3; SMI-6951 is the live instance of
 * getting this wrong for `reindex.state`).
 *
 * Spec: docs/internal/implementation/smi-6744-bridge-verdict-consumer.md.
 *
 * SMI-6995: the three-way file read below (`readRawState`'s own classifying
 * logic, formerly private to this module) now lives in `state-read.ts`,
 * made generic so the five sibling readers that used to collapse "never
 * written" / "corrupt" / "unreadable" into the same silent null can
 * delegate to the one implementation that got this right from the start —
 * this module. `readEntryResult`/`readState`/`BridgeReadResult` keep their
 * current signatures and behavior unchanged; only the read underneath them
 * moved.
 */

import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  acquireKernelLock,
  kernelLockStillHeld,
  releaseKernelLock,
  type KernelLockDeps,
} from './kernel-lock.js'

/** Re-export the shared main-repo key resolver — callers import from here, not autoheal-state. */
export { resolveMainRepoKey } from './autoheal-state.js'

/** Kill-switch: stops the WRITER only (`scripts/ruflo-bridge-probe.mjs` checks this itself). */
export const BRIDGE_PROBE_DISABLE_VAR = 'SKILLSMITH_RUFLO_PROBE_DISABLE'

/** Silences the banner only — the writer and its state file keep working. */
export const BRIDGE_VERDICT_DISABLE_VAR = 'SKILLSMITH_RUFLO_VERDICT_DISABLE'

/**
 * Shadow mode: unset or non-'0' = shadow (log the would-be line, render
 * nothing) — the repo-wide predicate (`mcp-disconnect-state.ts`,
 * `liveness-state.ts`). D2 (owner-decided 2026-10-03): this delta ships LIVE
 * — `.claude/settings.json`'s `env` sets this to `"0"` — but the var and its
 * shadow-first predicate stay defined so the lever exists unengaged, exactly
 * matching the sibling precedent this delta cites and reverses by instance
 * (set the value), not by predicate (the unset-is-shadow rule itself stands).
 */
export const BRIDGE_VERDICT_SHADOW_VAR = 'SKILLSMITH_RUFLO_VERDICT_SHADOW'

/** D1.2: A5.5.2's own value — an earlier revision of the delta proposed 168h and withdrew it. */
export const DEFAULT_STALE_HOURS = 48
export const STALE_HOURS_VAR = 'SKILLSMITH_RUFLO_VERDICT_STALE_HOURS'

/** A5.5.2's liveness-arm default. */
export const DEFAULT_LIVENESS_DAYS = 7
export const LIVENESS_DAYS_VAR = 'SKILLSMITH_RUFLO_LIVENESS_DAYS'

/** D1.3: debounce window on the entry's own `evaluatedAt` before a new probe re-runs. */
export const DEBOUNCE_MS = 24 * 60 * 60 * 1000

// ---- Entry/state shape (SMI-6744 A5.5.2(b)/(c) delta) ---------------------
// Split into `ruflo-bridge-state.entry.ts` to stay under this repo's
// <500-line-per-file convention — re-exported here so callers (and the
// writer) can import everything from this one module, matching the
// liveness/render splits below. See that module's own doc comment for the
// full SMI-6967 H-1/M-5 field-semantics rationale.
import type { BridgeEntry, BridgeState } from './ruflo-bridge-state.entry.js'
export {
  KNOWN_VERDICTS,
  isKnownVerdict,
  type BridgeVerdictToken,
  type BridgeEntry,
  type BridgeState,
} from './ruflo-bridge-state.entry.js'

// SMI-6995: the shared three-way read this module pioneered, now lifted out
// so the five sibling readers can delegate to it too — see the file-level
// doc comment above.
import { readRawState, type StateReadResult } from './state-read.js'

export function resolveBridgeStateDir(): string {
  return process.env.SKILLSMITH_STATE_DIR_OVERRIDE || join(homedir(), '.skillsmith')
}
export function resolveBridgeStatePath(): string {
  return join(resolveBridgeStateDir(), 'ruflo-bridge.state')
}
export function resolveBridgeLogPath(now: Date): string {
  return join(resolveBridgeStateDir(), 'logs', `ruflo-bridge-probe-${ymdLocal(now)}.log`)
}
/** Side file the writer saves the raw `memory_bridge_status` payload to — the not-evaluated remediation command re-runs the detector against it directly. */
export function resolveBridgePayloadPath(): string {
  return join(resolveBridgeStateDir(), 'ruflo-bridge-payload.json')
}
/**
 * The kernel lock file. The pre-SMI-7368 `<state>.lock` directory is never
 * read, reclaimed or removed: a leftover one blocks nothing.
 */
export function resolveBridgeLockPath(): string {
  return `${resolveBridgeStatePath()}.flock`
}

// ---- Reader: two-axis result, never collapsing a parse failure into "no entry" ----

/**
 * SMI-6995: an alias of the shared {@link StateReadResult}, not a
 * reimplementation — verified exactly equivalent field-for-field (same four
 * variants, same field names, same types) before making the switch, per
 * this delta's own "verify before aliasing" instruction. Kept as its own
 * named export because every caller already imports `BridgeReadResult` by
 * name; only its definition moved.
 */
export type BridgeReadResult = StateReadResult<BridgeEntry>

/**
 * Reader entry point. Returns a typed result on a SEPARATE axis from the
 * entry's own `verdict` field — a corrupt or unreadable state file is never
 * reported as "no entry" (A5.5.2's correction-of-record finding). The
 * three-way file read underneath is {@link readRawState} from
 * `state-read.ts` (SMI-6995) — this function's own job is purely the
 * per-entry validation on top of it, same as before the extraction.
 */
export function readEntryResult(
  key: string,
  path: string = resolveBridgeStatePath()
): BridgeReadResult {
  const raw = readRawState<BridgeState>(path)
  if (!raw.ok) {
    if (raw.kind === 'missing') return { status: 'missing' }
    return { status: raw.kind, detail: raw.detail }
  }
  const entry = raw.state[key]
  if (entry === undefined || entry === null) return { status: 'missing' }
  const e = entry as Partial<BridgeEntry>
  if (
    typeof e !== 'object' ||
    typeof e.verdict !== 'string' ||
    typeof e.evaluatedAt !== 'string' ||
    typeof e.reason !== 'string'
  ) {
    return { status: 'malformed', detail: 'entry is missing required fields' }
  }
  return { status: 'ok', entry: entry as BridgeEntry }
}

/** Fail-soft whole-state read, for the writer's own debounce/liveness-fold read. `{}` on any error. */
export function readState(path: string = resolveBridgeStatePath()): BridgeState {
  const raw = readRawState<BridgeState>(path)
  return raw.ok ? raw.state : {}
}

// ---- Writer: single-flight kernel lock, atomic write ----------------------

/** A held lock: the fd and the lock file path it must still be. */
export interface BridgeLockHandle {
  fd: number
  file: string
}

export type BridgeLockResult =
  | { ok: true; handle: BridgeLockHandle }
  | { ok: false; reason: 'busy' }
  | { ok: false; reason: 'no-tool' }
  | { ok: false; reason: 'error'; detail: string }

/**
 * Acquire the single-flight probe lock. `timeoutMs` bounds how long this call
 * waits for a live holder to finish. A failure says why: `busy` (another probe
 * holds it), `no-tool` (no flock/lockf on this machine) or `error` (the tool
 * or the lock file failed). The git hook's own 60s-timeout/65s-SIGKILL wrapper
 * around the whole writer process is the outer bound.
 */
export async function acquireBridgeLock(
  timeoutMs = 65_000,
  deps?: Partial<KernelLockDeps>
): Promise<BridgeLockResult> {
  const file = resolveBridgeLockPath()
  try {
    mkdirSync(dirname(file), { recursive: true })
  } catch (err) {
    return {
      ok: false,
      reason: 'error',
      detail: `cannot create the state directory: ${(err as NodeJS.ErrnoException)?.code ?? err}`,
    }
  }
  const r = await acquireKernelLock(file, timeoutMs, deps)
  return r.ok ? { ok: true, handle: { fd: r.fd, file } } : r
}

/** Whether `handle` is still the file at its path -- call immediately before the atomic rename. */
export function bridgeLockStillHeld(handle: BridgeLockHandle): boolean {
  return kernelLockStillHeld(handle.fd, handle.file)
}

export function releaseBridgeLock(handle: BridgeLockHandle): void {
  releaseKernelLock(handle.fd)
}

/**
 * Whether a new probe should run, given the prior entry — the 24h debounce
 * on `evaluatedAt` (D1.3). Call ONLY while holding the lock: a second writer
 * queued behind the first re-reads the state under the lock and observes the
 * first's entry, so it declines rather than re-probing. A malformed/missing
 * `evaluatedAt` is treated as "needs a probe" (fail toward probing, not
 * toward silence).
 */
export function shouldProbe(
  prior: BridgeEntry | null,
  nowMs: number,
  debounceMs = DEBOUNCE_MS
): boolean {
  if (!prior) return true
  const priorMs = Date.parse(prior.evaluatedAt)
  return !Number.isFinite(priorMs) || nowMs - priorMs >= debounceMs
}

/**
 * Atomic (temp + rename) write of a single entry, preserving other keys —
 * BUT aborts without writing if `handle` is no longer the lock file at its
 * path (SMI-7368: the file was unlinked or replaced, so another process may
 * hold the new one and must not be overwritten). The identity is re-checked
 * immediately before the rename, not merely at call entry. No "keep-worst" special-casing — D1.3 withdrew that design
 * (it was unnecessary once the lock spans probe-through-write, and harmful:
 * it would latch a false degradation with no clearing rule). The first
 * successful write past the debounce window always writes what it measured,
 * including `healthy` over a prior `degraded`.
 */
export function writeEntryIfOwned(
  key: string,
  entry: BridgeEntry,
  handle: BridgeLockHandle,
  path: string = resolveBridgeStatePath()
): boolean {
  const state = readState(path)
  state[key] = entry
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp.${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`)
  if (!bridgeLockStillHeld(handle)) {
    try {
      rmSync(tmp)
    } catch {
      // best-effort cleanup of the orphaned temp file
    }
    return false
  }
  renameSync(tmp, path)
  return true
}

// ---- Liveness arm (A5.5.2, in the liveness-state.ts shape) ----------------
// Split into `ruflo-bridge-state.liveness.ts` to stay under this repo's
// <500-line-per-file convention — re-exported here so callers (and the
// writer) can import everything from this one module, matching the render
// split below. See that module's own doc comment for the full H-9 rationale.
export {
  foldLiveness,
  isValidCount,
  type BridgeLivenessFold,
} from './ruflo-bridge-state.liveness.js'

// ---- Render ----------------------------------------------------------
// Split into `ruflo-bridge-state.render.ts` to stay under this repo's
// <500-line-per-file convention — re-exported here so callers (and the
// writer) can import everything from this one module, matching the sibling
// state modules' single-entry-point shape.
export {
  PROBE_COMMAND,
  renderBridgeBanner,
  renderBridgeLivenessLine,
  renderBridgeVerdictLine,
} from './ruflo-bridge-state.render.js'

// ---- internal helpers --------------------------------------------------

function ymdLocal(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}
