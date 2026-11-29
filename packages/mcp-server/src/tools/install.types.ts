/**
 * @fileoverview Install Tool Types and Constants
 * @module @skillsmith/mcp-server/tools/install.types
 */

import { z } from 'zod'
import type { ScanReport, ScannerOptions } from '@skillsmith/core'
import type { TrustTier } from '@skillsmith/core'
import { CLIENT_IDS, getCanonicalInstallPath, type ClientId } from '@skillsmith/core/install'
import { createLogger } from '@skillsmith/core/logging'
import * as path from 'path'
import * as os from 'os'

const installLogger = createLogger('mcp')

/**
 * SMI-5982 (Wave 6) audit finding: `client`/`alsoLink` below used to hardcode
 * a 5-value literal enum (`claude-code | cursor | copilot | windsurf |
 * agents`) that predates `opencode`/`hermes` (SMI-5456) and `grok`
 * (SMI-5697) — since a `z.enum([...])` literal is NOT derived from the
 * `ClientId` type, the TypeScript compiler never caught this drift, and
 * `installInputSchema.safeParse()` (install.ts) was silently REJECTING
 * `client: "opencode"` / `"hermes"` / `"grok"` over MCP even though the CLI
 * fully supported them. Deriving the enum from `CLIENT_IDS` here (the same
 * source of truth `assertClientId` validates against) closes this class of
 * drift permanently instead of re-appending literals a 4th time.
 */
const CLIENT_ID_ENUM_VALUES = CLIENT_IDS as unknown as [ClientId, ...ClientId[]]

// ============================================================================
// Trust Tier Validation
// ============================================================================

/**
 * SMI-1533: Valid trust tier values
 * SMI-1809: Added 'local' for local skills
 * SMI-7056: all eight `TrustTier` values (adds 'official', 'unverified')
 */
export const VALID_TRUST_TIERS: readonly TrustTier[] = [
  'official',
  'verified',
  'curated',
  'community',
  'local',
  'experimental',
  'unknown',
  'unverified',
]

/**
 * SMI-1533: Validate and normalize trust tier value
 * Returns 'unknown' for invalid or missing values to ensure strictest scanning
 *
 * NOTE: 'verified' tier currently relies on registry data without cryptographic
 * verification. Future enhancement: implement signature verification for
 * Anthropic-verified skills using PKI.
 */
export function validateTrustTier(value: string | null | undefined): TrustTier {
  if (!value) return 'unknown'
  const normalized = value.toLowerCase() as TrustTier
  if (!VALID_TRUST_TIERS.includes(normalized)) return 'unknown'

  // SMI-1533: Log warning for 'verified' tier until PKI is implemented.
  // SMI-7282: through the disk logger, never console.debug, which writes to
  // stdout and corrupted the MCP JSON-RPC stream on every verified install.
  if (normalized === 'verified') {
    installLogger.debug(
      '[install] Trust tier "verified" accepted from registry. ' +
        'Note: Cryptographic signature verification not yet implemented.'
    )
  }

  return normalized
}

// ============================================================================
// Scanner Configuration
// ============================================================================

/**
 * SMI-1533: Security scan configuration per trust tier
 * SMI-1809: Added 'local' tier for local skills
 *
 * - verified: Minimal scanning (trust Anthropic-verified skills)
 * - community: Standard scanning (balanced security)
 * - experimental: Aggressive scanning (highest scrutiny for new/beta skills)
 * - unknown: Most aggressive scanning
 * - local: No scanning (user's own local skills)
 */
export const TRUST_TIER_SCANNER_OPTIONS: Record<TrustTier, ScannerOptions> = {
  official: {
    // SMI-5205: Platform/partner skills with full security review — more permissive than verified
    riskThreshold: 80, // Higher than verified (70); official tier has full Skillsmith security audit
    maxContentLength: 2_000_000, // Allow larger skills
  },
  verified: {
    // Anthropic-verified skills get minimal scanning
    riskThreshold: 70, // Higher threshold - more tolerant
    maxContentLength: 2_000_000, // Allow larger skills
  },
  curated: {
    // SMI-2381: Curated third-party publishers get near-verified scanning
    riskThreshold: 60, // Slightly stricter than verified
    maxContentLength: 2_000_000, // Same size allowance as verified
  },
  community: {
    // Standard scanning for community-reviewed skills
    riskThreshold: 40, // Default threshold
    maxContentLength: 1_000_000,
  },
  local: {
    // SMI-1809: Local skills are user's own - minimal scanning
    riskThreshold: 100, // No risk threshold for local skills
    maxContentLength: 10_000_000, // No size limit for local skills
  },
  experimental: {
    // Aggressive scanning for new/beta skills
    riskThreshold: 25, // Lower threshold - less tolerant
    maxContentLength: 500_000, // Limit skill size
  },
  unknown: {
    // Most aggressive scanning for unknown origins
    riskThreshold: 20, // Very strict
    maxContentLength: 250_000, // Very limited size
  },
  unverified: {
    // SMI-5205: Public alias for unknown — same scanning profile as unknown
    riskThreshold: 20, // Very strict
    maxContentLength: 250_000, // Very limited size
  },
}

