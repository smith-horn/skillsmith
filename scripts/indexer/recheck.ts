#!/usr/bin/env tsx
/**
 * SMI-5166: Durable indexer stale-recheck.
 *
 * THE 7-DAY REALITY
 * -----------------
 * Daily maintenance reconcile (Phase 6, `reconcileStaleSkills`) quarantines any
 * skill whose `last_seen_at` is older than 7 days. `last_seen_at` is written by
 * several paths — discovery's full upsert (new/changed skills), the 12h-gated
 * post-batch touch (unchanged; SMI-5491), auto-unquarantine, this recheck's own
 * CAS touch, dequarantine, and refresh-metadata — but every path except this
 * recheck reaches a skill only when its repo surfaces in discovery or a related
 * lifecycle event. A live-but-undiscovered GitHub skill (the repo still exists
 * and SKILL.md still passes the scanner, but the repo no longer surfaces in any
 * discovery query) therefore, absent this recheck, has NO writer of
 * `last_seen_at` reaching it — it ages past 7 days and slides into permanent
 * stale quarantine, never to return.
 *
 * THE FIX — TWO MECHANISMS
 * ------------------------
 * This recurring "recheck" re-fetches candidates by their STORED `repo_url`
 * (no discovery query needed) and:
 *
 *   1. PREVENTION (the hard-deadline cohort): for LIVE rows
 *      (`quarantined = false`) whose `last_seen_at` has crossed a recheck
 *      threshold (< 7 days, see THRESHOLD_MAX) but which still pass the scanner,
 *      it CAS-refreshes `last_seen_at` BEFORE the 7-day maintenance gate fires.
 *      This keeps live undiscovered skills out of quarantine in the first place.
 *
 *   2. SELF-HEAL: for rows ALREADY in stale quarantine
 *      (`quarantined = true`, reason null/'stale') whose repo is still live and
 *      whose SKILL.md still passes, it CAS-clears the quarantine.
 *
 * Per-row logic is delegated entirely to `processRow` (revalidate-stale-
 * quarantines.ts), which already handles BOTH cohorts: a `quarantined === false`
 * clean row returns `'live-touched'`, a `quarantined === true` clean row returns
 * `'cleared'`. We do NOT reimplement fetch/scan/CAS here.
 *
 * TWO-PASS PRIORITY (under cap saturation)
 * ----------------------------------------
 * Candidates are loaded in two passes inside a single cap. Pass 1 (prevention)
 * is served first because it is the hard-deadline cohort: a row missed in pass 1
 * crosses the 7-day gate and falls INTO quarantine, which would then need
 * pass-2 self-heal next run — a positive-feedback loop where self-heal backlog
 * grows because prevention was starved. Pass 2 (self-heal) only consumes the cap
 * remaining after pass 1, so prevention can never be crowded out by self-heal.
 *
 * Both passes order by `last_seen_at` ASC: the oldest rows are closest to the
 * 7-day gate (prevention) or have been quarantined longest (self-heal), so they
 * are the most urgent and are served first under cap pressure.
 *
 * AUDIT
 * -----
 * Writes ONE `indexer:run` audit row per run (event_type load-bearing across
 * v_indexer_health / ops-report; `metadata.run_type = 'recheck'` distinguishes
 * it) carrying a `metadata.recheck` counters object. The AUTHORITATIVE
 * fetch-health signal is `recheck.fetch_error_rate` — recheck does not thread
 * rate-limit telemetry through `fetchSkillMd` in v1, so the `metadata.meta`
 * rate-limit fields are zero.
 *
 * STUCK ROWS (SMI-7325)
 * ---------------------
 * A live row whose SKILL.md cannot be refreshed (symlink, 451, 404, ...) used to be
 * re-selected at the head of the oldest-first queue every run. `RECHECK_STUCK_ROW_MODE`
 * (off | shadow | apply, unset = shadow) gates the fix: pass 1 pages by a (last_seen_at, id)
 * keyset that skips rows with an active deferral, every stuck row is logged as a
 * `recheck_row` line, and in `apply` the deferrals are written once, from a `finally`.
 * Nothing here quarantines a row: a deferral only stops re-fetching it.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { buildGitHubHeaders } from './_shared/github-auth.ts'
import {
  newRateLimitTelemetry,
  summarizeRateLimitTelemetry,
  type RateLimitTelemetry,
} from './_shared/rate-limit.ts'
import { writeIndexerAuditLog } from './indexer-audit-log.ts'
import type { RecheckAuditCounters } from './indexer-audit-log.ts'
import { processRow, type StaleQuarantinedRow } from './revalidate-stale-quarantines.ts'
import { fetchTyposquatReferenceSetSafe } from './typosquat-reference.ts'
import {
  getRecheckMaxSiblingClears,
  loadPass3Candidates,
  loadPass1Keyset,
  countDeferredExcludedSafe,
  buildRecheckResult,
  zeroCounters,
  recheckAuditZeroFills,
  pageCandidates,
  isSiblingQuarantineRow,
  type RecheckResult,
} from './recheck.helpers.ts'
import { newTally, tallyRecheckOutcome, deferralFor, recheckRowLog } from './recheck.outcomes.ts'
import { DeferralBuffer } from './recheck.deferrals.ts'
import type { RecheckStuckRowMode } from './parse-env.ts'
// Re-export so existing callers (run.ts) importing from recheck.ts still resolve.
export type { RecheckResult }

// ---------------------------------------------------------------------------
// Constants (clamps, E7)
// ---------------------------------------------------------------------------

/** Recheck threshold MUST stay strictly below the 7-day maintenance gate so a
 *  prevention touch lands before the row would be quarantined. */
