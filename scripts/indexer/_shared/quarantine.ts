/**
 * Shared quarantine helpers (Node port)
 * @module scripts/indexer/_shared/quarantine
 *
 * SMI-4852: Node-flavored sibling of `supabase/functions/_shared/quarantine.ts`.
 * Pure Supabase client usage — no fetches, no env reads. Byte-identical to the
 * Deno parent apart from the npm import for `@supabase/supabase-js`.
 *
 * SMI-2560: Provides single-skill quarantine (used by skills-refresh-metadata)
 * and the pre-built finding objects. Batch quarantine lives in quarantine-returning.ts.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * A security finding to append to the skill's security_findings JSONB array
 */
export interface QuarantineFinding {
  type: string
  severity: string
  description: string
  lineNumber: number
}

/**
 * Quarantine a single skill by setting quarantined=true and appending a finding.
 * Used by skills-refresh-metadata for immediate quarantine on 404/archived repos.
 *
 * @param supabase - Admin Supabase client
 * @param skillId - Skill ID to quarantine
 * @param finding - Finding to append to security_findings
 * @param reason - Human-readable quarantine reason (required; recorded on quarantine_reason)
 * @returns Empty object on success, or `{ error: string }` on failure
 */
export async function quarantineSkill(
  supabase: SupabaseClient,
  skillId: string,
  finding: QuarantineFinding,
  reason: string
): Promise<{ error?: string }> {
  // Read existing findings first to avoid clobbering
  const { data: existing, error: readError } = await supabase
    .from('skills')
    .select('security_findings, quarantined')
    .eq('id', skillId)
    .single()

  if (readError) {
    return { error: readError.message }
  }

  // Skip if already quarantined
  if (existing?.quarantined) {
    return {}
  }

  const existingFindings = Array.isArray(existing?.security_findings)
    ? existing.security_findings
    : []

  const updateData: Record<string, unknown> = {
    quarantined: true,
    quarantine_reason: reason,
    security_findings: [...existingFindings, finding],
    indexed_at: new Date().toISOString(),
  }

  const { error: updateError } = await supabase.from('skills').update(updateData).eq('id', skillId)

  if (updateError) {
    return { error: updateError.message }
  }

  return {}
}

// Pre-built finding objects for common quarantine reasons

/** Finding for skills whose GitHub repo returns 404 */
export const FINDING_REPO_DELETED: QuarantineFinding = {
  type: 'repo_deleted',
  severity: 'info',
  description: 'GitHub repository not found (404) during metadata refresh',
  lineNumber: 0,
}

/** Finding for skills whose GitHub repo is archived or disabled */
export const FINDING_REPO_ARCHIVED: QuarantineFinding = {
  type: 'repo_archived',
  severity: 'info',
  description: 'GitHub repository archived or disabled during metadata refresh',
  lineNumber: 0,
}

/** Finding for skills not seen by the indexer for N+ consecutive days */
export const FINDING_STALE: QuarantineFinding = {
  type: 'stale',
  severity: 'info',
  description: 'Skill repository not found during recent indexer runs',
  lineNumber: 0,
}