// ============================================================================
// Conflict Resolution Types (SMI-1864)
// ============================================================================

/**
 * SMI-1864: Action to take when a conflict is detected during skill update
 */
export type ConflictAction = 'overwrite' | 'merge' | 'cancel'

/**
 * SMI-1864: Information about detected conflicts during skill update
 */
export interface ConflictInfo {
  /** Whether the local skill has been modified since installation */
  hasLocalModifications: boolean
  /** SHA-256 hash of the current local content */
  localHash: string
  /** SHA-256 hash of the upstream (new) content */
  upstreamHash: string
  /** SHA-256 hash of the original content at install time */
  originalHash: string
  /** List of files that have been modified */
  modifiedFiles: string[]
}

/**
 * SMI-1864: Represents a specific conflict within a file during merge
 */
export interface MergeConflict {
  /** Line number where the conflict starts */
  lineNumber: number
  /** Local (user-modified) content */
  local: string
  /** Upstream (new version) content */
  upstream: string
  /** Base (original) content for three-way merge */
  base: string
}

/**
 * SMI-1864: Result of attempting to merge local and upstream changes
 */
export interface MergeResult {
  /** Whether the merge was successful without conflicts */
  success: boolean
  /** The merged content if successful */
  merged?: string
  /** List of conflicts that require manual resolution */
  conflicts?: MergeConflict[]
}

// ============================================================================
// Input/Output Schemas
// ============================================================================

/** Input schema for install tool */
export const installInputSchema = z.object({
  skillId: z
    .string()
    .min(1)
    .max(512, 'skillId exceeds maximum length of 512 chars')
    .describe('Skill ID or GitHub URL'),
  force: z.boolean().default(false).describe('Force reinstall if exists'),
  skipScan: z.boolean().default(false).describe('Skip security scan (not recommended)'),
  /** SMI-1788: Skip optimization transformation */
  skipOptimize: z.boolean().default(false).describe('Skip Skillsmith optimization'),
  /** SMI-1864: Action to take when a conflict is detected during update */
  conflictAction: z
    .enum(['overwrite', 'merge', 'cancel'])
    .optional()
    .describe('Action to take on conflict: overwrite local, merge changes, or cancel'),
  /** SMI-3863 / SMI-7056: Confirm install of a registry skill outside the reviewed trust tiers */
  confirmed: z
    .boolean()
    .default(false)
    .describe(
      'Confirm install despite security warnings. Required for any registry skill whose trust ' +
        'tier is not official, verified, curated, community or local (for example unverified).'
    ),
  /** SMI-4578: target client (defaults to SKILLSMITH_CLIENT env or claude-code) */
  client: z
    .enum(CLIENT_ID_ENUM_VALUES)
    .optional()
    .describe('Target agent (defaults to SKILLSMITH_CLIENT env or claude-code)'),
  /** SMI-4578: additional clients to fan-out into via copy (or symlink with --symlink) */
  alsoLink: z
    .array(z.enum(CLIENT_ID_ENUM_VALUES))
    .default([])
    .describe('Additional clients to fan-out into (default: copy)'),
  /** SMI-4578: use symlinks instead of copies for alsoLink targets */
  symlink: z
    .boolean()
    .default(false)
    .describe('Use relative symlinks instead of copies for alsoLink (POSIX only)'),
  /**
   * SMI-5982 code-review fix #1: this MCP server is long-running, so its own
   * `process.cwd()` is fixed at server launch and generally does NOT track
   * the calling editor/agent's actual project — passing this explicitly is
   * the only reliable way to place a project-scoped companion-agent output
   * (currently only Antigravity's directory-package mode) correctly.
   */
  cwd: z
    .string()
    .min(1, 'cwd must not be empty')
    .refine((v) => path.isAbsolute(v), { message: 'cwd must be an absolute path' })
    .optional()
    .describe(
      "Absolute path to the calling client's actual project/workspace root, used to resolve " +
        'project-scoped companion-agent output (e.g. Antigravity) correctly. Optional for flat, ' +
        'absolute-path clients (unused). REQUIRED for directory-package clients (Antigravity) — ' +
        "this MCP server's own process.cwd() is fixed at server launch and does not track the " +
        "calling editor/agent's real project, so the install fails closed with a clear error " +
        'if omitted rather than silently writing to the wrong directory.'
    ),
  /**
   * ADR-139 (SMI-6274 Wave 4) / GPT-5.6-Sol PR review: explicit install
   * scope, mirroring the CLI's `--scope` flag (rank 1 of ADR-139 point 2's
   * precedence chain). This MCP server is long-running (see `cwd` above) —
   * `SKILLSMITH_SCOPE` (rank 2, read automatically by `resolveScopedSkillsDir`
   * when this is omitted) applies uniformly to EVERY tool call for the
   * server's entire process lifetime, so it cannot express "install THIS
   * skill workspace-scoped, THAT one globally" within one long-lived MCP
   * session the way a per-invocation CLI env var naturally can. A structured
   * per-call parameter closes that gap and gives MCP callers the same
   * per-call precision as the CLI flag, while `SKILLSMITH_SCOPE` remains a
   * valid fallback for MCP client configs that can only set env vars at
   * server-launch time.
   */
  scope: z
    .enum(['global', 'workspace'])
    .optional()
    .describe(
      'Install scope (ADR-139): "workspace" resolves against the nearest ancestor workspace ' +
        "marker or .git root (walked from `cwd` above when provided, else this server's own " +
        "process.cwd()), creating the client's workspace skills directory if none exists yet; " +
        'defaults to SKILLSMITH_SCOPE env, then the per-client ~/.skillsmith/config.json ' +
        'default, then auto-detecting an EXISTING workspace directory, then global.'
    ),
})

