/**
 * Environment parsing for the Node indexer entrypoint
 * @module scripts/indexer/parse-env
 *
 * SMI-4852: Pure function — testable in isolation. Decisions:
 *   - `CONCURRENCY_KILL_SWITCH=1` forces concurrency=1 regardless of
 *     `CONCURRENCY` (or D-3 default of 2). Hard Rule 1 (retro 2026-05-10).
 *   - Required vars throw at parse time so the entrypoint fails fast.
 *   - All numeric vars default cleanly if absent.
 */

// SMI-4870: reuse the canonical DiscoveryPhase type from the orchestrator so
// the interface and the runDiscovery call site share one source of truth.
import type { DiscoveryPhase } from './discovery-orchestrator.phase-split.ts'

/**
 * SMI-7325: what recheck does about live rows it cannot refresh (symlink, 451, 404, ...).
 *  - `off`:    old OFFSET loader, no deferral reads or writes.
 *  - `shadow`: keyset loader, classify and log every stuck row, write NO deferrals.
 *  - `apply`:  as shadow, plus record and clear deferrals.
 */
export type RecheckStuckRowMode = 'off' | 'shadow' | 'apply'

/**
 * Parse `RECHECK_STUCK_ROW_MODE`. Unset or empty means `off`: `shadow` and `apply` must be chosen
 * explicitly, so deploying the code never switches on the new loader by itself. A value that is not
 * exactly `off`, `shadow` or `apply` (after trimming whitespace; case-sensitive) also means `off`,
 * and is returned in `invalid` so the caller can warn: a typo must never reach `apply`, and `off`
 * is the mode that reads and writes nothing new. Pure (no logging) so `parseEnv` stays side-effect free.
 */
export function parseStuckRowMode(raw: string | undefined): {
  mode: RecheckStuckRowMode
  invalid: string | null
} {
  const v = (raw ?? '').trim()
  if (v === '') return { mode: 'off', invalid: null }
  if (v === 'off' || v === 'shadow' || v === 'apply') return { mode: v, invalid: null }
  return { mode: 'off', invalid: raw ?? '' }
}