const THRESHOLD_MIN = 1
const THRESHOLD_MAX = 6
const BATCH_MIN = 1
const BATCH_MAX = 10
const CAP_MIN = 1
const CAP_MAX = 5000
/** Mirror of MAX_FETCH_ERROR_RATE in revalidate-stale-quarantines.ts: above
 *  this fraction the run is throttled and its last_seen_at touches are
 *  unreliable — a PREVENTION OUTAGE, not a quiet 0-cleared run. */
const MAX_FETCH_ERROR_RATE = 0.1

const clamp = (n: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, Math.trunc(n)))

// ---------------------------------------------------------------------------
// Candidate loading (three-pass preventive-priority)
// ---------------------------------------------------------------------------

/**
 * Load recheck candidates with three-pass preventive priority inside a single cap.
 *
 * PASS 1 (prevention): `quarantined = false` AND `last_seen_at < cutoff` AND
 * GitHub repo_url — the hard-deadline cohort. Served first (see file header):
 * under cap saturation, prevention must not be starved by self-heal, or a
 * positive-feedback loop forms (missed prevention → falls into quarantine →
 * grows the self-heal backlog).
 *
 * PASS 2 (self-heal), ONLY if cap remains: `quarantined = true` AND
 * (reason null OR 'stale') AND `last_seen_at < cutoff` AND GitHub repo_url.
 *
 * PASS 3 (sibling-quarantined cohort, SMI-5445), ONLY if cap remains after
 * PASS 1+2: calls the DB-side RPC `get_recheck_sibling_candidates` which
 * filters on `jsonb_path_exists(security_findings, '$[*].filePath ? (@ != null && @ != "")')`.
 * Dedup by id across passes (M1) — a row can match both PASS 2 (reason null) and
 * PASS 3 (filePath) if it has both conditions; it is served only once (PASS 2 wins
 * position/priority, PASS 3 adds the rest).
 *
 * Both PASS 1+2 order by `last_seen_at` ASC — oldest rows are closest to the
 * 7-day gate (pass 1) or quarantined longest (pass 2), so most urgent first.
 *
 * SMI-7325: `keyset: true` loads PASS 1 through `recheck_pass1_page` (keyset cursor, skips
 * rows with an active deferral) instead of OFFSET paging; `stats.dupRows` reports its
 * de-dup canary. PASS 2 and 3 are unchanged (starved, out of scope).
 */