export type InstallInput = z.infer<typeof installInputSchema>

/** Output type for install tool */
export interface InstallResult {
  success: boolean
  skillId: string
  installPath: string
  securityReport?: ScanReport
  tips?: string[]
  error?: string
  /** SMI-1533: Trust tier used for security scanning */
  trustTier?: TrustTier
  /** SMI-1788: Optimization info (Skillsmith Optimization Layer) */
  optimization?: OptimizationInfo
  /** SMI-1864: Conflict information when updating an existing skill */
  conflict?: ConflictInfo
  /** SMI-1864: Result of merge operation if conflictAction was 'merge' */
  mergeResult?: MergeResult
  /** SMI-1864: Available actions when a conflict requires user decision */
  requiresAction?: ConflictAction[]
  /** SMI-1895: Path to backup file created during conflict resolution */
  backupPath?: string
  /**
   * SMI-4588 Wave 2 (PR #3, decision #2): Whether the install actually
   * completed. Defaults to mirroring `success` for backwards-compat. Set
   * to `false` when `audit_mode: 'preventative'` blocked the install on a
   * pre-flight namespace collision; the agent must call
   * `apply_namespace_rename` then re-invoke `install_skill`.
   */
  installComplete?: boolean
  /**
   * SMI-4588 Wave 2 (PR #3, decision #2): Blocking-mode envelope. Populated
   * when `audit_mode: 'preventative'` detected a pre-flight namespace
   * collision; carries the auditId, suggestion chain, and remediation hint
   * the agent uses to apply the rename inline.
   */
  pendingCollision?: import('../audit/namespace-audit.types.js').PendingCollision
  /**
   * SMI-4588 Wave 2 (PR #3): Non-blocking namespace warnings. Populated in
   * `power_user` and `governance` modes when a pre-flight collision is
   * detected; the install still proceeds.
   *
   * `warnings: undefined` means the pre-flight ran and found no collision —
   * and ONLY that. SMI-6588: it used to also mean the pre-flight had failed
   * and been silently skipped, which made those two states identical to
   * every caller. A pre-flight that could not run now reports itself through
   * `tips` instead, so this field carries exactly one meaning.
   */
  warnings?: import('../audit/namespace-audit.types.js').NamespaceWarning[]
}

