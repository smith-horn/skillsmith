/**
 * Quarantine through the id-returning RPC (Node port)
 * @module scripts/indexer/_shared/quarantine-returning
 *
 * SMI-7325: Node-flavored sibling of `supabase/functions/_shared/quarantine-returning.ts`.
 * Identical from the first exported constant to EOF (pinned by
 * quarantine-returning-twin-parity.test.ts); only this header and the import differ.
 *
 * `quarantineSkillsBatch` (quarantine.ts) stays for its other callers: it counts
 * rows, so a caller that needs the actual ids cannot use it, and it falls back to
 * direct updates on an RPC error. The stale sweep needs neither behaviour.
 */
import type { SupabaseClient } from '@supabase/supabase-js'

export const QUARANTINE_RETURNING_CHUNK = 100

/** The error when the RPC is not deployed: the sweep fails closed (no fallback) and the run is partial. */
export const QUARANTINE_RETURNING_MISSING =
  'quarantine_skills_returning missing: apply migration 20261204000000 first'

/** At most this many rows are quarantined per sweep through the returning RPC. */
export const QUARANTINE_RETURNING_CAP = 500

/** One row to quarantine: its id and the `last_seen_at` the caller loaded it with. */
export interface QuarantineReturningRow {
  id: string
  /** The row's `last_seen_at` exactly as selected (a re-sighted row no longer matches it). */
  seen_at: string
}

/** One row the RPC actually quarantined, with the reason it held BEFORE the update. */
export interface QuarantinedRowRecord {
  skill_id: string
  before_reason: string | null
}

export interface QuarantineReturningResult {
  /** Exactly the rows the RPC quarantined. The only source of truth for notifications and audit. */
  returned: QuarantinedRowRecord[]
  /** One entry per failed RPC call. A failed call quarantined nothing. */
  errors: string[]
  /** Rows beyond QUARANTINE_RETURNING_CAP that were not sent this sweep. */
  capped: number
}

/**
 * Quarantine rows through `quarantine_skills_returning` and report the rows it
 * actually changed. The RPC skips a row that is already quarantined or whose
 * `last_seen_at` moved since the caller loaded it, so the returned list can be
 * shorter than the input and is NOT a prefix of it. On an RPC error this stops,
 * records the error and does NOT fall back to direct updates (SMI-7325): the
 * RPC is one statement per chunk, so a failed chunk changed nothing.
 */
export async function quarantineSkillsReturning(
  supabase: SupabaseClient,
  rows: QuarantineReturningRow[],
  finding: Record<string, unknown>,
  reason: string,
  chunkSize = QUARANTINE_RETURNING_CHUNK
): Promise<QuarantineReturningResult> {
  const result: QuarantineReturningResult = { returned: [], errors: [], capped: 0 }
  const sendable = rows.slice(0, QUARANTINE_RETURNING_CAP)
  result.capped = rows.length - sendable.length

  for (let i = 0; i < sendable.length; i += chunkSize) {
    const chunk = sendable.slice(i, i + chunkSize)
    const { data, error } = await supabase.rpc('quarantine_skills_returning', {
      p_rows: chunk,
      p_reason: reason,
      p_finding: finding,
    })
    if (error) {
      // PostgREST reports a missing function as PGRST202; a direct Postgres client as 42883.
      const missing = error.code === 'PGRST202' || error.code === '42883'
      const msg = missing
        ? `${QUARANTINE_RETURNING_MISSING} (${error.code}: ${error.message})`
        : `quarantine_skills_returning failed for ${chunk.length} rows: ${error.message}`
      result.errors.push(msg)
      return result
    }
    if (!Array.isArray(data)) {
      result.errors.push('quarantine_skills_returning returned a non-array result')
      return result
    }
    for (const r of data as Array<{ skill_id?: unknown; before_reason?: unknown }>) {
      if (typeof r?.skill_id !== 'string') {
        result.errors.push('quarantine_skills_returning returned a row without a skill_id')
        return result
      }
      result.returned.push({
        skill_id: r.skill_id,
        before_reason: typeof r.before_reason === 'string' ? r.before_reason : null,
      })
    }
  }
  return result
}
