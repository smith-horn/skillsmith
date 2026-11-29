/**
 * Typosquat reference-name list builder
 * @module @skillsmith/core/security/scanner/typosquat-reference-list
 *
 * SMI-595 §2: a name-comparison detector is only as good as its reference
 * list; a hand-maintained list goes stale the moment a new popular skill
 * ships. The reference list is the union of:
 *
 *  1. Skill names from VERIFIED (owner, repo) pairs (`HIGH_TRUST_AUTHORS` in
 *     the indexer), read by the live caller through the
 *     `typosquat_verified_repo_names` database function (SMI-7279).
 *  2. The top-N skills by install count / stars (N configurable, default 200;
 *     the live caller applies a per-repository cap first, so at most N rows
 *     arrive here) — popular community skills worth impersonating.
 *  3. `pinnedNames` (`PINNED_REFERENCE_NAMES`): well-known names no source
 *     query can be relied on to return.
 *  4. The `BRAND_ALIASES` keys (`typosquat.ts` §3).
 *
 * This module is a pure builder: it accepts the source arrays already fetched
 * by the caller (rather than querying a database or the GitHub API itself), so
 * it stays cheaply unit-testable. The live caller is
 * `scripts/indexer/typosquat-reference.ts` (run once per indexer batch and by
 * the release-time snapshot generator); its Deno twin
 * (`supabase/functions/indexer/typosquat-reference.ts`) cannot import this
 * file and re-implements the union inline.
 */

import { BRAND_ALIASES } from './typosquat.js'

/** A minimal reference-skill shape: only the fields this builder needs. */
export interface ReferenceSkillEntry {
  author: string
  name: string
}

/** An installed skill together with its install count, for the top-N filter. */
export interface InstalledSkillEntry extends ReferenceSkillEntry {
  installCount: number
}

/** SMI-595 §2: default top-N cutoff for installed skills folded into the list. */
export const DEFAULT_TOP_INSTALLED_LIMIT = 200

/**
 * SMI-7279 D2: well-known names no source query can be relied on to return.
 * `anthropics/skills` excludes the four document skills from indexing for
 * license reasons, and common brand names aren't guaranteed to be any
 * verified repo's skill name. Pinned so the detector always compares against
 * them. Mirrored in `supabase/functions/_shared/security-scanner-edge.brand-data.ts`
 * and `scripts/indexer/_shared/security-scanner-edge.brand-data.ts`.
 *
 * The brands are pinned rather than added to `BRAND_ALIASES` on purpose: the
 * decoy detector (`SecurityScanner.decoy.ts`) reads `BRAND_ALIASES` keys and
 * needs a `BRAND_CANONICAL_DOMAINS` entry for each, so a new alias would
 * change a second detector's behaviour.
 */
export const PINNED_REFERENCE_NAMES: readonly string[] = [
  'docx',
  'pdf',
  'pptx',
  'xlsx',
  'github',
  'slack',
  'discord',
  'openai',
  'notion',
  'stripe',
  'supabase',
  '1password',
]

export interface BuildTyposquatReferenceListOptions {
  /** Skills published from verified (owner, repo) pairs. */
  highTrustOwnerSkills?: ReferenceSkillEntry[]
  /** All installed skills with a known install count; only the top N (by
   *  count, descending) are folded in. */
  installedSkills?: InstalledSkillEntry[]
  /** Max number of installed skills to fold in. Default: `DEFAULT_TOP_INSTALLED_LIMIT` (200). */
  topInstalledLimit?: number
  /** Names folded in unconditionally (lowercased); see `PINNED_REFERENCE_NAMES`. */
  pinnedNames?: readonly string[]
}

/**
 * Build the lowercase reference-name set used by `scanTyposquat()`. Combines
 * verified-repo skill names, the top-N installed skills by
 * install count, any pinned names, and the bare brand tokens from
 * `BRAND_ALIASES`.
 *
 * SMI-7279: the top-N step sorts and slices `installedSkills`. Callers that
 * apply their own per-repository cap pass at most N rows, so the slice cuts
 * nothing; the builder's test pins that it can't undo that cap.
 */
export function buildTyposquatReferenceList(
  options: BuildTyposquatReferenceListOptions = {}
): ReadonlySet<string> {
  const {
    highTrustOwnerSkills = [],
    installedSkills = [],
    topInstalledLimit = DEFAULT_TOP_INSTALLED_LIMIT,
    pinnedNames = [],
  } = options

  const names = new Set<string>()

  for (const entry of highTrustOwnerSkills) {
    if (entry.name) names.add(entry.name.toLowerCase())
  }

  const topInstalled = [...installedSkills]
    .sort((a, b) => b.installCount - a.installCount)
    .slice(0, Math.max(0, topInstalledLimit))
  for (const entry of topInstalled) {
    if (entry.name) names.add(entry.name.toLowerCase())
  }

  for (const pinned of pinnedNames) {
    if (pinned) names.add(pinned.toLowerCase())
  }

  for (const brand of Object.keys(BRAND_ALIASES)) {
    names.add(brand.toLowerCase())
  }

  return names
}
