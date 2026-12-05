/**
 * Indexer Phase 7 audit-log writer (Node port)
 * @module scripts/indexer/indexer-audit-log
 *
 * SMI-4852: Node-flavored sibling of
 * `supabase/functions/indexer/indexer-audit-log.ts`. Body is byte-identical
 * — only the `@supabase/supabase-js` import switches from the `esm.sh` URL
 * to the npm package. Drift guarded by the SMI-4852 cluster-A port.
 *
 * Original docblock:
 *
 * Extracted from indexer-runners.ts (SMI-4387) to keep that file under the
 * 500-line CI gate. No behavioural changes from the extraction itself — only
 * the new `discovery_path_counts` + `subdirectory_search` fields added in
 * the same change set.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { QUARANTINE_THRESHOLD } from './_shared/security-scanner-edge.ts'
import type { ScoreDistribution } from './indexer-runners.ts'
// SMI-5356: per-outcome tallies for the `dequarantine` run-type audit row.
// Type-only import — no runtime edge, so no Deno/Node parity or cycle concern
// (this whole AuditLogParams field is Node-only, like `recheck` above).
import type { SweepCounts } from './dequarantine-false-positives.ts'
// SMI-5357: purge-dead-quarantine counts for the `purge` run-type audit row.
import type { PurgeCounts } from './purge-dead-quarantines.ts'
// SMI-5551 follow-up: verification-outcome breakdown for the `stale` counter,
// present on both discovery and maintenance run-type rows (both callers
// invoke reconcileStaleSkills). See SMI-5926.
import type { StaleVerificationCounters } from './stale-reconciliation.ts'

/**
 * SMI-4857: Run-scoped meta envelope persisted alongside the flat metadata
 * keys. Matches the stdout `RunSummary.meta` shape from `run.ts` so SQL
 * monitors can query `audit_logs.metadata->'meta'->>'rate_limit_remaining_min'`
 * etc. without re-deriving from downstream views. Flat keys
 * (found/indexed/failed/run_type/etc.) remain on `metadata.*` for the
 * existing `v_indexer_health` / ops-report views — see
 * `scripts/tests/indexer/audit-log-persistence.test.ts` for the shape contract.
 */
export interface AuditLogMeta {
  request_id: string
  run_type: 'discovery' | 'maintenance' | 'recheck' | 'dequarantine' | 'purge'
  rate_limit_remaining_min: number
  // SMI-4918: per-bucket GitHub rate-limit minimums. `core` is REST 5000/h,
  // `search` 30/min, `code_search` 10/min — `rate_limit_remaining_min` above
  // conflates all three (plus raw.* CDN noise), so it cannot answer "which
  // budget ran dry". raw.githubusercontent.com responses are excluded.
  core_remaining_min: number
  search_remaining_min: number
  code_search_remaining_min: number
  secondary_rate_limit_hits: number
  retry_after_max_seconds: number
  concurrency: number
  kill_switch_engaged: boolean
  topics: string[]
  cron_slot: number | null
  rotation_source: string
  // SMI-4861 Wave 1: per-skill tree-hash TTL cache counters. Hits = blob SHA
  // matched stored tree_hash AND last_tree_hash_check < 24h → skipped the
  // raw.githubusercontent.com fetch. Misses = fell through to validateSkillMd.
  tree_hash_cache_hits: number
  tree_hash_cache_misses: number
}

/**
 * SMI-5166: recheck-run counters, persisted under audit_logs.metadata.recheck so
 * a `GROUP BY run_type='recheck'` dashboard reads prevention (live_touched) and
 * self-heal (cleared) yields without conflating them with discovery semantics.
 * Node-only: the Edge/Deno indexer has no recheck path. PARITY SAFETY — parity.test.ts
 * pins only the AuditLogMeta interface (extractInterface), NOT AuditLogParams or the
 * writeIndexerAuditLog body, so this Node-only field does not break Deno<->Node parity.
 */
