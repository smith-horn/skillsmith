/**
 * Legacy API-key credential storage (SMI-2714): OS keyring with a config-file
 * fallback. Split out of config/index.ts (SMI-7372 PR 1b) to keep that file
 * under the 500-line limit; config/index.ts re-exports everything public here.
 */

import { assertNotOrgCredential, isOrgCredential } from '../security/org-credential.js'
// A cycle with config/index.ts (which re-exports this module), safe because both sides use
// the other only at call time, never at module top level; token-credentials.ts does the same.
import { isValidApiKeyFormat, loadConfig, saveConfig } from './index.js'

// ============================================================================
// Keyring integration (SMI-2714)
// @isaacs/keytar is optional — gracefully absent in Docker/CI environments.
// We use a structural interface to avoid a hard dependency on the types package.
// ============================================================================

/**
 * Structural interface matching @isaacs/keytar's public API.
 * Avoids importing the types package in core (keytar is optional in cli).
 */
interface KeytarLike {
  setPassword(service: string, account: string, password: string): Promise<void>
  getPassword(service: string, account: string): Promise<string | null>
  deletePassword(service: string, account: string): Promise<boolean>
}

/** Lazy-loaded keytar module; null means unavailable */
let keytarModule: KeytarLike | null | undefined = undefined

/**
 * Lazily import @isaacs/keytar and cache the result.
 * Returns null if the module is unavailable (CI, Docker, unsupported platform).
 */
async function getKeytar(): Promise<KeytarLike | null> {
  if (keytarModule !== undefined) return keytarModule
  try {
    // @ts-expect-error — @isaacs/keytar is an optional dependency with no type declarations
    // in @skillsmith/core. We use a structural interface (KeytarLike) to type the
    // result. The import is a standard dynamic import so Vitest can intercept it.
    const mod = (await import('@isaacs/keytar')) as { default?: KeytarLike } & KeytarLike
    keytarModule = mod.default ?? mod
  } catch {
    keytarModule = null
  }
  return keytarModule
}

/** Service name used in the OS keyring */
const KEYTAR_SERVICE = 'skillsmith-cli'

/** Account key used in the OS keyring */
const KEYTAR_ACCOUNT = 'api-key'

// ============================================================================
// Credential storage (SMI-2714)
// ============================================================================

/**
 * Store an API key securely.
 *
 * @deprecated Use storeCredentials() from config/token-credentials.ts for the
 * new device-code flow (SMI-4402). This wrapper will be removed in 2 minor
 * releases (Wave 4 / SMI-4403).
 *
 * Attempts to use the OS keyring first (via @isaacs/keytar).
 * Falls back to saving in ~/.skillsmith/config.json when keyring is unavailable.
 *
 * @param apiKey - The API key to store (must pass isValidApiKeyFormat)
 */
export async function storeApiKey(apiKey: string): Promise<void> {
  // SMI-7372 PR 1b: refuse before the keyring or the config file sees it.
  assertNotOrgCredential(apiKey, 'a personal API key')
  console.warn(
    '[skillsmith] Deprecated: storeApiKey() will be removed in a future version. ' +
      'Use storeCredentials() from the device-code login flow.'
  )
  const keytar = await getKeytar()
  if (keytar) {
    try {
      await keytar.setPassword(KEYTAR_SERVICE, KEYTAR_ACCOUNT, apiKey)
      return
    } catch {
      // Keyring failed — fall through to config file
    }
  }
  saveConfig({ apiKey })
}

/**
 * Clear the stored API key from all storage locations.
 *
 * Attempts to delete from the OS keyring AND removes apiKey from the config file.
 * Returns explicit success/failure info so callers can report partial failures.
 *
 * @returns Result indicating which storage locations were cleared and any errors
 */
export async function clearApiKey(): Promise<{
  success: boolean
  source: string
  error?: string
}> {
  const keyringSources: string[] = []
  let keyringError: string | undefined

  const keytar = await getKeytar()
  if (keytar) {
    try {
      const deleted = await keytar.deletePassword(KEYTAR_SERVICE, KEYTAR_ACCOUNT)
      if (deleted) {
        keyringSources.push('keyring')
      }
    } catch (err) {
      keyringError = err instanceof Error ? err.message : String(err)
    }
  }

  // Always clear from config file — never leave a stale key there
  saveConfig({ apiKey: undefined })
  keyringSources.push('config file')

  if (keyringError) {
    return {
      success: false,
      source: keyringSources.join(' and '),
      error: keyringError,
    }
  }

  return {
    success: true,
    source: keyringSources.join(' and '),
  }
}

/**
 * SMI-7372 PR 1b: a stored value counts as a personal key only when it has the personal-key
 * format and is not an org credential, matching what getApiKey() would actually use.
 */
function isUsablePersonalKey(key: string): boolean {
  return isValidApiKeyFormat(key) && !isOrgCredential(key)
}

/**
 * Get current authentication status.
 *
 * Checks in precedence order:
 * 1. SKILLSMITH_API_KEY environment variable
 * 2. OS keyring (via @isaacs/keytar)
 * 3. ~/.skillsmith/config.json apiKey field
 *
 * @returns Authentication status with masked key prefix and storage source
 */
export async function getAuthStatus(): Promise<{
  authenticated: boolean
  keyPrefix: string | null
  source: 'keyring' | 'config' | 'env' | 'none'
}> {
  // 1. Environment variable (highest precedence)
  const envKey = process.env.SKILLSMITH_API_KEY
  if (envKey && isUsablePersonalKey(envKey)) {
    return {
      authenticated: true,
      keyPrefix: envKey.substring(0, 12),
      source: 'env',
    }
  }

  // 2. OS keyring
  const keytar = await getKeytar()
  if (keytar) {
    try {
      const keyrKey = await keytar.getPassword(KEYTAR_SERVICE, KEYTAR_ACCOUNT)
      if (keyrKey && isUsablePersonalKey(keyrKey)) {
        return {
          authenticated: true,
          keyPrefix: keyrKey.substring(0, 12),
          source: 'keyring',
        }
      }
    } catch {
      // Keyring unavailable or locked — fall through to config file
    }
  }

  // 3. Config file
  const config = loadConfig()
  if (config.apiKey && isUsablePersonalKey(config.apiKey)) {
    return {
      authenticated: true,
      keyPrefix: config.apiKey.substring(0, 12),
      source: 'config',
    }
  }

  return {
    authenticated: false,
    keyPrefix: null,
    source: 'none',
  }
}