export interface IndexerEnv {
  SUPABASE_URL: string
  SUPABASE_SERVICE_ROLE_KEY: string
  CRON_SLOT: number | null
  MAX_PAGES: number
  MAX_REPOS: number
  CODE_SEARCH_MAX_PAGES: number
  DRY_RUN: boolean
  RUN_TYPE: 'discovery' | 'maintenance' | 'recheck' | 'dequarantine' | 'purge'
  STALE_DAYS: number
  RECHECK_THRESHOLD_DAYS: number
  RECHECK_MAX_CANDIDATES: number
  RECHECK_BATCH: number
  RECHECK_DRY_RUN: boolean
  /** SMI-7325: see {@link RecheckStuckRowMode}. */
  RECHECK_STUCK_ROW_MODE: RecheckStuckRowMode
  /** SMI-7325: the unrecognised raw value that was coerced to `off`, else null. */
  RECHECK_STUCK_ROW_MODE_INVALID: string | null
  /**
   * SMI-5356: independent dry-run-first failsafe for the `dequarantine` run-type
   * (the SMI-5161 false-positive sweep). Defaults `true` — apply requires
   * deliberately setting it `false`. Mirrors {@link RECHECK_DRY_RUN}: the
   * workflow `dry_run` input defaults `false`, so the sweep reads its own
   * repo-var instead and can never auto-apply on a misfired dispatch.
   */
  DEQUARANTINE_DRY_RUN: boolean
  /**
   * SMI-5357: independent dry-run-first failsafe for the `purge` run-type
   * (the SMI-5167 dead-quarantine purge). Same fail-safe coercion as
   * {@link DEQUARANTINE_DRY_RUN} — apply requires an explicit canonical
   * false token; any typo or unset value stays dry-run (never auto-deletes).
   */
  PURGE_DRY_RUN: boolean
  /**
   * SMI-5357: optional cap on rows the `purge` run-type deletes per apply
   * (threads to `runPurge`'s `--limit`). Empty/unset = no cap (delete the full
   * dead set). Enables a staged first prod apply via the gated CI path — the
   * dev-box CLI is classifier-blocked, so CI is the only prod purge path.
   */
  PURGE_LIMIT?: number
  concurrency: number
  kill_switch_engaged: boolean
  /** SMI-4870: per-phase cron sub-slot (1/2/3); undefined = legacy all-phases path. */
  DISCOVERY_PHASE: DiscoveryPhase | undefined
  /**
   * SMI-5286 Wave 1b (§#2): out-of-band backfill mode. When true the discovery
   * run drops the 7-day freshness window (un-windowed scan) and skips the
   * Phase-6 stale sweep so a partial crawl can't quarantine real skills. Bare
   * name (no prefix) per the parse-env convention.
   */
  BACKFILL_MODE: boolean
  /**
   * SMI-5286 1c (C-5): when set, the backfill facet crawl is restricted to this
   * single `path:` prefix (the one-ecosystem DRY_RUN / targeted-recovery mode).
   * Empty/unset → the broad `filename:SKILL.md` query (subsumes root + subdirs).
   */
  BACKFILL_PATH_PREFIX: string | undefined
  /**
   * SMI-5286 1c: per-dispatch budget — the facet driver stops after this many
   * size (sub)ranges so a dispatch fits inside the GHA cap, writes a checkpoint,
   * and the operator re-dispatches with `resume_from=latest`.
   */
  BACKFILL_MAX_RANGES: number
  /**
   * SMI-5319 W4: minimum file size (bytes) for the backfill crawl's FRESH START.
   * When > 0, the facet driver begins at the first facet whose `hi >=
   * BACKFILL_MIN_SIZE_BYTES` instead of facet 0, skipping the low-byte noise band
   * (0-1023B facets are GitHub-tokenized stubs that admit zero real skills).
   * Default 0 = all facets. Only applied on a fresh start — RESUMES carry their
   * own facet_index from the checkpoint cursor and are unaffected.
   */
  BACKFILL_MIN_SIZE_BYTES: number
  /**
   * Per-dispatch skill cap: the facet driver stops at a clean range boundary once
   * roughly this many skills are admitted, checkpoints, and exits so the next
   * dispatch resumes. Default 0 = no cap. Distinct from the per-repo cap
   * BACKFILL_MAX_SKILLS_PER_REPO.
   */
  BACKFILL_MAX_SKILLS_PER_DISPATCH: number
  /**
   * SMI-5448: per-dispatch wall-clock budget in MINUTES for the backfill facet
   * crawl. When > 0, the crawl checkpoints and exits at a clean boundary once
   * elapsed >= this budget, converting a GHA-timeout rollback into forward
   * progress. Default 280 (safely below the 330-min GHA job timeout). 0 =
   * disabled. Only consumed in BACKFILL_MODE; the cron never builds the plan.
   */
  BACKFILL_MAX_ELAPSED_MINUTES: number
  /**
   * SMI-5321: opt-in fetch-with-truncation floor. When true, a saturated
   * unbisectable size-facet leaf (>=1000 identical-byte-size SKILL.md files)
   * is FETCHED (first up-to-1000 results admitted) rather than silently skipped.
   * The leaf is still recorded truncated=true for observability. Default false
   * preserves the current skip-only behavior byte-for-byte.
   */
  BACKFILL_ACCEPT_TRUNCATION: boolean
  /**
   * SMI-6246: code-enforced ceiling on continuous `indexer_lock` hold per
   * backfill chunk, independent of {@link BACKFILL_MAX_ELAPSED_MINUTES}'s own
   * `0 = disabled` sentinel — see {@link normalizeYieldMinutes}. Always a
   * finite value in `[1, 45]`; never lets the effective elapsed budget resolve
   * to the "unbounded" sentinel that reopens the SMI-6246 starvation bug.
   */
  BACKFILL_LOCK_YIELD_MINUTES: number
}

function getRequired(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`Missing required environment variable: ${name}`)
  return v
}