export interface RecheckAuditCounters {
  candidate_count: number
  live_touched: number
  cleared: number
  kept_security: number
  requarantined: number
  repo_gone: number
  parse_failed: number
  fetch_error: number
  cas_skipped: number
  errors: number
  /** SMI-5436 Wave 2: rows skipped because they have sibling-triggered quarantines (filePath != null). Always 0 post-SMI-5437 (gate removed); retained for audit log schema compatibility. */
  sibling_gate_skipped: number
  /** SMI-5437 Wave 2: rows requarantined by sibling re-scan (or confirmed still malicious). Incremented regardless of whether a DB write was issued (skill may already be quarantined). */
  sibling_requarantined: number
  /** SMI-5437 Wave 2: rows unquarantined after sibling re-scan confirmed all siblings clean and the CAS clear write succeeded. */
  sibling_recovered: number
  fetch_error_rate: number
  cap_saturated: boolean
  killswitch_engaged: boolean
  /** SMI-5445 M3: number of candidates loaded from PASS 1 (prevention cohort). */
  pass1_count: number
  /** SMI-5445 M3: number of candidates loaded from PASS 2 (self-heal stale cohort). */
  pass2_count: number
  /** SMI-5445 M3: number of candidates loaded from PASS 3 (sibling-quarantined cohort via RPC). */
  pass3_count: number
  /** SMI-5445 M3: rows from PASS 3 that were unquarantined in this run (subset of sibling_recovered). */
  pass3_sibling_recovered: number
  /** SMI-5445 C2: rows that would have been cleared but hit the per-run sibling-clear cap; deferred to next run. */
  deferred_cap: number
  /** SMI-6020 (design §3.3.6): rows whose root or sibling scan hit the multiline
   *  iteration ceiling (a scan-integrity gap). Counted separately from
   *  fetch_error so it can never inflate fetch_error_rate / trip the throttle. */
  scan_incomplete: number
  /** SMI-7325: rows whose path is a symlink/submodule/directory/too-large file. Never counted in fetch_error. */
  unreadable: number
  /** SMI-7325: rows GitHub answered 451 for. Never counted in fetch_error. */
  unavailable: number
  /** SMI-7325: LIVE rows (pass 1) whose SKILL.md returned 404. Deferred, never quarantined. */
  not_found_live: number
  /** SMI-7325: LIVE rows whose repo_url could not be parsed. Deferred, never quarantined. */
  unparseable_live: number
  /** SMI-7325: deferral rows written by `recheck_record_deferrals` this run (0 in shadow/off). */
  deferred_written: number
  /** SMI-7325: pass-1 rows the deferral anti-join hid from this run's candidate list. */
  deferred_excluded: number
  /** SMI-7325: transient deferrals dropped because the run was throttled (fetch_error_rate > 0.1). */
  deferral_writes_skipped_throttled: number
  /** SMI-7325: deferral RPC calls that failed (record or clear). */
  deferral_flush_errors: number
  /** SMI-7325: candidate rows the keyset loader saw twice (a canary; expected 0). */
  dup_rows: number
  /** SMI-7325: RECHECK_STUCK_ROW_MODE this run executed under. */
  stuck_mode: 'off' | 'shadow' | 'apply'
}

/**
 * Phase 7 audit log parameters
 */
