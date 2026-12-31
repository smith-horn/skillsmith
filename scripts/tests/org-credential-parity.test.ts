/**
 * SMI-7372 (D1/D2): three-way twin parity. One shared case table runs through
 * the core copy (packages/core/src/security/org-credential.ts, PR 1b), the
 * website copy (packages/website/src/lib/org-credential.ts; the website does not
 * depend on @skillsmith/core) and the edge copy
 * (supabase/functions/_shared/org-credential.ts, no Deno imports). Every case
 * must match the expected value in every copy, so copies drifting together
 * still fail. Core and website always run; edge skips when git-crypt is locked.
 */

import { describe, it, expect } from 'vitest'
import { fileURLToPath } from 'node:url'
import { importDecrypted } from './lib/git-crypt-lock.ts'
import * as web from '../../packages/website/src/lib/org-credential.ts'
import * as core from '../../packages/core/src/security/org-credential.ts'
import { redactSensitiveData } from '../../packages/core/src/logging/redact.ts'

// SMI-7298 / audit Check 80: the edge copy lives under git-crypt-encrypted supabase/functions, so it
// is loaded through importDecrypted, never a static import (a locked lane must skip, not fail).
const SUITE = 'org-credential twin parity (core, web, edge)'
const edge = await importDecrypted(
  fileURLToPath(new URL('../../supabase/functions/_shared/org-credential.ts', import.meta.url)),
  SUITE,
  () => import('../../supabase/functions/_shared/org-credential.ts')
)

const edgeRedact = await importDecrypted(
  fileURLToPath(new URL('../../supabase/functions/_shared/redact-credentials.ts', import.meta.url)),
  SUITE,
  () => import('../../supabase/functions/_shared/redact-credentials.ts')
)

const BODY = 'Ab3_-xY9' + 'q'.repeat(35)
const ORG = 'sk_org_' + BODY
const LIVE = 'sk_live_' + 'Z'.repeat(32)
// A genuine live key (43 char body) whose random body contains `sk_org_`.
const LIVE43 = 'sk_live_' + 'Z'.repeat(43)
const LIVE_WITH_ORG_BODY = 'sk_live_AAAAsk_org_' + 'A'.repeat(32)

const D1: Array<[string, unknown, boolean]> = [
  ['Bearer', 'Bearer ' + ORG, true],
  ['bearer lower', 'bearer ' + ORG, true],
  ['no scheme', ORG, true],
  ['Token scheme', 'Token ' + ORG, true],
  ['trailing junk', 'Bearer ' + ORG + ' junk', true],
  ['combined headers', 'Bearer eyJhbG.x.y, Bearer ' + ORG, true],
  ['comma, no space', 'a,' + ORG, true],
  ['comma, no space Bearer', 'Bearer x,' + ORG, true],
  ['padded', '  ' + ORG, true],
  ['tab', 'Bearer\t' + ORG, true],
  ['truncated', 'sk_org_x', true],
  ['upper case prefix', 'Bearer SK_ORG_' + BODY, true],
  ['double quoted', '"' + ORG + '"', true],
  ['single quoted', "'" + ORG + "'", true],
  ['Bearer double quoted', 'Bearer "' + ORG + '"', true],
  ['parenthesised', '(' + ORG + ')', true],
  ['angle bracketed', '<' + ORG + '>', true],
  ['jwt', 'Bearer eyJhbGciOi.x.y', false],
  ['live', 'Bearer ' + LIVE, false],
  ['live raw', LIVE, false],
  ['embedded in word', 'Bearer risk_org_chart', false],
  ['risk_org_chart', 'risk_org_chart', false],
  ['mysk_org_x', 'mysk_org_x', false],
  ['hyphen glued', '-sk_org_x', false],
  ['underscore glued', '_sk_org_x', false],
  ['null', null, false],
  ['undefined', undefined, false],
  ['number', 42, false],
]

const D2: Array<[string, string | null | undefined, string | null]> = [
  ['strict', 'Bearer eyJ.a.b', 'eyJ.a.b'],
  ['lower scheme + tab', 'bearer\teyJ.a.b', 'eyJ.a.b'],
  ['trailing space', 'Bearer eyJ.a.b  ', 'eyJ.a.b'],
  ['trailing junk', 'Bearer ' + ORG + ' junk', null],
  ['combined', 'Bearer a, Bearer b', null],
  ['no scheme', ORG, null],
  ['empty token', 'Bearer ', null],
  ['Token scheme', 'Token abc', null],
  ['quoted token passes through whole', 'Bearer "' + ORG + '"', '"' + ORG + '"'],
  ['null', null, null],
  ['undefined', undefined, null],
]

