/**
 * Per-phase discovery split helpers (SMI-4870)
 * @module scripts/indexer/discovery-orchestrator.phase-split
 *
 * SMI-4870 Wave 2: the single discovery cron is split into 3 hourly per-phase
 * sub-slots so the GitHub-API burst is redistributed. Each sub-slot is a
 * separate Node process running ONE phase (`discoveryPhase` 1/2/3). This
 * module owns the bits of `runDiscovery` that change shape when running a
 * sub-slot — kept out of `discovery-orchestrator.ts` so that file stays
 * under its < 350 LOC budget.
 *
 * Invariant: when `discoveryPhase` is unset (`workflow_dispatch` / maintenance
 * path) none of these helpers run — `runDiscovery` keeps its byte-identical
 * 7-phase-in-sequence behaviour over the shared in-memory accumulators.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { summarizeRateLimitTelemetry, type RateLimitTelemetry } from './_shared/rate-limit.ts'
import { writeIndexerAuditLog } from './indexer-runners.ts'
import type { ScoreDistribution, runUpsertPhase } from './indexer-runners.ts'
import { emptyBlockReport } from './indexer-runners.batch.ts'
import type { RotationSource } from './topic-rotation.ts'
import {
  reconcileStaleSkills,
  resolveStaleThresholdDays,
  DISCOVERY_STALE_DEFAULT_DAYS,
  ZERO_STALE_VERIFICATION,
  type StaleVerificationCounters,
} from './stale-reconciliation.ts'
import { notifyBulkQuarantine } from './_shared/notification.ts'
import type { IndexerResult } from './indexer-types.ts'

/**
 * SMI-7113: copy Phase 4's counters (and the upstream-block report) onto the run result.
 * Extracted from `runDiscovery`, which sits at its line gate; every `upsert_*` field is
 * copied explicitly so a new one cannot be dropped silently (the alert keys on them).
 */
export function applyUpsertResult(
  result: IndexerResult,
  u: Awaited<ReturnType<typeof runUpsertPhase>>
): void {
  result.indexed = u.indexed
  result.updated = u.updated
  result.failed = u.failed
  result.quarantined = u.quarantined
  result.unchanged = u.unchanged
  result.quality_gate_filtered = u.quality_gate_filtered
  result.meta_list_filtered = u.meta_list_filtered
  result.multiline_truncated = u.multiline_truncated
  result.upsert_blocked_count = u.upsert_blocked_count
  result.upsert_blocked = u.upsert_blocked
  result.upsert_newly_blocked = u.upsert_newly_blocked
  result.upsert_deferred_count = u.upsert_deferred_count
  result.upsert_block_budget_exhausted = u.upsert_block_budget_exhausted
  result.upsert_bisect_disabled = u.upsert_bisect_disabled
  result.upsert_block_lookup_truncated = u.upsert_block_lookup_truncated
  result.errors.push(...u.errors)
}

/**
 * SMI-5551 follow-up: extracted from `runDiscovery`'s `result` initializer
 * to keep `discovery-orchestrator.ts` under its 500-line CI gate (it was
 * already at the limit before the `staleVerification` field landed).
 */
export function buildInitialDiscoveryResult(dryRun: boolean): IndexerResult {
  return {
    found: 0,
    indexed: 0,
    updated: 0,
    failed: 0,
    quarantined: 0,
    stale: 0,
    staleVerification: ZERO_STALE_VERIFICATION,
    quality_gate_filtered: 0,
    meta_list_filtered: 0,
    multiline_truncated: 0,
    ...emptyBlockReport(),
    unchanged: 0,
    github_skill_count: 0,
    high_trust_wildcard: {
      authors_with_wildcards: 0,
      total_paths_expanded: 0,
      trees_api_calls: 0,
      truncated_responses: 0,
    },
    errors: [],
    dryRun,
  }
}

/**
 * SMI-4870: the per-phase sub-slot a discovery process is running.
 * `undefined` → legacy all-phases-in-sequence path (`workflow_dispatch` /
 * maintenance); 1 → high-trust, 2 → topic search, 3 → code search + finalize.
 */
export type DiscoveryPhase = 1 | 2 | 3

/**
 * SMI-4870 fix #8: source Phase 5 categorization from the `skills` table
 * rather than the in-memory `repositories[]`.
 *
 * In a phase-3 sub-slot the in-memory `repositories[]` holds only Phase 3's
 * repos (empty today — Phase 3 is env-gated off), so iterating it would
 * silently categorize nothing. Instead we query the `skills` table for rows
 * this cycle could have touched: `last_seen_at` within the cycle window.
 * The full upsert refreshes `last_seen_at` on every sighting for NEW/CHANGED
 * skills only; unchanged skills advance `last_seen_at` via the 12h-gated
 * post-batch touch (SMI-5491), not a per-sighting write. So this 4h window
 * intentionally selects new/changed skills (whose tags/description may have
 * changed) and skips unchanged ones (categorization inputs are frozen —
 * recomputing them is pure churn).
 *
 * The returned `repo_url`s are fed straight into the existing
 * `runCategorization(supabase, repoUrls)` — no change to its body.
 *
 * @param supabase - Supabase admin client
 * @param cycleWindowHours - how far back `last_seen_at` counts as "this cycle"
 *   (default 4h — the 3 hourly sub-slots plus headroom for slot skew)
 * @returns deduped `repo_url`s needing categorization, and any non-fatal errors
 */
