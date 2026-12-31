/**
 * SMI-7372 PR 1b (D9): the device-login session store never holds, loads or refreshes
 * an org credential (`sk_org_`). Same mocks as token-credentials.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync, writeFileSync } from 'fs'

vi.mock('fs', () => ({
  existsSync: vi.fn(() => true),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  chmodSync: vi.fn(),
  mkdirSync: vi.fn(),
}))
vi.mock('os', () => ({ homedir: vi.fn(() => '/mock-home') }))
vi.mock('./index.js', () => ({ ensureConfigDir: vi.fn() }))
vi.mock('./config-atomic-write.js', () => ({
  acquireConfigLock: vi.fn(() => vi.fn()),
  atomicWriteFile: vi.fn(),
}))
vi.mock('../api/utils.js', () => ({ PRODUCTION_ANON_KEY: 'test-anon-key' }))

const keytarDefault: Record<
  'setPassword' | 'getPassword' | 'deletePassword',
  ReturnType<typeof vi.fn>
> = { setPassword: vi.fn(), getPassword: vi.fn(), deletePassword: vi.fn() }
vi.mock('@isaacs/keytar', () => ({ default: keytarDefault }))

const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal('fetch', fetchMock)

import {
  loadCredentials,
  refreshAccessToken,
  storeCredentials,
  type TokenCredentials,
} from './token-credentials.js'
import { OrgCredentialNotAcceptedError } from '../security/org-credential.js'

const ORG = 'sk_org_' + 'Ab3_-xY9' + 'q'.repeat(35)
const LIVE = 'sk_live_' + 'A'.repeat(43)
const creds = (over: Partial<TokenCredentials>): TokenCredentials => ({
  accessToken: 'eyJhbGciOi.eyJzdWIi.sig',
  refreshToken: 'rt_valid_refresh',
  expiresAt: 9999999999000,
  version: 2,
  ...over,
})
const stored = (obj: Record<string, unknown>): void => {
  vi.mocked(readFileSync).mockReturnValue(JSON.stringify(obj))
}

beforeEach(() => {
  vi.clearAllMocks()
  fetchMock.mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(readFileSync).mockReturnValue('{}')
  keytarDefault.setPassword.mockResolvedValue(undefined)
  keytarDefault.getPassword.mockResolvedValue(null)
})

describe('storeCredentials', () => {
  it.each([
    ['accessToken', { accessToken: ORG }],
    ['refreshToken', { refreshToken: ORG }],
    ['apiKey', { apiKey: ORG }],
  ])('refuses an org credential in %s and writes nothing', async (_field, over) => {
    await expect(storeCredentials(creds(over))).rejects.toBeInstanceOf(
      OrgCredentialNotAcceptedError
    )
    expect(keytarDefault.setPassword).not.toHaveBeenCalled()
    expect(writeFileSync).not.toHaveBeenCalled()
  })

  it('keeps an org apiKey already in the file (never deletes it)', async () => {
    stored({ apiKey: ORG, other: 'kept' })
    await storeCredentials(creds({}))
    const written = JSON.parse(vi.mocked(writeFileSync).mock.calls[0][1] as string)
    expect(written.apiKey).toBe(ORG)
    expect(written.other).toBe('kept')
  })

  it('keeps a personal apiKey already in the file (control)', async () => {
    stored({ apiKey: LIVE })
    await storeCredentials(creds({}))
    const written = JSON.parse(vi.mocked(writeFileSync).mock.calls[0][1] as string)
    expect(written.apiKey).toBe(LIVE)
  })

  it('stores a normal session (positive control)', async () => {
    await storeCredentials(creds({ apiKey: LIVE }))
    expect(keytarDefault.setPassword).toHaveBeenCalled()
    expect(writeFileSync).toHaveBeenCalled()
  })
})

describe('loadCredentials', () => {
  const base = { version: 2, accessToken: 'eyJ.a.b', expiresAt: 9999999999000 }

  it('returns no session when the stored access token is an org credential', async () => {
    stored({ ...base, accessToken: ORG, refreshToken: 'rt_valid_refresh' })
    expect(await loadCredentials()).toBeNull()
  })

  it('returns no session when the stored refresh token is an org credential', async () => {
    stored({ ...base, refreshToken: ORG })
    expect(await loadCredentials()).toBeNull()
  })

  it('drops an org credential in the legacy apiKey field and keeps the session', async () => {
    stored({ ...base, refreshToken: 'rt_valid_refresh', apiKey: ORG })
    const loaded = await loadCredentials()
    expect(loaded?.accessToken).toBe('eyJ.a.b')
    expect(loaded?.apiKey).toBeUndefined()
  })

  it('loads a normal session with its personal apiKey (positive control)', async () => {
    stored({ ...base, refreshToken: 'rt_valid_refresh', apiKey: LIVE })
    expect((await loadCredentials())?.apiKey).toBe(LIVE)
  })
})

describe('refreshAccessToken', () => {
  it('never POSTs an org credential to Supabase Auth', async () => {
    expect(await refreshAccessToken(ORG)).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('POSTs a normal refresh token (positive control)', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_in: 60 }))
    )
    expect(await refreshAccessToken('rt_valid_refresh')).not.toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
