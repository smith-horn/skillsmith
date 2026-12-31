/**
 * Shared Configuration Module
 * @module @skillsmith/core/config
 *
 * SMI-1851: Shared Config Module
 * SMI-2714: CLI Login Device Flow - credential storage
 *
 * Provides cross-platform configuration loading from:
 * - Environment variables (highest precedence)
 * - ~/.skillsmith/config.json
 * - OS keyring (via @isaacs/keytar, optional)
 *
 * @example
 * ```typescript
 * import { loadConfig, getApiKey, saveConfig } from '@skillsmith/core/config'
 *
 * // Load full config
 * const config = loadConfig()
 *
 * // Get API key (env var takes precedence)
 * const apiKey = getApiKey()
 *
 * // Save config (creates file with 0600 permissions)
 * saveConfig({ apiKey: 'sk_live_...' })
 *
 * // Store API key (tries keyring first, falls back to config file)
 * await storeApiKey('sk_live_...')
 *
 * // Get auth status
 * const status = await getAuthStatus()
 * ```
 */

import { homedir } from 'os'
import { join } from 'path'
import { existsSync, readFileSync, mkdirSync, chmodSync } from 'fs'
import { acquireConfigLock, atomicWriteFile } from './config-atomic-write.js'
import {
  assertNotOrgCredential,
  isOrgCredential,
  personalCredentialOrUndefined,
} from '../security/org-credential.js'

/**
 * Skillsmith configuration schema
 */
export interface SkillsmithConfig {
  /** API key for authenticated requests (sk_live_...) */
  apiKey?: string
  /** API base URL override */
  apiBaseUrl?: string
  /** Enable debug logging */
  debug?: boolean
  /** Telemetry settings */
  telemetry?: {
    /** Enable telemetry (default: false, opt-in) */
    enabled?: boolean
    /**
     * Stable per-install identifier (SMI-5531): `sha256(randomUUID())`,
     * generated unconditionally, decoupled from `SKILLSMITH_TELEMETRY_ENABLED`
     * / `POSTHOG_API_KEY`. See `getOrCreateInstallId()` in `./device-identity.ts`.
     */
    installId?: string
  }
  /** Sync settings */
  sync?: {
    /** Enable background sync */
    enabled?: boolean
    /** Sync interval in milliseconds */
    intervalMs?: number
  }
  /** Cross-harness inventory sync state (SMI-5391). */
  inventory?: {
    /** Stable client-generated device UUID (v4). */
    deviceId?: string
    /** Optional user-facing device label. */
    deviceLabel?: string
    /** ISO timestamp of the last successful inventory push (auto-push throttle). */
    lastPushAt?: string
  }
  /** Continuous-audit email digest state (SMI-5541). */
  audit?: {
    /** ISO timestamp of the last background digest attempt (auto-notify throttle). */
    lastNotifyAt?: string
    /**
     * sha256 of the findings in the last digest we successfully emailed —
     * client-side dedup so an identical picture is not re-emailed every day.
     */
    lastDigestHash?: string
  }
  defaultScope?: Record<string, 'global' | 'workspace'> // ADR-139: per-client install-scope default
}

/** Default config directory name */
const CONFIG_DIR = '.skillsmith'

/** Default config file name */
const CONFIG_FILE = 'config.json'

/** Default cache subdirectory name (sibling to config; SMI-4577) */
const CACHE_SUBDIR = 'cache'

// ============================================================================
// Config file helpers
// ============================================================================

/**
 * Get the config directory path
 * Cross-platform: uses os.homedir()
 *
 * @returns Absolute path to ~/.skillsmith/
 */
export function getConfigDir(): string {
  return join(homedir(), CONFIG_DIR)
}

/**
 * Get the config file path
 *
 * @returns Absolute path to ~/.skillsmith/config.json
 */
export function getConfigPath(): string {
  return join(getConfigDir(), CONFIG_FILE)
}

/**
 * Ensure config directory exists with secure permissions
 * Creates ~/.skillsmith/ if it doesn't exist
 */
export function ensureConfigDir(): void {
  const configDir = getConfigDir()
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
  }
}

/**
 * Get the cache directory path (~/.skillsmith/cache).
 *
 * SMI-4577: First-class artifact directory for cached HNSW indexes,
 * model metadata, and similar machine-generated state. mkdir-on-first-call
 * mirrors the pattern used by `getConfigDir()`/`ensureConfigDir()`.
 *
 * The pathValidation allow-list (`packages/core/src/security/pathValidation.ts`)
 * already covers `~/.skillsmith` and therefore transitively allows this subtree.
 *
 * @returns Absolute path to ~/.skillsmith/cache/
 */
export function getCacheDir(): string {
  // SMI-4691: SKILLSMITH_CACHE_DIR_OVERRIDE allows test isolation on macOS where
  // os.homedir() resolves via getpwuid() and ignores process.env.HOME mutations.
  const override = process.env.SKILLSMITH_CACHE_DIR_OVERRIDE
  const cacheDir =
    override && override.length > 0 ? override : join(homedir(), CONFIG_DIR, CACHE_SUBDIR)
  if (!existsSync(cacheDir)) {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
  }
  return cacheDir
}

/**
 * Load configuration from ~/.skillsmith/config.json
 *
 * @returns Parsed config or empty object if file doesn't exist
 */