export async function selectCategorizationRepoUrls(
  supabase: SupabaseClient,
  cycleWindowHours = 4
): Promise<{ repoUrls: string[]; errors: string[] }> {
  const errors: string[] = []
  const since = new Date(Date.now() - cycleWindowHours * 60 * 60 * 1000).toISOString()
  const urls = new Set<string>()

  // Rows with a fresh `last_seen_at` this window. The full upsert writes it on
  // every new/changed sighting; unchanged skills advance via the 12h-gated
  // post-batch touch (SMI-5491), so this window intentionally targets
  // new/changed skills and skips unchanged ones (categorization inputs frozen).
  const { data: recentRows, error: recentError } = await supabase
    .from('skills')
    .select('repo_url')
    .gte('last_seen_at', since)
  if (recentError) {
    errors.push(`[Phase5] recent-rows query failed: ${recentError.message}`)
  } else {
    for (const row of (recentRows ?? []) as Array<{ repo_url: string | null }>) {
      if (row.repo_url) urls.add(row.repo_url)
    }
  }

  return { repoUrls: [...urls], errors }
}

/**
 * SMI-4870: inputs for the Phase 7 discovery audit-log write. Extracted from
 * `runDiscovery` so `discovery-orchestrator.ts` stays under its LOC budget.
 */
export interface DiscoveryAuditLogInput {
  requestId: string
  topics: string[]
  dryRun: boolean
  found: number
  indexed: number
  updated: number
  failed: number
  stale: number
  /** SMI-5551 follow-up: verification-outcome breakdown for `stale` (SMI-5926). */
  staleVerification: StaleVerificationCounters
  quality_gate_filtered: number
  /** SMI-4842: Repos rejected as curated `awesome-*` link-lists (not skills). */
  meta_list_filtered: number
  /** SMI-6020 (design §3.3.6): repos whose scan hit the multiline iteration ceiling this run. */
  multiline_truncated: number
  unchanged: number
  quarantined: number
  github_skill_count: number
  code_search: Record<string, unknown> | undefined
  scoreDistribution: ScoreDistribution
  categorizedCount: number
  categoryAssignments: number
  wildcardExpansionCount: number
  subdirectory_search: Record<string, unknown> | undefined
  cronSlot: number | null
  rotationSource: RotationSource
  discoveryPathCounts: Record<string, number>
  highTrustFallbackHits: number
  telemetry: RateLimitTelemetry
  concurrency: number
  killSwitchEngaged: boolean
  treeHashCacheHits: number
  treeHashCacheMisses: number
  /** SMI-4870: per-phase sub-slot that wrote this row (null = legacy run). */
  discoveryPhase: DiscoveryPhase | null
}

/**
 * Phase 7: write the discovery run's audit-log row.
 *
 * SMI-4857: the `meta` envelope mirrors the stdout `RunSummary.meta` shape so
 * SQL monitors read rate-limit + kill-switch state without re-deriving from
 * views. SMI-4870: every per-phase sub-slot writes its own row, and the
 * sub-slot index is recorded under `meta.discovery_phase` so monitoring can
 * `GROUP BY` cycle.
 */