export async function loadRecheckCandidates(
  db: SupabaseClient,
  opts: {
    thresholdDays: number
    cap: number
    keyset?: boolean
    stats?: { dupRows: number; stalled?: boolean }
  }
): Promise<StaleQuarantinedRow[]> {
  const cutoff = new Date(Date.now() - opts.thresholdDays * 86_400_000).toISOString()

  // PASS 1 — prevention (live, aging, not yet quarantined).
  let pass1: StaleQuarantinedRow[]
  if (opts.keyset) {
    const loaded = await loadPass1Keyset(db, cutoff, opts.cap)
    pass1 = loaded.rows
    if (opts.stats) {
      opts.stats.dupRows = loaded.dupRows
      opts.stats.stalled = loaded.stalled
    }
  } else {
    pass1 = await pageCandidates(db, 'pass1-prevention', opts.cap, (q) =>
      q
        .eq('quarantined', false)
        .lt('last_seen_at', cutoff)
        .ilike('repo_url', 'https://github.com/%')
    )
  }

  // PASS 2 — self-heal, only if cap remains after prevention.
  const remaining2 = opts.cap - pass1.length
  if (remaining2 <= 0) return pass1

  const pass2 = await pageCandidates(db, 'pass2-selfheal', remaining2, (q) =>
    q
      .eq('quarantined', true)
      .or('quarantine_reason.is.null,quarantine_reason.eq.stale')
      .lt('last_seen_at', cutoff)
      .ilike('repo_url', 'https://github.com/%')
  )

  // PASS 3 (SMI-5445 H1): sibling-quarantined rows, only if cap remains after PASS 1+2.
  // Uses the DB-side RPC predicate to avoid the starvation-correctness bug of the
  // naive in-code post-filter (see plan §3 for the starvation analysis).
  const remaining3 = opts.cap - pass1.length - pass2.length
  if (remaining3 <= 0) return pass1.concat(pass2)

  // SMI-5445 M1: dedup by id — a row that matches both PASS 2 and PASS 3
  // (reason null AND filePath != null) must not appear twice.
  const seen = new Set([...pass1, ...pass2].map((r) => r.id))

  let pass3: StaleQuarantinedRow[] = []
  try {
    const rawPass3 = await loadPass3Candidates(db, cutoff, remaining3)
    pass3 = rawPass3.filter((r) => !seen.has(r.id))
  } catch (err) {
    // PASS 3 failure is non-fatal: log and continue with PASS 1+2 results.
    // The sibling cohort will be retried on the next cron run.
    console.warn(
      `[recheck] PASS 3 RPC failed — sibling-quarantined candidates not loaded this run: ${err instanceof Error ? err.message : String(err)}`
    )
  }

  return [...pass1, ...pass2, ...pass3]
}

// ---------------------------------------------------------------------------
// Killswitch (P3)
// ---------------------------------------------------------------------------

/**
 * `RECHECK_ENABLED` defaults to ENABLED (absent/'1'/'true'/'True'/'TRUE'). Only
 * an explicit disable value turns the recheck off — a deploy that forgets to set
 * the var still runs the recheck (prevention is the safer default).
 */