const H: Array<[string, unknown, boolean]> = [
  ['Bearer', 'Bearer ' + ORG, true],
  ['no scheme', ORG, true],
  ['upper case prefix', 'Bearer SK_ORG_' + BODY, true],
  ['Bearer x-glued', 'Bearer x' + ORG, true],
  ['Bearer hyphen-glued', 'Bearer -' + ORG, true],
  ['Bearer underscore-glued', 'Bearer _' + ORG, true],
  ['x-api-key x-glued', 'x' + ORG, true],
  ['combined headers', 'Bearer eyJhbG.x.y, Bearer ' + ORG, true],
  ['jwt', 'Bearer eyJ.a.b', false],
  ['live', 'Bearer ' + LIVE, false],
  ['live key body containing sk_org_, raw', LIVE_WITH_ORG_BODY, false],
  ['live key body containing sk_org_, Bearer', 'Bearer ' + LIVE_WITH_ORG_BODY, false],
  ['live key body containing sk_org_, BEARER', 'BEARER ' + LIVE_WITH_ORG_BODY, false],
  [
    'live key body containing sk_org_, padded lower scheme',
    '  bearer\t' + LIVE_WITH_ORG_BODY + ' ',
    false,
  ],
  [
    'upper-case SK_LIVE_ is not a live key, stays detected',
    'Bearer SK_LIVE_' + LIVE_WITH_ORG_BODY.slice(8),
    true,
  ],
  ['live key then comma then org', LIVE43 + ',' + ORG, true],
  ['org then comma then live key', ORG + ',' + LIVE43, true],
  ['Bearer org, then Bearer live key', 'Bearer ' + ORG + ', Bearer ' + LIVE43, true],
  ['live key then comma then org, Bearer', 'Bearer ' + LIVE43 + ',' + ORG, true],
  ['Bearer LIVE x ORG, not 43 chars', 'Bearer ' + LIVE43 + 'x' + ORG, true],
  ['null', null, false],
  ['undefined', undefined, false],
  ['number', 42, false],
]

describe('carriesOrgCredential parity, core and web (D1)', () => {
  it.each(D1)('%s', (_name, value, expected) => {
    expect(core.carriesOrgCredential(value)).toBe(expected)
    expect(web.carriesOrgCredential(value)).toBe(expected)
  })
})

describe('headerCarriesOrgCredential parity, core and web (header-only)', () => {
  it.each(H)('%s', (_name, value, expected) => {
    expect(core.headerCarriesOrgCredential(value)).toBe(expected)
    expect(web.headerCarriesOrgCredential(value)).toBe(expected)
  })
})

describe('parseBearer parity, core and web (D2)', () => {
  it.each(D2)('%s', (_name, header, expected) => {
    expect(core.parseBearer(header)).toBe(expected)
    expect(web.parseBearer(header)).toBe(expected)
  })
})

if (edge) {
  describe('carriesOrgCredential parity, edge (D1)', () => {
    it.each(D1)('%s', (_name, value, expected) => {
      expect(edge.carriesOrgCredential(value)).toBe(expected)
    })
  })

  describe('headerCarriesOrgCredential parity, edge (header-only)', () => {
    it.each(H)('%s', (_name, value, expected) => {
      expect(edge.headerCarriesOrgCredential(value)).toBe(expected)
    })
  })

  describe('parseBearer parity, edge (D2)', () => {
    it.each(D2)('%s', (_name, header, expected) => {
      expect(edge.parseBearer(header)).toBe(expected)
    })
  })
}

// D8 redaction parity: core redact.ts (logs) and edge redact-credentials.ts (telemetry) apply
// the same sk_org_/sk_live_ rule. Inputs avoid core's other secret patterns (Bearer, api_key=,
// JWT and so on), which only core applies, so both outputs must equal the expected value.
const R: Array<[string, string, string]> = [
  ['bare org key', ORG, 'sk_org_[REDACTED]'],
  ['org key in text', `id ${ORG} end`, 'id sk_org_[REDACTED] end'],
  ['upper case at a boundary', 'k=SK_ORG_' + BODY, 'k=sk_org_[REDACTED]'],
  ['full-length upper case glued', 'keySK_ORG_' + BODY, 'keysk_org_[REDACTED]'],
  ['lower case glued, long tail', 'x' + ORG, 'xsk_org_[REDACTED]'],
  ['truncated standalone org', 'k=sk_org_x', 'k=sk_org_[REDACTED]'],
  ['already redacted org', 'k=sk_org_[REDACTED]', 'k=sk_org_[REDACTED]'],
  ['live key', 'k=' + LIVE43, 'k=sk_live_[REDACTED]'],
  ['live key glued to a word', 'foo' + LIVE43, 'foosk_live_[REDACTED]'],
  ['short standalone live', 'k=sk_live_short', 'k=sk_live_[REDACTED]'],
  ['risk_org_chart', 'acme/risk_org_chart', 'acme/risk_org_chart'],
  ['capitalised word', 'acme/Disk_Org_Cleanup_Utility_Tool', 'acme/Disk_Org_Cleanup_Utility_Tool'],
  ['glued short live', 'foosk_live_short', 'foosk_live_short'],
  [
    'glued live, 15-char tail',
    'x' + 'sk_live_' + 'a'.repeat(15),
    'x' + 'sk_live_' + 'a'.repeat(15),
  ],
  ['glued live, 16-char tail', 'x' + 'sk_live_' + 'a'.repeat(16), 'xsk_live_[REDACTED]'],
  ['glued org, 15-char tail', 'x' + 'sk_org_' + 'a'.repeat(15), 'x' + 'sk_org_' + 'a'.repeat(15)],
  ['glued org, 16-char tail', 'x' + 'sk_org_' + 'a'.repeat(16), 'xsk_org_[REDACTED]'],
  ['upper-case SK_LIVE_', 'v=SK_LIVE_' + 'a'.repeat(43), 'v=SK_LIVE_' + 'a'.repeat(43)],
  [
    'glued both sides (accepted residual)',
    'keySK_ORG_' + BODY + 'more',
    'keySK_ORG_' + BODY + 'more',
  ],
]

describe('redaction parity, core logs (D8)', () => {
  it.each(R)('%s', (_name, input, expected) => {
    expect(redactSensitiveData(input)).toBe(expected)
  })
})

if (edgeRedact) {
  describe('redaction parity, edge telemetry (D8)', () => {
    it.each(R)('%s', (_name, input, expected) => {
      expect(edgeRedact.redactFreeText(input)).toBe(expected)
    })
  })
}