export function loadConfig(): SkillsmithConfig {
  const configPath = getConfigPath()

  if (!existsSync(configPath)) {
    return {}
  }

  try {
    const configData = readFileSync(configPath, 'utf-8')
    return JSON.parse(configData) as SkillsmithConfig
  } catch {
    // Silently ignore parse errors, return empty config
    return {}
  }
}

/**
 * Save configuration to ~/.skillsmith/config.json
 * Creates the file with 0600 permissions (owner read/write only)
 *
 * SMI-5531: serialized under a cross-process lock ({@link acquireConfigLock})
 * and written atomically (temp-file + rename, {@link atomicWriteFile}) —
 * closes a lost-update race (two concurrent writers each dropping the
 * other's key) and a torn-write race under a bare `writeFileSync`.
 * `existingConfig` is (re-)read AFTER the lock is acquired, not before, or a
 * writer that read stale state while waiting would reintroduce the same
 * lost-update bug.
 *
 * @param config - Configuration to save (merged with existing)
 * @param options - Save options
 */
export function saveConfig(
  config: Partial<SkillsmithConfig>,
  options: { merge?: boolean } = { merge: true }
): void {
  // SMI-7372 PR 1b: an org credential is never written to the config file.
  assertNotOrgCredential(config.apiKey, 'the config apiKey')
  ensureConfigDir()

  const configPath = getConfigPath()
  const release = acquireConfigLock(configPath)
  try {
    let existingConfig: SkillsmithConfig = {}

    if (options.merge && existsSync(configPath)) {
      existingConfig = loadConfig()
      // SMI-7372 PR 1b: an org credential already in the file is dropped, not rewritten.
      if (isOrgCredential(existingConfig.apiKey)) delete existingConfig.apiKey
    }

    // Remove undefined values so they are omitted from JSON output
    const updates = Object.fromEntries(
      Object.entries(config).filter(([, v]) => v !== undefined)
    ) as Partial<SkillsmithConfig>

    // Explicit undefined fields are deletions — remove them from existing config
    const deletions = Object.keys(config).filter(
      (k) => config[k as keyof SkillsmithConfig] === undefined
    )
    const cleaned = { ...existingConfig }
    for (const key of deletions) {
      delete cleaned[key as keyof SkillsmithConfig]
    }

    const mergedConfig = { ...cleaned, ...updates }
    const configJson = JSON.stringify(mergedConfig, null, 2)

    atomicWriteFile(configPath, configJson, 0o600)
  } finally {
    release()
  }

  // Ensure permissions are set correctly (belt-and-braces — atomicWriteFile
  // already chmods the file itself; in case the file existed pre-migration).
  try {
    chmodSync(configPath, 0o600)
  } catch {
    // Ignore chmod errors on Windows
  }
}

/**
 * Get API key with precedence: env var > config file
 *
 * Checks in order:
 * 1. SKILLSMITH_API_KEY environment variable
 * 2. ~/.skillsmith/config.json apiKey field
 *
 * SMI-7372: a source holding an org credential (sk_org_) is skipped as if empty.
 *
 * @returns API key or undefined if not configured
 */
export function getApiKey(): string | undefined {
  // Environment variable takes precedence
  // SMI-7372 PR 1b: an org credential in either slot counts as absent.
  const envKey = personalCredentialOrUndefined(process.env.SKILLSMITH_API_KEY, 'SKILLSMITH_API_KEY')
  if (envKey) {
    return envKey
  }

  // Fall back to config file
  const config = loadConfig()
  return personalCredentialOrUndefined(config.apiKey, 'the apiKey in ~/.skillsmith/config.json')
}

/**
 * Get API base URL with precedence: env var > config file > default
 *
 * @param defaultUrl - Default URL if not configured
 * @returns API base URL
 */
export function getApiBaseUrl(defaultUrl = 'https://api.skillsmith.app'): string {
  const envUrl = process.env.SKILLSMITH_API_URL
  if (envUrl) {
    return envUrl
  }

  const config = loadConfig()
  return config.apiBaseUrl || defaultUrl
}

/**
 * Check if debug mode is enabled
 *
 * @returns true if debug is enabled via env var or config
 */
export function isDebugEnabled(): boolean {
  if (process.env.SKILLSMITH_DEBUG === 'true' || process.env.SKILLSMITH_DEBUG === '1') {
    return true
  }

  const config = loadConfig()
  return config.debug === true
}

/**
 * Check if telemetry is enabled (opt-in, default false)
 *
 * @returns true if telemetry is explicitly enabled
 */
export function isTelemetryEnabled(): boolean {
  if (process.env.SKILLSMITH_TELEMETRY_ENABLED === 'true') {
    return true
  }
  if (process.env.SKILLSMITH_TELEMETRY_ENABLED === 'false') {
    return false
  }

  const config = loadConfig()
  return config.telemetry?.enabled === true
}

/**
 * Validate API key format.
 *
 * Expected format: sk_live_ followed by 32-128 alphanumeric/dash/underscore chars.
 * The 200-char pre-check is a ReDoS guard per security standards.
 *
 * @param key - API key to validate
 * @returns true if key has valid format (sk_live_...)
 */
export function isValidApiKeyFormat(key: string): boolean {
  if (key.length > 200) return false // ReDoS guard
  return /^sk_live_[A-Za-z0-9_-]{32,128}$/.test(key)
}

// Credential storage (SMI-2714) lives in api-key-storage.ts (SMI-7372 PR 1b split).
export { storeApiKey, clearApiKey, getAuthStatus } from './api-key-storage.js'