function getInt(name: string, defaultValue: number): number {
  const raw = process.env[name]
  if (raw == null || raw === '') return defaultValue
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid integer for ${name}: ${raw}`)
  }
  return parsed
}

function getBool(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name]
  if (raw == null || raw === '') return defaultValue
  return raw === '1' || raw === 'true' || raw === 'True' || raw === 'TRUE'
}

/**
 * SMI-6246: NaN-safe normalization for `BACKFILL_LOCK_YIELD_MINUTES`. Deliberately
 * NOT a `Math.min`/`Math.max` clamp — that propagates `NaN` silently (`Math.min(NaN, 45)
 * === NaN`), which would fall through to the same "unbounded" sentinel this constant
 * exists to close off. Any non-finite or out-of-range input falls back to the default
 * instead of clamping toward a boundary.
 */
export function normalizeYieldMinutes(raw: number, defaultValue = 10): number {
  return Number.isFinite(raw) && raw >= 1 && raw <= 45 ? raw : defaultValue
}

export function parseEnv(env: NodeJS.ProcessEnv = process.env): IndexerEnv {
  const prev = process.env
  // Allow injection-of-env for tests; restore after read.
  if (env !== process.env) {
    process.env = env as NodeJS.ProcessEnv
  }
  try {
    const SUPABASE_URL = getRequired('SUPABASE_URL')
    const SUPABASE_SERVICE_ROLE_KEY = getRequired('SUPABASE_SERVICE_ROLE_KEY')
    const cronRaw = process.env.CRON_SLOT
    const CRON_SLOT =
      cronRaw == null || cronRaw === ''
        ? null
        : (() => {
            const parsed = Number(cronRaw)
            if (!Number.isFinite(parsed)) {
              throw new Error(`Invalid CRON_SLOT: ${cronRaw}`)
            }
            return parsed
          })()

    // SMI-5286 Wave 1b: backfill mode (bare name; default off). Parsed before the
    // caps so 1c (§#3, C-5) can raise their DEFAULTS in backfill mode while the
    // cron defaults stay untouched. (The backfill workflow also sets the caps
    // explicitly; these defaults are the safety net if it doesn't.)
    const BACKFILL_MODE = getBool('BACKFILL_MODE', false)
    const MAX_PAGES = getInt('MAX_PAGES', BACKFILL_MODE ? 10 : 5)
    const MAX_REPOS = getInt('MAX_REPOS', BACKFILL_MODE ? 500 : 100)
    const CODE_SEARCH_MAX_PAGES = getInt('CODE_SEARCH_MAX_PAGES', BACKFILL_MODE ? 10 : 1)
    const DRY_RUN = getBool('DRY_RUN', false)
    const RUN_TYPE_RAW = process.env.RUN_TYPE ?? 'discovery'
    if (
      RUN_TYPE_RAW !== 'discovery' &&
      RUN_TYPE_RAW !== 'maintenance' &&
      RUN_TYPE_RAW !== 'recheck' &&
      RUN_TYPE_RAW !== 'dequarantine' &&
      RUN_TYPE_RAW !== 'purge'
    ) {
      throw new Error(
        `Invalid RUN_TYPE: ${RUN_TYPE_RAW} (expected discovery|maintenance|recheck|dequarantine|purge)`
      )
    }
    const RUN_TYPE = RUN_TYPE_RAW
    // SMI-5356 (M-2): `dequarantine` has no stale window — use a 0 sentinel so it
    // never emits a misleading 30-day default (the branch never reads STALE_DAYS).
    // SMI-5357: same 0 sentinel for `purge` (no stale window concept).
    const STALE_DAYS = getInt(
      'STALE_DAYS',
      RUN_TYPE === 'maintenance' ? 7 : RUN_TYPE === 'dequarantine' || RUN_TYPE === 'purge' ? 0 : 30
    )

    // SMI-5166: recheck run-type configuration.
    // Defaults: threshold=5d, max candidates=2000, batch=5, dry-run=true.
    // RECHECK_DRY_RUN defaults true so a scheduled cron (which has no workflow
    // dry_run input) lands in dry-run on first fire (SMI-5166 E6). Clamping is
    // done downstream in runRecheck, mirroring how STALE_DAYS is parsed here.
    const RECHECK_THRESHOLD_DAYS = getInt('RECHECK_THRESHOLD_DAYS', 5)
    const RECHECK_MAX_CANDIDATES = getInt('RECHECK_MAX_CANDIDATES', 2000)
    const RECHECK_BATCH = getInt('RECHECK_BATCH', 5)
    const RECHECK_DRY_RUN = getBool('RECHECK_DRY_RUN', true)
    // SMI-7325: stuck-row handling gate (unset = off, unknown = off).
    const stuck = parseStuckRowMode(process.env.RECHECK_STUCK_ROW_MODE)

    // SMI-5356: dequarantine-sweep dry-run gate (run-step gate is
    // `apply = !DEQUARANTINE_DRY_RUN`, independent of DRY_RUN). Defaults true.
    // HARDENED beyond getBool/RECHECK_DRY_RUN (opus-review M-1): because a false
    // value flips the live prod `quarantined` column, apply requires an EXPLICIT
    // canonical false token — any unset / whitespace / typo (`yes`, `on`,
    // `True `) stays dry-run. getBool's "non-true ⇒ false" bias is backwards for
    // a prod-mutating failsafe, so we don't use it here.
    const DEQUARANTINE_DRY_RUN = !['0', 'false', 'False', 'FALSE'].includes(
      (process.env.DEQUARANTINE_DRY_RUN ?? '').trim()
    )

    // SMI-5357: purge dry-run gate (`apply = !PURGE_DRY_RUN`). Same fail-safe
    // coercion as DEQUARANTINE_DRY_RUN — purge is destructive (permanent DELETE),
    // so any unset / whitespace / typo stays dry-run. Defaults true.
    const PURGE_DRY_RUN = !['0', 'false', 'False', 'FALSE'].includes(
      (process.env.PURGE_DRY_RUN ?? '').trim()
    )

    // SMI-5357: optional purge row cap. Empty/unset => undefined (no cap); else a
    // positive integer (staged apply). Invalid values hard-error (fail-loud).
    const purgeLimitRaw = (process.env.PURGE_LIMIT ?? '').trim()
    let PURGE_LIMIT: number | undefined
    if (purgeLimitRaw !== '') {
      const n = Number.parseInt(purgeLimitRaw, 10)
      if (!Number.isFinite(n) || n < 1) {
        throw new Error(
          `Invalid PURGE_LIMIT: "${purgeLimitRaw}" (expected a positive integer or empty)`
        )
      }
      PURGE_LIMIT = n
    }

    // SMI-4870: parse DISCOVERY_PHASE — empty/unset → undefined; '1'/'2'/'3' →
    // numeric literal; any other non-empty value → hard error (mirrors RUN_TYPE
    // validation style above).
    const discoveryPhaseRaw = process.env.DISCOVERY_PHASE
    let DISCOVERY_PHASE: DiscoveryPhase | undefined
    if (discoveryPhaseRaw != null && discoveryPhaseRaw !== '') {
      if (discoveryPhaseRaw !== '1' && discoveryPhaseRaw !== '2' && discoveryPhaseRaw !== '3') {
        throw new Error(`Invalid DISCOVERY_PHASE: ${discoveryPhaseRaw} (expected 1|2|3)`)
      }
      DISCOVERY_PHASE = Number(discoveryPhaseRaw) as DiscoveryPhase
    }

    // SMI-5286 1c: single-prefix restriction for the backfill facet crawl. Empty
    // string → undefined (the broad query). BACKFILL_MAX_RANGES = per-dispatch
    // (sub)range budget so a run fits the GHA cap (default 150).
    const backfillPathPrefixRaw = process.env.BACKFILL_PATH_PREFIX
    const BACKFILL_PATH_PREFIX =
      backfillPathPrefixRaw == null || backfillPathPrefixRaw === ''
        ? undefined
        : backfillPathPrefixRaw
    const BACKFILL_MAX_RANGES = getInt('BACKFILL_MAX_RANGES', 150)
    // SMI-5319 W4: fresh-start facet skip — skip the 0-1023B noise band on a
    // cold-start dispatch. Default 0 = all facets (no skip). Only applied on the
    // fresh-start path; RESUMES carry their own facet_index from the checkpoint
    // cursor and are unaffected.
    const BACKFILL_MIN_SIZE_BYTES = getInt('BACKFILL_MIN_SIZE_BYTES', 0)
    // Per-dispatch skill cap: stop the crawl at a clean range boundary once
    // roughly this many skills are admitted, checkpoint, and exit. Default 0 = no
    // cap. Distinct from the per-repo cap BACKFILL_MAX_SKILLS_PER_REPO.
    // Clamp to >= 0: a negative value would be truthy in the cap guard and trip
    // the per-dispatch break immediately (exit after the first range, 0 skills).
    const BACKFILL_MAX_SKILLS_PER_DISPATCH = Math.max(
      0,
      getInt('BACKFILL_MAX_SKILLS_PER_DISPATCH', 0)
    )
    // SMI-5448: per-dispatch wall-clock budget in minutes. Default 280 (safely
    // below the 330-min GHA job timeout). run.ts converts >0 to ms; 0 = disabled.
    // Only consumed in BACKFILL_MODE (the cron never builds backfillFacetPlan).
    const BACKFILL_MAX_ELAPSED_MINUTES = getInt('BACKFILL_MAX_ELAPSED_MINUTES', 280)
    // SMI-5321: opt-in fetch-with-truncation floor for saturated unbisectable
    // leaves. Default false — absent or anything other than "true" => false.
    const BACKFILL_ACCEPT_TRUNCATION = getBool('BACKFILL_ACCEPT_TRUNCATION', false)
    // SMI-6246: code-enforced per-chunk lock-hold ceiling. Deliberately parsed
    // with Number() + normalizeYieldMinutes rather than getInt() — getInt()
    // THROWS on a non-finite value, but this constant must instead fall back
    // to its default on any invalid input (NaN, Infinity, fractional, 0,
    // negative, out-of-range), never throw and never propagate NaN.
    const backfillLockYieldRaw = process.env.BACKFILL_LOCK_YIELD_MINUTES
    const BACKFILL_LOCK_YIELD_MINUTES = normalizeYieldMinutes(
      backfillLockYieldRaw == null || backfillLockYieldRaw === ''
        ? 10
        : Number(backfillLockYieldRaw)
    )

    // Concurrency: kill-switch (env=1) forces 1, else CONCURRENCY env or D-3 default of 2.
    const kill_switch_engaged = getBool('CONCURRENCY_KILL_SWITCH', false)
    const concurrencyRequest = getInt('CONCURRENCY', 2)
    const concurrency = kill_switch_engaged ? 1 : Math.max(1, concurrencyRequest)

    return {
      SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY,
      CRON_SLOT,
      MAX_PAGES,
      MAX_REPOS,
      CODE_SEARCH_MAX_PAGES,
      DRY_RUN,
      RUN_TYPE,
      STALE_DAYS,
      RECHECK_THRESHOLD_DAYS,
      RECHECK_MAX_CANDIDATES,
      RECHECK_BATCH,
      RECHECK_DRY_RUN,
      RECHECK_STUCK_ROW_MODE: stuck.mode,
      RECHECK_STUCK_ROW_MODE_INVALID: stuck.invalid,
      DEQUARANTINE_DRY_RUN,
      PURGE_DRY_RUN,
      PURGE_LIMIT,
      concurrency,
      kill_switch_engaged,
      DISCOVERY_PHASE,
      BACKFILL_MODE,
      BACKFILL_PATH_PREFIX,
      BACKFILL_MAX_RANGES,
      BACKFILL_MIN_SIZE_BYTES,
      BACKFILL_MAX_SKILLS_PER_DISPATCH,
      BACKFILL_MAX_ELAPSED_MINUTES,
      BACKFILL_ACCEPT_TRUNCATION,
      BACKFILL_LOCK_YIELD_MINUTES,
    }
  } finally {
    process.env = prev
  }
}