function recheckEnabled(): boolean {
  const raw = process.env.RECHECK_ENABLED
  if (raw === undefined) return true
  const v = raw.trim().toLowerCase()
  return v === '' || v === '1' || v === 'true'
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/** Run the durable stale-recheck: prevention + self-heal, one audit row. */
export async function runRecheck(opts: {
  supabase: SupabaseClient
  requestId: string
  apply: boolean
  thresholdDays: number
  cap: number
  batch: number
  telemetry?: RateLimitTelemetry
  /** SMI-7325: unset means `off` here (the env parser's unset-means-shadow applies upstream). */
  stuckRowMode?: RecheckStuckRowMode
  /** SMI-7325: an unrecognised RECHECK_STUCK_ROW_MODE that was coerced to `off`. */
  stuckRowModeInvalid?: string | null
}): Promise<RecheckResult> {
  const { supabase, requestId, apply } = opts
  const mode: RecheckStuckRowMode = opts.stuckRowMode ?? 'off'
  // Deferrals are written only in `apply` AND when the run itself is live (RECHECK_DRY_RUN=false).
  const writeDeferrals = mode === 'apply' && apply
  if (opts.stuckRowModeInvalid != null) {
    console.warn(
      `[recheck] unrecognised RECHECK_STUCK_ROW_MODE ${JSON.stringify(opts.stuckRowModeInvalid)} — treating as off`
    )
  }

  // (a) KILLSWITCH — write one audit row, log, and bail before any fetch.
  if (!recheckEnabled()) {
    const counters = zeroCounters(true)
    await writeIndexerAuditLog(supabase, 'success', {
      requestId,
      runType: 'recheck',
      dryRun: !apply,
      ...recheckAuditZeroFills(),
      recheck: counters,
      meta: {
        request_id: requestId,
        run_type: 'recheck',
        ...summarizeRateLimitTelemetry(opts.telemetry ?? newRateLimitTelemetry()),
        concurrency: 1,
        kill_switch_engaged: true,
        topics: [],
        cron_slot: null,
        rotation_source: 'fallback',
        tree_hash_cache_hits: 0,
        tree_hash_cache_misses: 0,
      },
    })
    console.log(JSON.stringify({ event: 'recheck_skipped_killswitch', request_id: requestId }))
    return buildRecheckResult(counters, !apply, true, [])
  }

  // (b) Clamp inputs; warn on any clamp so operators notice an out-of-range arg.
  const thresholdDays = clamp(opts.thresholdDays, THRESHOLD_MIN, THRESHOLD_MAX)
  const cap = clamp(opts.cap, CAP_MIN, CAP_MAX)
  const batch = clamp(opts.batch, BATCH_MIN, BATCH_MAX)
  if (thresholdDays !== opts.thresholdDays)
    console.warn(`[recheck] thresholdDays clamped ${opts.thresholdDays} -> ${thresholdDays}`)
  if (cap !== opts.cap) console.warn(`[recheck] cap clamped ${opts.cap} -> ${cap}`)
  if (batch !== opts.batch) console.warn(`[recheck] batch clamped ${opts.batch} -> ${batch}`)

  // (c) Build GitHub headers; (d) load candidates (three-pass preventive priority).
  const headers = await buildGitHubHeaders()
  const loadStats: { dupRows: number; stalled?: boolean } = { dupRows: 0 }
  const rows = await loadRecheckCandidates(supabase, {
    thresholdDays,
    cap,
    keyset: mode !== 'off',
    stats: loadStats,
  })

  // SMI-6033 Wave 1 (Gap 7): ONE reference-set query for the whole recheck run
  // (it is a DB query — never per row), threaded into processRow so the sibling
  // rescan's merged score is computed over the same evidence set the discovery
  // path's quarantine merge uses. Fail-soft — see the helper's doc comment.
  const typosquatReferenceNames = await fetchTyposquatReferenceSetSafe(supabase, 'recheck run')

  // SMI-5445 M3: per-pass candidate counts. PASS 1 = quarantined=false rows;
  // PASS 2 = quarantined=true, reason null/'stale'; PASS 3 = sibling-quarantined.
  // We infer counts from the row shape because loadRecheckCandidates returns a flat
  // merged list. PASS 3 rows are identified by the SINGLE canonical predicate
  // isSiblingQuarantineRow — the same predicate pass3_sibling_recovered uses below,
  // so the two counters can never diverge (SMI-5445 C2-low reconciliation).
  const pass1Count = rows.filter((r) => r.quarantined === false).length
  const pass3Count = rows.filter(isSiblingQuarantineRow).length
  const pass2Count = rows.length - pass1Count - pass3Count

  // SMI-5445 C2: per-run sibling-clear cap. Once this many sibling-quarantine
  // clears have occurred in this run, further sibling-recovered outcomes are
  // deferred to the next cycle (outcome: 'deferred-cap').
  const maxSiblingClears = getRecheckMaxSiblingClears()
  // SPIKE_THRESHOLD: if more than half the cap is consumed in one run, emit a WARN.
  // Operators should investigate unusual auto-clear bursts.
  const siblingClearSpikeThreshold = Math.max(1, Math.floor(maxSiblingClears / 2))

  // SMI-5445 C2: mutable clear budget threaded into processRow so the cap is
  // enforced BEFORE the DB write, not post-hoc. processRow checks-then-decrements
  // synchronously before any DB await, which is race-free in Node.js even under Promise.all.
  const clearBudget = { remaining: maxSiblingClears }
  // SMI-5436 Wave 2: sibling gate counter preserved for audit log schema compatibility.
  // Always 0 post-SMI-5437 (gate removed — sibling re-scan now runs inside processRow).
  const siblingGateSkipped = 0
  const tally = newTally()
  if (loadStats.stalled) tally.errors++ // a stalled keyset cursor truncated the candidate list: partial run
  const buffer = new DeferralBuffer()
  let processed = 0
  let flushStats = { written: 0, persistent: 0, skippedThrottled: 0, cleared: 0, errors: 0 }
  const excluded =
    mode === 'off'
      ? { count: 0, failed: false }
      : await countDeferredExcludedSafe(supabase, thresholdDays)
  if (excluded.failed) tally.errors++ // visible as a partial run: the RPC is missing or failing

  // (e) Tally per-row outcomes in batches (polite GitHub concurrency). The deferral buffer is
  // flushed in `finally` so a throw (or a Wave 2 budget/deadline stop) still records what the
  // run learned (SMI-7325 R3-16).
  try {
    for (let i = 0; i < rows.length; i += batch) {
      const slice = rows.slice(i, i + batch)
      // SMI-5437: all rows pass to processRow (sibling re-scan runs inside it); SMI-5445 C2:
      // clearBudget is shared so the cap is enforced at the source.
      const results = await Promise.all(
        slice.map((r) =>
          processRow(
            r,
            headers,
            apply,
            supabase,
            opts.telemetry ?? newRateLimitTelemetry(),
            clearBudget,
            typosquatReferenceNames,
            mode !== 'off' // SMI-7325: no no-op retag UPDATE for live rows
          )
        )
      )
      for (const r of results) {
        processed++
        tallyRecheckOutcome(tally, r)
        if (mode === 'off') continue
        const line = recheckRowLog(r, writeDeferrals)
        if (line) console.log(JSON.stringify(line))
        const deferral = deferralFor(r)
        if (deferral) buffer.add(deferral)
        else if (r.outcome === 'live-touched' && r.row.quarantined === false) buffer.touch(r.row.id)
      }
    }
  } finally {
    if (writeDeferrals) {
      const rate = processed > 0 ? tally.fetchErrors / processed : 0
      flushStats = await buffer.flush(supabase, { throttled: rate > MAX_FETCH_ERROR_RATE })
    }
  }

  // SMI-5445 C2: spike alert — an abnormal auto-clear wave should be investigated.
  if (tally.siblingRecovered > siblingClearSpikeThreshold) {
    console.warn(
      `[recheck] SPIKE ALERT: ${tally.siblingRecovered} sibling-quarantine clears in a single run ` +
        `(threshold ${siblingClearSpikeThreshold}). Investigate for evidence-scrubbing or ` +
        `unusual fixture state. Run: sibling_recovered=${tally.siblingRecovered}, ` +
        `deferredCap=${tally.deferredCap}`
    )
  }

  // (f) Derive run-level signals.
  const total = rows.length
  const fetchErrorRate = total > 0 ? tally.fetchErrors / total : 0
  const capSaturated = rows.length >= cap

  // (g) Assemble the recheck counters (killswitch off on a live run).
  const counters: RecheckAuditCounters = {
    candidate_count: total,
    live_touched: tally.liveTouched,
    cleared: tally.cleared,
    kept_security: tally.keptSecurity,
    requarantined: tally.requarantined,
    repo_gone: tally.repoGone,
    parse_failed: tally.parseFailed,
    fetch_error: tally.fetchErrors,
    cas_skipped: tally.casSkipped,
    errors: tally.errors,
    sibling_gate_skipped: siblingGateSkipped,
    // SMI-5437 Wave 2: sibling re-scan outcome counters. Additive with cleared/requarantined.
    sibling_requarantined: tally.siblingRequarantined,
    sibling_recovered: tally.siblingRecovered,
    fetch_error_rate: fetchErrorRate,
    cap_saturated: capSaturated,
    killswitch_engaged: false,
    // SMI-5445 M3: per-pass candidate counts for dashboard disambiguation.
    pass1_count: pass1Count,
    pass2_count: pass2Count,
    pass3_count: pass3Count,
    pass3_sibling_recovered: tally.pass3SiblingRecovered,
    // SMI-5445 C2: deferred-cap count (rows that hit the per-run sibling-clear cap).
    deferred_cap: tally.deferredCap,
    // SMI-6020 (design §3.3.6): rows whose scan hit the multiline iteration ceiling.
    scan_incomplete: tally.scanIncomplete,
    // SMI-7325: stuck-row classification (counted in every mode) and deferral bookkeeping.
    unreadable: tally.unreadable,
    unavailable: tally.unavailable,
    not_found_live: tally.notFoundLive,
    unparseable_live: tally.unparseableLive,
    deferred_written: flushStats.written,
    deferred_excluded: excluded.count,
    deferral_writes_skipped_throttled: flushStats.skippedThrottled,
    deferral_flush_errors: flushStats.errors,
    dup_rows: loadStats.dupRows,
    stuck_mode: mode,
  }

  // (h) Classify the audit result; a throttled recheck is a prevention OUTAGE.
  const throttled = fetchErrorRate > MAX_FETCH_ERROR_RATE
  // A failed deferral write is a partial run: the rows will be re-fetched next run, and nothing else says so.
  const eventResult: 'success' | 'partial' =
    tally.errors > 0 || flushStats.errors > 0 || throttled ? 'partial' : 'success'
  if (throttled) {
    console.warn(
      `[recheck] ${tally.fetchErrors}/${total} rows hit transient fetch errors ` +
        `(> ${MAX_FETCH_ERROR_RATE * 100}%). This is a PREVENTION OUTAGE: the ` +
        `last_seen_at touches are unreliable, materially different from a quiet ` +
        `0-cleared run. Re-run when GitHub is not rate-limiting.`
    )
  }

  // (i) Write the single audit row. NOTE: the AuditLogMeta rate-limit fields are
  // zero — recheck does not thread telemetry through fetchSkillMd in v1; the
  // AUTHORITATIVE fetch-health signal is `recheck.fetch_error_rate` in metadata.
  await writeIndexerAuditLog(supabase, eventResult, {
    requestId,
    runType: 'recheck',
    dryRun: !apply,
    ...recheckAuditZeroFills(),
    recheck: counters,
    meta: {
      request_id: requestId,
      run_type: 'recheck',
      ...summarizeRateLimitTelemetry(opts.telemetry ?? newRateLimitTelemetry()),
      concurrency: 1,
      kill_switch_engaged: false,
      topics: [],
      cron_slot: null,
      rotation_source: 'fallback',
      tree_hash_cache_hits: 0,
      tree_hash_cache_misses: 0,
    },
  })

  // (j) Structured summary line + return.
  console.log(
    JSON.stringify({
      event: 'recheck_complete',
      request_id: requestId,
      dry_run: !apply,
      event_result: eventResult,
      ...counters,
    })
  )

  return buildRecheckResult(counters, !apply, false, [])
}
