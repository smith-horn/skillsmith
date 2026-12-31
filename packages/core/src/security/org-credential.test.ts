/**
 * SMI-7372 PR 1b: the client-side helpers around the twin predicates. The predicates
 * themselves are pinned against the edge and website copies by
 * scripts/tests/org-credential-parity.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  ORG_CREDENTIAL_REASON,
  OrgCredentialNotAcceptedError,
  assertNotOrgCredential,
  isOrgCredential,
  personalCredentialOrUndefined,
  resetOrgCredentialWarningsForTest,
} from './org-credential.js'
import { redactSensitiveData } from '../logging/redact.js'

const ORG = 'sk_org_' + 'Ab3_-xY9' + 'q'.repeat(35)
const LIVE = 'sk_live_' + 'A'.repeat(43)

describe('isOrgCredential (credential-slot values)', () => {
  it.each([
    ['bare org key', ORG, true],
    ['Bearer org key', 'Bearer ' + ORG, true],
    ['glued to a word', 'x' + ORG, true],
    ['upper case', 'SK_ORG_' + 'a'.repeat(43), true],
    ['live key', LIVE, false],
    ['live key whose body contains sk_org_', 'sk_live_AAAAsk_org_' + 'A'.repeat(32), false],
    ['jwt', 'eyJhbGciOi.eyJzdWIi.sig', false],
    ['empty', '', false],
    ['undefined', undefined, false],
  ])('%s -> %s', (_name, value, expected) => {
    expect(isOrgCredential(value)).toBe(expected)
  })
})

describe('assertNotOrgCredential', () => {
  it('throws a typed error that names the field and never the value', () => {
    let caught: unknown
    try {
      assertNotOrgCredential(ORG, 'a personal API key')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(OrgCredentialNotAcceptedError)
    const err = caught as OrgCredentialNotAcceptedError
    expect(err.code).toBe(ORG_CREDENTIAL_REASON)
    expect(err.field).toBe('a personal API key')
    expect(err.message).toContain('a personal API key')
    expect(err.message).not.toContain(ORG.slice(7))
    // The guidance survives log redaction: it names no bare `sk_org_`/`sk_live_` prefix.
    expect(redactSensitiveData(err.message)).toBe(err.message)
  })

  it('accepts a personal key and an absent value (positive controls)', () => {
    expect(() => assertNotOrgCredential(LIVE, 'a personal API key')).not.toThrow()
    expect(() => assertNotOrgCredential(undefined, 'a personal API key')).not.toThrow()
  })
})

describe('personalCredentialOrUndefined', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    resetOrgCredentialWarningsForTest()
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => warn.mockRestore())

  it('returns undefined for an org credential and warns once per source, without the value', () => {
    expect(personalCredentialOrUndefined(ORG, 'SKILLSMITH_API_KEY')).toBeUndefined()
    expect(personalCredentialOrUndefined(ORG, 'SKILLSMITH_API_KEY')).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    const printed = String(warn.mock.calls[0][0])
    expect(printed).toContain('SKILLSMITH_API_KEY')
    expect(printed).not.toContain(ORG.slice(7))
    expect(redactSensitiveData(printed)).toBe(printed)

    expect(personalCredentialOrUndefined(ORG, 'another source')).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('passes a personal key and an absent value through unchanged, silently', () => {
    expect(personalCredentialOrUndefined(LIVE, 'SKILLSMITH_API_KEY')).toBe(LIVE)
    expect(personalCredentialOrUndefined(undefined, 'SKILLSMITH_API_KEY')).toBeUndefined()
    expect(personalCredentialOrUndefined(null, 'SKILLSMITH_API_KEY')).toBeNull()
    expect(warn).not.toHaveBeenCalled()
  })
})
