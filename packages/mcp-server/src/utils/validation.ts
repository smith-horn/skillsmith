/**
 * @fileoverview Shared validation utilities for MCP tools
 * @module @skillsmith/mcp-server/utils/validation
 * @see SMI-810: Create shared validation utility
 *
 * Provides common validation functions used across MCP tools:
 * - Skill ID format validation
 * - Skill ID parsing
 * - Trust tier mapping between MCP and database types
 */

import type { TrustTier as DBTrustTier, MCPTrustTier, SkillCategory } from '@skillsmith/core'

/**
 * Valid skill categories for mapping
 */
const VALID_CATEGORIES: readonly SkillCategory[] = [
  'development',
  'testing',
  'documentation',
  'devops',
  'database',
  'security',
  'productivity',
  'integration',
  'ai-ml',
  'science',
  'other',
] as const

/**
 * Validate skill ID format.
 *
 * Accepts three formats:
 * - Author/name format: `anthropic/commit`, `community/jest-helper`
 * - Source/author/name format: `github/cyanheads/git-mcp-server`, `claude-plugins/author/skill`
 * - UUID format: `550e8400-e29b-41d4-a716-446655440000`
 *
 * @param id - Skill ID to validate
 * @returns True if ID matches valid format
 *
 * @example
 * isValidSkillId('anthropic/commit') // true
 * isValidSkillId('github/cyanheads/git-mcp-server') // true
 * isValidSkillId('invalid-format') // false
 */
export function isValidSkillId(id: string): boolean {
  // Format: author/skill-name (2 parts)
  const authorSlashName = /^[a-z0-9_-]+\/[a-z0-9_-]+$/i
  // Format: source/author/skill-name (3 parts, e.g., github/author/repo)
  const sourceAuthorName = /^[a-z0-9_-]+\/[a-z0-9_-]+\/[a-z0-9_.-]+$/i
  // UUID format
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

  return authorSlashName.test(id) || sourceAuthorName.test(id) || uuid.test(id)
}

/**
 * Parse a skill ID into source, author, and name components.
 *
 * Handles both 2-part (author/name) and 3-part (source/author/name) formats.
 *
 * @param id - Skill ID in author/name or source/author/name format
 * @returns Object with source (optional), author, and name, or null if invalid format
 *
 * @example
 * parseSkillId('anthropic/commit') // { author: 'anthropic', name: 'commit' }
 * parseSkillId('github/cyanheads/git-mcp-server') // { source: 'github', author: 'cyanheads', name: 'git-mcp-server' }
 * parseSkillId('invalid') // null
 */
export function parseSkillId(id: string): { source?: string; author: string; name: string } | null {
  const parts = id.split('/')
  if (parts.length === 2) {
    return { author: parts[0], name: parts[1] }
  }
  if (parts.length === 3) {
    return { source: parts[0], author: parts[1], name: parts[2] }
  }
  return null
}

/**
 * Map MCP trust tier to database trust tier.
 *
 * Types are now unified: verified, community, experimental, curated, unknown, local
 * SMI-1809: Added 'local' for local skills from ~/.claude/skills/
 * SMI-2381 / SMI-4520: Added 'curated' for third-party publishers
 * SMI-5205: Added 'official' and 'unverified' to match public 5-tier model
 *
 * @param mcpTier - MCP trust tier
 * @returns Database trust tier
 */
export function mapTrustTierToDb(mcpTier: MCPTrustTier): DBTrustTier {
  switch (mcpTier) {
    case 'official':
      return 'official'
    case 'verified':
      return 'verified'
    case 'community':
      return 'community'
    case 'experimental':
      return 'experimental'
    case 'curated':
      return 'curated'
    case 'local':
      return 'local'
    case 'unknown':
      return 'unknown'
    case 'unverified':
      return 'unverified'
  }
}

/**
 * Exhaustive DB-tier -> MCP-tier map, used by `mapTrustTierFromDb` below.
 *
 * SMI-5897 (Wave 4 fix): replaces a hand-written `switch` with a `default`
 * fallback. A `switch`'s `default` branch silently swallows any unhandled
 * case — exactly how 'official'/'unverified' went missing after SMI-5205
 * (see the C-16 note on `mapTrustTierFromDb` below) with no compiler error.
 * A `Record<DBTrustTier, MCPTrustTier>` literal instead makes a FUTURE
 * `TrustTier` addition a compile-time error here (an object literal missing
 * a required key fails to type-check) until this map is updated — the same
 * exhaustive-map convention already used by `getTrustBadge` below.
 *
 * Exported (not module-private) specifically so the SMI-5897 round-trip test
 * (`__tests__/utils/validation.test.ts`) can enumerate `Object.keys()` of
 * THIS map — the actual `DBTrustTier` input domain — instead of a
 * separately-declared object (`TrustTierDescriptions`) that happens to match
 * today by coincidence, not by any structural guarantee.
 */