export async function writeDiscoveryAuditLog(
  supabase: SupabaseClient,
  input: DiscoveryAuditLogInput
): Promise<void> {
  const rateLimitSummary = summarizeRateLimitTelemetry(input.telemetry)
  // Assign the meta to a typed variable first so the extra `discovery_phase`
  // key isn't rejected by TS excess-property checks on a fresh call literal.
  const auditMeta = {
    request_id: input.requestId,
    run_type: 'discovery' as const,
    rate_limit_remaining_min: rateLimitSummary.rate_limit_remaining_min,
    // SMI-4918: per-bucket minimums so monitoring can tell which GitHub
    // budget a sub-slot exhausted (core vs search vs code_search).
    core_remaining_min: rateLimitSummary.core_remaining_min,
    search_remaining_min: rateLimitSummary.search_remaining_min,
    code_search_remaining_min: rateLimitSummary.code_search_remaining_min,
    secondary_rate_limit_hits: rateLimitSummary.secondary_rate_limit_hits,
    retry_after_max_seconds: rateLimitSummary.retry_after_max_seconds,
    concurrency: input.concurrency,
    kill_switch_engaged: input.killSwitchEngaged,
    topics: input.topics,
    cron_slot: input.cronSlot,
    rotation_source: input.rotationSource,
    tree_hash_cache_hits: input.treeHashCacheHits,
    tree_hash_cache_misses: input.treeHashCacheMisses,
    discovery_phase: input.discoveryPhase,
  }
  // SMI-7325: partial when any upsert failed OR the stale phase reported errors (a missing
  // quarantine_skills_returning, a failed candidate query): a run that could not do its stale work is not 'success'.
  const auditResult =
    input.failed === 0 && input.staleVerification.errors === 0 ? 'success' : 'partial'
  await writeIndexerAuditLog(supabase, auditResult, {
    requestId: input.requestId,
    topics: input.topics,
    runType: 'discovery',
    dryRun: input.dryRun,
    found: input.found,
    indexed: input.indexed,
    updated: input.updated,
    failed: input.failed,
    stale: input.stale,
    staleVerification: input.staleVerification,
    quality_gate_filtered: input.quality_gate_filtered,
    meta_list_filtered: input.meta_list_filtered,
    multiline_truncated: input.multiline_truncated,
    unchanged: input.unchanged,
    quarantined: input.quarantined,
    github_skill_count: input.github_skill_count,
    code_search: input.code_search,
    scoreDistribution: input.scoreDistribution,
    categorizedCount: input.categorizedCount,
    categoryAssignments: input.categoryAssignments,
    wildcard_expansion_count: input.wildcardExpansionCount,
    subdirectory_search: input.subdirectory_search,
    cron_slot: input.cronSlot,
    rotation_source: input.rotationSource,
    discovery_path_counts: input.discoveryPathCounts,
    high_trust_fallback_hits: input.highTrustFallbackHits,
    meta: auditMeta,
  })
}

/**
 * Phase 6 (stale reconciliation) extracted from `runDiscovery` to keep
 * `discovery-orchestrator.ts` under the 500-line CI gate (SMI-5286 Wave 1b).
 *
 * Quarantines skills whose `last_seen_at` is older than the stale threshold,
 * then bulk-notifies authors with ≥3 quarantines (SMI-3347). **Skipped entirely
 * in backfill mode** (SMI-5286 §#5): a backfill enriches against a PARTIALLY
 * crawled set, so a stale sweep mid-backfill would age-out + quarantine real
 * skills the crawl simply hasn't re-touched. The cron owns the stale sweep, and
 * backfilled rows stamp a fresh `last_seen_at` at insert so the next cron leaves
 * them be.
 *
 * @param supabase - Supabase admin client.
 * @param staleThresholdDays - raw `body.staleThresholdDays`; resolved through
 *   the canonical `resolveStaleThresholdDays` (SMI-5551 item 3) with the
 *   discovery default of 30 when not a positive finite number.
 * @param dryRun - when true, suppresses the bulk-quarantine notification.
 * @param backfillMode - when true, the whole phase is a no-op (returns zeros).
 * @returns `{ stale, staleVerification, errors }` for the caller to fold into
 *   the run result. `staleVerification` is the SMI-5551 follow-up
 *   verification-outcome breakdown (SMI-5926) — zeroed in backfill mode
 *   since the phase never runs reconcileStaleSkills there.
 */
export async function runStaleReconciliationPhase(
  supabase: SupabaseClient,
  staleThresholdDays: number | undefined,
  dryRun: boolean,
  backfillMode: boolean,
  requestId?: string
): Promise<{ stale: number; staleVerification: StaleVerificationCounters; errors: string[] }> {
  if (backfillMode) {
    console.log('[Backfill] SMI-5286: skipping Phase 6 stale reconciliation (backfill mode)')
    return { stale: 0, staleVerification: ZERO_STALE_VERIFICATION, errors: [] }
  }
  // SMI-5551 item 3: one canonical threshold policy for both callers —
  // maintenance passes MAINTENANCE_STALE_DEFAULT_DAYS (7), discovery passes
  // DISCOVERY_STALE_DEFAULT_DAYS (30) — instead of two inline clamps.
  const threshold = resolveStaleThresholdDays(staleThresholdDays, DISCOVERY_STALE_DEFAULT_DAYS)
  const staleResult = await reconcileStaleSkills(supabase, threshold, requestId)
  // SMI-3347: Notify if any author had >= 3 skills quarantined in this run.
  if (staleResult.quarantinedIds.length > 0 && !dryRun) {
    await notifyBulkQuarantine(supabase, staleResult.quarantinedIds)
  }
  return {
    stale: staleResult.staleQuarantined,
    staleVerification: {
      verifiedLive: staleResult.verifiedLive,
      transientSkipped: staleResult.transientSkipped,
      maliciousQuarantined: staleResult.maliciousQuarantined,
      errors: staleResult.errors.length,
    },
    errors: staleResult.errors,
  }
}