/** Optimization info included in install result */
export interface OptimizationInfo {
  /** Whether skill was optimized */
  optimized: boolean
  /** Sub-skills created (filenames) */
  subSkills?: string[]
  /** Whether companion subagent was generated */
  subagentGenerated?: boolean
  /** Path to generated subagent (if any) */
  subagentPath?: string
  /** Estimated token reduction percentage */
  tokenReductionPercent?: number
  /** Original line count */
  originalLines?: number
  /** Optimized line count */
  optimizedLines?: number
}

// ============================================================================
// Paths
// ============================================================================

// SMI-4578: routes through canonical install path so default-client
// directory is defined in exactly one place.
export const CLAUDE_SKILLS_DIR = getCanonicalInstallPath()
export const SKILLSMITH_DIR = path.join(os.homedir(), '.skillsmith')
export const MANIFEST_PATH = path.join(SKILLSMITH_DIR, 'manifest.json')

// ============================================================================
// Manifest Types
// ============================================================================

/**
 * SMI-1864: Entry for a single installed skill in the manifest
 */
export interface SkillManifestEntry {
  id: string
  name: string
  version: string
  source: string
  /**
   * Absolute path where the skill is installed.
   * Required by type, but runtime JSON may omit it — consumers must guard.
   * @see SMI-3177
   */
  installPath: string
  installedAt: string
  lastUpdated: string
  /** SMI-1864: SHA-256 hash of SKILL.md at install time for modification detection */
  originalContentHash?: string
  /** SMI-skill-version-tracking Wave 1: SHA-256 hash of the content at last update */
  contentHash?: string
  /** SMI-skill-version-tracking Wave 1: Pinned semver (Wave 2: update policy enforcement) */
  pinnedVersion?: string
  /** SMI-skill-version-tracking Wave 1: How updates are handled (Wave 2: enforcement) */
  updatePolicy?: 'auto' | 'manual' | 'never'
  /**
   * SMI-5894 (Wave 1 Step 3): which client this installation targets.
   * Absent on manifest entries written before multi-client re-keying —
   * treat a missing value as the canonical client (`claude-code`), matching
   * `manifestKeyFor()`'s own default. Mirrors the equivalent field on core's
   * own `SkillManifestEntry` (`skill-installation.types.ts`) — this
   * mcp-server-local copy predates that one and was never widened to match
   * until SMI-6343 Wave 3 needed it for the path-unresolved identity signal.
   */
  client?: ClientId
  /**
   * ADR-145 §1: who asserts this entry's identity, independent of `source`
   * — `'registry'` (Skillsmith resolved + installed it) or `'local'` (the
   * user positively asserted this is their own / not registry-tracked).
   * Absent = legacy, no assertion ever recorded (NEVER defaults to
   * `'registry'`). Mirrors core's own `SkillManifestEntry`
   * (`skill-installation.types.ts`) — widened here, same pattern as
   * `client` above, because `apply_manifest_reconcile` (SMI-6343 Wave 4)
   * is the first mcp-server-local reader/writer of this field.
   */
  provenance?: 'local' | 'registry'
  /**
   * ADR-145 §3 / ADR-144 §6: ISO-8601 UTC timestamp of the last successful
   * re-verification of this entry's on-disk content hash against the
   * registry's content hash for the claimed `id`. Written only by
   * `apply_manifest_reconcile`'s `verify` action, only on a hash match.
   */
  verifiedAt?: string
}

export interface SkillManifest {
  version: string
  installedSkills: Record<string, SkillManifestEntry>
}

/** Parsed skill ID components */
export interface ParsedSkillId {
  owner: string
  repo: string
  path: string
  isRegistryId: boolean
}

// SMI-2171: ParsedRepoUrl moved to @skillsmith/core
// Re-export for backward compatibility
export type { ParsedRepoUrl } from '@skillsmith/core'

/** Registry lookup result */
export interface RegistrySkillInfo {
  repoUrl: string
  name: string
  trustTier: TrustTier
  // SMI-2383: Quarantine status from registry
  quarantined?: boolean
  /** SHA-256 hash of SKILL.md at index time for tamper detection */
  contentHash?: string
  /**
   * SMI-6343 Wave 3: the registry's recorded author for this skill id, used
   * by the shared identity-classification module's front-matter-contradiction
   * signal. `null`/absent when the registry has no author on record.
   */
  author?: string | null
}