export const DB_TO_MCP_TRUST_TIER: Record<DBTrustTier, MCPTrustTier> = {
  official: 'official',
  verified: 'verified',
  community: 'community',
  experimental: 'experimental',
  curated: 'curated',
  local: 'local',
  unverified: 'unverified',
  unknown: 'unknown',
}

/**
 * Map database trust tier to MCP trust tier.
 *
 * Accepts string input and validates, returning 'unknown' for invalid values.
 * Types are unified: official, verified, community, experimental, curated,
 * unknown, unverified, local
 * SMI-1809: Added 'local' for local skills from ~/.claude/skills/
 * SMI-2381 / SMI-4520: Added 'curated' for third-party publishers
 * SMI-5205: Added 'official' and 'unverified' to match the public 5-tier model
 * SMI-5897 (C-16): 'official' and 'unverified' were missing cases here —
 * both silently collapsed to the `default: 'unknown'` branch even though the
 * sibling `mapTrustTierToDb` already round-trips them correctly. This was an
 * asymmetric miss from SMI-5205, not a design gap — every `TrustTier` enum
 * value must round-trip through `mapTrustTierToDb` -> `mapTrustTierFromDb`.
 * SMI-5897 (Wave 4 fix): rewritten atop `DB_TO_MCP_TRUST_TIER` (see its own
 * doc comment) so a future enum addition can't silently repeat the C-16 miss.
 * The `?? 'unknown'` fallback is still required for the `string` half of this
 * function's input type — an arbitrary runtime string is never a compile-time
 * `DBTrustTier`, so it can't be exhaustively covered by the Record literal.
 *
 * @param dbTier - Database trust tier (string or typed)
 * @returns MCP trust tier
 */
export function mapTrustTierFromDb(dbTier: DBTrustTier | string): MCPTrustTier {
  return DB_TO_MCP_TRUST_TIER[dbTier as DBTrustTier] ?? 'unknown'
}

/**
 * Extract skill category from tags array.
 *
 * Searches through tags to find the first valid category match.
 * Handles case-insensitive matching and common aliases.
 *
 * @param tags - Array of skill tags
 * @returns Valid SkillCategory, defaults to 'other' if no match
 *
 * @example
 * extractCategoryFromTags(['git', 'testing', 'jest']) // 'testing'
 * extractCategoryFromTags(['react', 'frontend']) // 'development'
 * extractCategoryFromTags(['random', 'tags']) // 'other'
 */
export function extractCategoryFromTags(tags: string[] | undefined | null): SkillCategory {
  if (!tags || tags.length === 0) {
    return 'other'
  }

  // Normalize tags to lowercase for matching
  const normalizedTags = tags.map((tag) => tag.toLowerCase())

  // First pass: direct category match
  for (const tag of normalizedTags) {
    if (VALID_CATEGORIES.includes(tag as SkillCategory)) {
      return tag as SkillCategory
    }
  }

  // Second pass: keyword-based category inference
  const categoryKeywords: Record<SkillCategory, string[]> = {
    development: ['dev', 'code', 'coding', 'programming', 'frontend', 'backend', 'fullstack'],
    testing: ['test', 'tests', 'jest', 'vitest', 'mocha', 'cypress', 'playwright', 'e2e', 'unit'],
    documentation: ['docs', 'doc', 'readme', 'markdown', 'jsdoc', 'typedoc'],
    devops: ['ci', 'cd', 'cicd', 'docker', 'kubernetes', 'k8s', 'deploy', 'deployment', 'infra'],
    database: ['db', 'sql', 'postgres', 'mysql', 'mongodb', 'redis', 'sqlite'],
    security: ['auth', 'authentication', 'authorization', 'oauth', 'jwt', 'encryption'],
    productivity: ['workflow', 'automation', 'tools', 'utility', 'helper'],
    integration: ['api', 'rest', 'graphql', 'webhook', 'sync'],
    'ai-ml': ['ai', 'ml', 'machine-learning', 'llm', 'gpt', 'claude', 'openai', 'neural'],
    science: [
      'bioinformatics',
      'genomics',
      'proteomics',
      'biology',
      'single-cell',
      'sequencing',
      'computational-biology',
    ],
    other: [],
  }

  for (const tag of normalizedTags) {
    for (const [category, keywords] of Object.entries(categoryKeywords)) {
      if (keywords.includes(tag)) {
        return category as SkillCategory
      }
    }
  }

  return 'other'
}