export interface AuditLogParams {
  requestId: string
  topics: string[]
  runType: string
  dryRun: boolean
  found: number
  indexed: number
  updated: number
  failed: number
  stale: number
  /**
   * SMI-5551 follow-up: breakdown of what happened to the `stale` candidates
   * during verification. Optional only for pre-SMI-5551-follow-up callers
   * (there are none left after this change, but kept optional to avoid
   * forcing every test fixture to specify it) — persisted under
   * `metadata.stale_verification`; omitted from the JSON when absent.
   */
  staleVerification?: StaleVerificationCounters
  quality_gate_filtered: number
  /** SMI-4842: Repos rejected as curated `awesome-*` link-lists. Optional — absent on maintenance runs. */
  meta_list_filtered?: number
  unchanged: number
  quarantined: number
  github_skill_count: number
  code_search: Record<string, unknown> | undefined
  scoreDistribution: ScoreDistribution
  categorizedCount: number
  categoryAssignments: number
  /** Phase 1: Total paths resolved via Trees API wildcard expansion (SMI-2672) */
  wildcard_expansion_count: number
  /** SMI-4374: UTC cron slot that triggered this run (6, 12, 18 for discovery; null for maintenance / ad-hoc). */
  cron_slot?: number | null
  /** SMI-4374: Provenance of the resolved `topics` array — surfaces operator overrides. */
  rotation_source?: 'body_topics' | 'env' | 'cron_slot' | 'fallback'
  /** SMI-4387: Per-discovery-path yield counts (indexed + updated only). Empty `{}` on maintenance. */
  discovery_path_counts: Record<string, number>
  /** SMI-4387 (H3): Subdirectory-search stats — pre-existing index.ts:526 call passed this but it was missing from the interface. Optional to match runtime. */
  subdirectory_search?: Record<string, unknown>
  /** SMI-4386: Count of high-trust repos resolved via registry fallback when the Phase-1 highTrustSkillMap missed. 0 on maintenance. Non-zero on discovery when Phase-2/3 surfaced a high-trust repo. */
  high_trust_fallback_hits: number
  /**
   * SMI-4857: Run-scoped meta envelope mirroring the stdout `RunSummary.meta`
   * shape from `run.ts`. Persisted under `metadata.meta` so SQL monitors can
   * query `metadata->'meta'->>'rate_limit_remaining_min'` and friends without
   * re-deriving. Flat keys remain at the top level for backward compat with
   * `v_indexer_health` (migration 051) and ops-report views.
   */
  meta?: AuditLogMeta
  /**
   * SMI-5166: recheck-run counters. Present only on `runType: 'recheck'`
   * callers; undefined elsewhere so it is omitted from the persisted JSON
   * (zero churn for discovery/maintenance rows). Persisted under
   * `metadata.recheck` — the authoritative fetch-health signal for a recheck
   * run is `recheck.fetch_error_rate`, NOT the rate-limit fields in `meta`
   * (recheck does not thread telemetry through fetchSkillMd in v1).
   */
  recheck?: RecheckAuditCounters
  /**
   * SMI-5356: dequarantine-sweep counters. Present only on `runType:
   * 'dequarantine'` callers; undefined elsewhere so it is omitted from the
   * persisted JSON (zero churn for discovery/maintenance/recheck rows).
   * Persisted under `metadata.dequarantine`. The per-clear `quarantine:cleared`
   * audit rows (written inside `runSweep`) remain the authoritative rollback
   * record; this top-level `indexer:run` row is the run envelope for
   * `v_indexer_health` / `GROUP BY run_type` dashboards.
   */
  dequarantine?: SweepCounts
  /**
   * SMI-5357: purge-dead-quarantines counts. Present only on `runType: 'purge'`
   * callers; undefined elsewhere. Persisted under `metadata.purge`.
   */
  purge?: PurgeCounts
  /**
   * SMI-6020 (design §3.3.6, §2.5 item 12): count of repos whose scan hit the
   * multiline iteration ceiling this run — the run-level telemetry counter
   * that makes a systematic truncation breach observable rather than silent.
   * Populated only by discovery's runUpsertPhase (the bulk-upsert path Rule B's
   * ratchet applies to); optional and omitted from the JSON on every other
   * run type (maintenance never calls runUpsertPhase; recheck/dequarantine/
   * purge have their own truncation signals — skip_reason / scan_incomplete).
   */
  multiline_truncated?: number
}

/**
 * Phase 7: Write indexer run audit log entry.
 * Logs errors internally — never throws.
 *
 * @param supabase - Supabase admin client
 * @param eventResult - 'success' (0 failures) or 'partial'
 * @param params - Structured audit log parameters
 */
