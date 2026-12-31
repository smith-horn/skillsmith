/**
 * SMI-7372 PR 1b (D9): core config never reads, stores or saves an org credential
 * (`sk_org_`) as a personal API key. Read paths treat it as absent and fall through;
 * write paths throw OrgCredentialNotAcceptedError and write nothing.
 *
 * Uses a temp HOME per test (the same isolation as index.test.ts) and a mocked keyring.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import * as os from 'os'
import * as path from 'path'

vi.mock('@isaacs/keytar', () => ({
  default: { setPassword: vi.fn(), getPassword: vi.fn(), deletePassword: vi.fn() },
}))
const keytarMod = await vi.importMock<{
  default: { setPassword: ReturnType<typeof vi.fn>; getPassword: ReturnType<typeof vi.fn> }
}>('@isaacs/keytar')
const keytar = keytarMod.default

import { getApiKey, getAuthStatus, saveConfig, storeApiKey } from './index.js'
import { OrgCredentialNotAcceptedError } from '../security/org-credential.js'

const ORG = 'sk_org_' + 'Ab3_-xY9' + 'q'.repeat(35)
const LIVE = 'sk_live_' + 'A'.repeat(43)

let home: string
let originalHome: string | undefined
let originalEnvKey: string | undefined
let warn: ReturnType<typeof vi.spyOn>

function configPath(): string {
  return path.join(home, '.skillsmith', 'config.json')
}
function writeConfig(obj: Record<string, unknown>): void {
  mkdirSync(path.join(home, '.skillsmith'), { recursive: true })
  writeFileSync(configPath(), JSON.stringify(obj))
}

beforeEach(() => {
  vi.clearAllMocks()
  keytar.setPassword.mockResolvedValue(undefined)
  home = path.join(os.tmpdir(), `smi7372-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  originalHome = process.env.HOME
  originalEnvKey = process.env.SKILLSMITH_API_KEY
  process.env.HOME = home
  delete process.env.SKILLSMITH_API_KEY
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  process.env.HOME = originalHome
  if (originalEnvKey === undefined) delete process.env.SKILLSMITH_API_KEY
  else process.env.SKILLSMITH_API_KEY = originalEnvKey
  warn.mockRestore()
  rmSync(home, { recursive: true, force: true })
})

describe('getApiKey', () => {
  it('skips an org credential in SKILLSMITH_API_KEY and falls through to the config file', () => {
    process.env.SKILLSMITH_API_KEY = ORG
    writeConfig({ apiKey: LIVE })
    expect(getApiKey()).toBe(LIVE)
  })

  it('returns undefined for an org credential in the config file', () => {
    writeConfig({ apiKey: ORG })
    expect(getApiKey()).toBeUndefined()
  })

  it('still returns a personal key from the env (positive control)', () => {
    process.env.SKILLSMITH_API_KEY = LIVE
    writeConfig({ apiKey: ORG })
    expect(getApiKey()).toBe(LIVE)
  })
})

describe('saveConfig', () => {
  it('throws for an org credential and leaves the config file untouched', () => {
    writeConfig({ apiKey: LIVE, debug: true })
    const before = readFileSync(configPath(), 'utf8')
    expect(() => saveConfig({ apiKey: ORG })).toThrow(OrgCredentialNotAcceptedError)
    expect(readFileSync(configPath(), 'utf8')).toBe(before)
  })

  it('keeps an org credential already in the file (never deletes it), and reads still ignore it', () => {
    writeConfig({ apiKey: ORG, debug: true })
    saveConfig({ debug: false })
    const saved = JSON.parse(readFileSync(configPath(), 'utf8'))
    expect(saved.apiKey).toBe(ORG)
    expect(saved.debug).toBe(false)
    expect(getApiKey()).toBeUndefined()
  })

  it('keeps a personal key already in the file when merging (control)', () => {
    writeConfig({ apiKey: LIVE, debug: true })
    saveConfig({ debug: false })
    expect(JSON.parse(readFileSync(configPath(), 'utf8')).apiKey).toBe(LIVE)
  })

  it('writes a personal key (positive control)', () => {
    saveConfig({ apiKey: LIVE })
    expect(JSON.parse(readFileSync(configPath(), 'utf8')).apiKey).toBe(LIVE)
  })
})

describe('getAuthStatus', () => {
  it('agrees with getApiKey: a live-format value carrying an org key is not authenticated', async () => {
    // Passes isValidApiKeyFormat (sk_live_ + 93 base64url chars) yet contains an org key.
    writeConfig({ apiKey: LIVE + ORG })
    expect(getApiKey()).toBeUndefined()
    expect((await getAuthStatus()).authenticated).toBe(false)
  })

  it('does the same for SKILLSMITH_API_KEY', async () => {
    process.env.SKILLSMITH_API_KEY = LIVE + ORG
    expect((await getAuthStatus()).authenticated).toBe(false)
  })

  it('does the same for the OS keyring', async () => {
    keytar.getPassword.mockResolvedValueOnce(LIVE + ORG)
    expect((await getAuthStatus()).authenticated).toBe(false)
  })

  it('reports a personal key in the keyring as authenticated (control)', async () => {
    keytar.getPassword.mockResolvedValueOnce(LIVE)
    expect((await getAuthStatus()).source).toBe('keyring')
  })

  it('reports a personal key in the config file as authenticated (control)', async () => {
    writeConfig({ apiKey: LIVE })
    const status = await getAuthStatus()
    expect(status.authenticated).toBe(true)
    expect(status.source).toBe('config')
  })
})

describe('storeApiKey', () => {
  it('throws for an org credential before the keyring or the config file sees it', async () => {
    await expect(storeApiKey(ORG)).rejects.toBeInstanceOf(OrgCredentialNotAcceptedError)
    expect(keytar.setPassword).not.toHaveBeenCalled()
    expect(existsSync(configPath())).toBe(false)
  })

  it('stores a personal key in the keyring (positive control)', async () => {
    await storeApiKey(LIVE)
    expect(keytar.setPassword).toHaveBeenCalledWith('skillsmith-cli', 'api-key', LIVE)
  })
})
