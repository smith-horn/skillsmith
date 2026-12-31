/**
 * SMI-7372 PR 1b (D9): SkillsmithApiClient never puts an org credential (`sk_org_`)
 * in either personal slot, so it can never be sent as X-API-Key or Authorization.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SkillsmithApiClient } from './client.js'
import { OrgCredentialNotAcceptedError } from '../security/org-credential.js'

const ORG = 'sk_org_' + 'Ab3_-xY9' + 'q'.repeat(35)
const LIVE = 'sk_live_' + 'A'.repeat(43)

let originalEnvKey: string | undefined

beforeEach(() => {
  originalEnvKey = process.env.SKILLSMITH_API_KEY
  delete process.env.SKILLSMITH_API_KEY
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  if (originalEnvKey === undefined) delete process.env.SKILLSMITH_API_KEY
  else process.env.SKILLSMITH_API_KEY = originalEnvKey
  vi.restoreAllMocks()
})

describe('SkillsmithApiClient personal-credential slots', () => {
  it('treats an org credential passed as apiKey as absent', () => {
    const client = new SkillsmithApiClient({ apiKey: ORG, offlineMode: true })
    expect(client.hasPersonalApiKey()).toBe(false)
    expect(client.getAuthMode()).toBe('anonymous')
  })

  it('treats an org credential in SKILLSMITH_API_KEY as absent', () => {
    process.env.SKILLSMITH_API_KEY = ORG
    const client = new SkillsmithApiClient({ offlineMode: true })
    expect(client.hasPersonalApiKey()).toBe(false)
  })

  it('falls through to SKILLSMITH_API_KEY when config.apiKey is an org credential', () => {
    process.env.SKILLSMITH_API_KEY = LIVE
    const client = new SkillsmithApiClient({ apiKey: ORG, offlineMode: true })
    expect(client.getAuthMode()).toBe('personal')
  })

  it('treats an org credential passed as jwtToken as absent', () => {
    const client = new SkillsmithApiClient({ jwtToken: ORG, offlineMode: true })
    expect(client.getAuthMode()).not.toBe('jwt')
  })

  it('setJwtToken refuses an org credential and keeps the previous token', () => {
    const client = new SkillsmithApiClient({ jwtToken: 'eyJ.a.b', offlineMode: true })
    expect(() => client.setJwtToken(ORG)).toThrow(OrgCredentialNotAcceptedError)
    expect(client.getAuthMode()).toBe('jwt')
  })

  it('keeps a personal key and a JWT (positive controls)', () => {
    expect(new SkillsmithApiClient({ apiKey: LIVE, offlineMode: true }).getAuthMode()).toBe(
      'personal'
    )
    const client = new SkillsmithApiClient({ offlineMode: true })
    client.setJwtToken('eyJ.a.b')
    expect(client.getAuthMode()).toBe('jwt')
  })
})