/**
 * Normalize a category name from the API into a valid SkillCategory.
 *
 * The API (via skills-get edge function) joins skill_categories and returns
 * display names from the categories table. Those names drift from the
 * lowercase SkillCategory enum in three ways:
 *   - Case: "Database" / "AI/ML" / "Other" vs "database" / "ai-ml" / "other"
 *   - Separator: "AI/ML" uses slash; enum uses dash
 *   - Pluralization: "integrations" (DB) vs "integration" (enum)
 *
 * Returns null when the input is missing or not mappable, letting the caller
 * fall back to tag-based inference without laundering garbage into the enum.
 *
 * @param name - Raw category name from API response
 * @returns Valid SkillCategory, or null when not mappable
 *
 * @example
 * normalizeApiCategory('Database')       // 'database'
 * normalizeApiCategory('AI/ML')          // 'ai-ml'
 * normalizeApiCategory('integrations')   // 'integration'
 * normalizeApiCategory('product')        // null (not in enum)
 * normalizeApiCategory(undefined)        // null
 */
export function normalizeApiCategory(name: string | undefined | null): SkillCategory | null {
  if (!name) return null

  const normalized = name.toLowerCase().replace(/\//g, '-')

  if (VALID_CATEGORIES.includes(normalized as SkillCategory)) {
    return normalized as SkillCategory
  }

  if (normalized.endsWith('s')) {
    const singular = normalized.slice(0, -1)
    if (VALID_CATEGORIES.includes(singular as SkillCategory)) {
      return singular as SkillCategory
    }
  }

  return null
}

/**
 * SMI-7284: pick the category to show for an API skill from its registry
 * categories (`skill_categories`, returned by skills-search and skills-get).
 * The one implementation for search, get_skill and skill_compare, so the three
 * tools normalise and fall back the same way. Only search passes `requested`,
 * so for a multi-category skill a filtered search can show a different (also
 * valid) category than get_skill does.
 *
 * - Names outside the enum (e.g. `product`) are skipped, so an unmappable
 *   first name doesn't hide a valid second one.
 * - When `requested` is among the mapped names it wins: a skill can belong to
 *   several categories, the API doesn't order them, and a filtered search
 *   should show the category it matched on.
 * - Returns null when nothing maps, so the caller falls back to tags.
 */
export function pickRegistryCategory(
  names: readonly string[] | undefined | null,
  requested?: SkillCategory
): SkillCategory | null {
  if (!names) return null
  const mapped = names
    .map((name) => normalizeApiCategory(name))
    .filter((c): c is SkillCategory => c !== null)
  if (requested !== undefined && mapped.includes(requested)) return requested
  return mapped[0] ?? null
}

/**
 * Get trust badge string for display.
 *
 * Returns a formatted badge string for terminal/CLI display
 * based on the skill's trust tier.
 * SMI-1809: Added 'local' badge for local skills.
 *
 * @param tier - Trust tier value
 * @returns Formatted badge string (e.g., '[VERIFIED]')
 *
 * @example
 * getTrustBadge('verified') // '[VERIFIED]'
 * getTrustBadge('community') // '[COMMUNITY]'
 * getTrustBadge('local') // '[LOCAL]'
 */
export function getTrustBadge(tier: MCPTrustTier): string {
  const badges: Record<MCPTrustTier, string> = {
    official: '[OFFICIAL]', // SMI-5205: Platform/partner badge
    verified: '[VERIFIED]',
    community: '[COMMUNITY]',
    experimental: '[EXPERIMENTAL]',
    curated: '[CURATED]',
    unknown: '[UNKNOWN]',
    local: '[LOCAL]',
    unverified: '[UNVERIFIED]', // SMI-5205: Public alias for unknown
  }
  return badges[tier] ?? '[UNKNOWN]'
}

/**
 * SMI-2760: Canonical IDE slug list for compatibility validation.
 * KNOWN_IDES / KNOWN_LLMS — versioned enum, updated as the ecosystem evolves.
 * To add new values: update this array and bump the SMI-2760 Linear issue.
 *
 * Note: 'vscode' = GitHub Copilot Chat (highest market share). 'codex' removed — deprecated/rebranded.
 */
export const KNOWN_IDES: readonly string[] = [
  'claude-code',
  'cursor',
  'roo',
  'kiro',
  'windsurf',
  'vscode',
] as const

/**
 * SMI-2760: Canonical LLM slug list for compatibility validation.
 * @see KNOWN_IDES for update process.
 */
export const KNOWN_LLMS: readonly string[] = [
  'claude',
  'gpt-4o',
  'gpt-4.1',
  'gemini',
  'o3',
  'o4-mini',
] as const