export async function writeIndexerAuditLog(
  supabase: SupabaseClient,
  eventResult: 'success' | 'partial',
  params: AuditLogParams
): Promise<void> {
  try {
    const { error: auditError } = await supabase.from('audit_logs').insert({
      event_type: 'indexer:run',
      actor: 'system',
      action: 'index',
      result: eventResult,
      metadata: {
        request_id: params.requestId,
        topics: params.topics,
        run_type: params.runType,
        found: params.found,
        indexed: params.indexed,
        updated: params.updated,
        failed: params.failed,
        stale: params.stale,
        // SMI-5551 follow-up: verification-outcome breakdown for `stale` —
        // undefined for callers that don't pass it, omitted from the JSON.
        stale_verification: params.staleVerification,
        quality_gate_filtered: params.quality_gate_filtered,
        meta_list_filtered: params.meta_list_filtered ?? 0,
        unchanged: params.unchanged,
        dry_run: params.dryRun,
        score_distribution: {
          high_trust: params.scoreDistribution.highTrust,
          community: params.scoreDistribution.community,
        },
        categorization: {
          skills_categorized: params.categorizedCount,
          category_assignments: params.categoryAssignments,
        },
        github_skill_count: params.github_skill_count,
        code_search: params.code_search,
        security: {
          quarantined: params.quarantined,
          threshold: QUARANTINE_THRESHOLD,
          // SMI-6020 (design §3.3.6): 0 when a caller doesn't populate it
          // (maintenance/recheck/dequarantine/purge — see AuditLogParams doc).
          multiline_truncated: params.multiline_truncated ?? 0,
        },
        wildcard_expansion_count: params.wildcard_expansion_count,
        // SMI-4374: Slot-rotation observability — ops-report / v_indexer_health
        // slice by these when diagnosing a slow slot.
        cron_slot: params.cron_slot ?? null,
        rotation_source: params.rotation_source ?? 'fallback',
        // SMI-4387: Per-run yield by discovery path. Empty `{}` on maintenance.
        discovery_path_counts: params.discovery_path_counts,
        // SMI-4387 H3: Emit subdirectory_search stats (pre-existing index.ts call
        // was feeding this through AuditLogParams but it was never written to DB).
        subdirectory_search: params.subdirectory_search,
        // SMI-4425: SMI-4386 counter was declared in AuditLogParams but never
        // persisted — 2026-04-22 prod query showed the key absent on all rows.
        // Non-zero = Phase-2/3 high-trust registry fallback fired; sustained
        // zero = Phase-1 emission covers everything OR discovery paused.
        high_trust_fallback_hits: params.high_trust_fallback_hits,
        // SMI-4857: Run-scoped meta envelope (rate-limit telemetry,
        // kill-switch state, concurrency, topics, rotation source) mirroring
        // the stdout RunSummary.meta shape. Flat keys above stay for
        // backward-compat with v_indexer_health / ops-report; queries reading
        // `metadata->'meta'->>'rate_limit_remaining_min'` use this nested
        // envelope. Undefined when called from pre-SMI-4857 callers.
        meta: params.meta,
        // SMI-5166: recheck-run counters (prevention live_touched + self-heal
        // cleared, fetch_error_rate, cap/killswitch state). Undefined for
        // discovery/maintenance callers → omitted from the persisted JSON.
        recheck: params.recheck,
        // SMI-5356: dequarantine-sweep counters (total/cleared/kept/fetchFailed
        // /…). Undefined for non-dequarantine callers → omitted from the JSON.
        dequarantine: params.dequarantine,
        // SMI-5357: purge-dead-quarantines counts (total/deleted/byCohort/…).
        // Undefined for non-purge callers → omitted from the JSON.
        purge: params.purge,
      },
    })
    if (auditError) {
      console.error(`[AuditLog] Failed: ${auditError.message}`)
    }
  } catch (auditErr) {
    console.error(
      `[AuditLog] Unexpected: ${auditErr instanceof Error ? auditErr.message : 'Unknown'}`
    )
  }
}
