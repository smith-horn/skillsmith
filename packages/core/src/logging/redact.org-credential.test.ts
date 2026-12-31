/**
 * SMI-7372 PR 1b (D8): core log redaction of org credentials (`sk_org_` + 43 base64url
 * chars). Before PR 1b core had no `sk_org_` rule, so a bare key, a key inside a message
 * and a key inside JSON all reached disk. The rule is the edge one, ported unchanged
 * (supabase/functions/_shared/redact-credentials.ts); these cases mirror its case table.
 */

import { describe, it, expect } from 'vitest'
import { redactSensitiveData, redactSensitiveObject } from './redact.js'

const BODY = 'Ab3_-xY9' + 'q'.repeat(35)
const ORG = 'sk_org_' + BODY
const MARK = 'sk_org_[REDACTED]'

describe('SMI-7372: core redaction of org credentials', () => {
  it.each([
    ['bare key', ORG, MARK],
    ['in a message', `failed for ${ORG} at 12:00`, `failed for ${MARK} at 12:00`],
    ['quoted in JSON text', `{"key":"${ORG}"}`, `{"key":"${MARK}"}`],
    ['after a Bearer scheme', `Authorization: Bearer ${ORG}`, `Authorization: Bearer ${MARK}`],
    ['upper case at a boundary', `k=SK_ORG_${BODY}`, `k=${MARK}`],
    ['mixed case at a boundary', `k=Sk_Org_${BODY}`, `k=${MARK}`],
    ['full-length upper case glued to a word', `keySK_ORG_${BODY}`, `key${MARK}`],
    ['lowercase glued with a 16+ tail', `x${ORG}`, `x${MARK}`],
    ['truncated standalone key', 'k=sk_org_x', `k=${MARK}`],
  ])('redacts: %s', (_name, input, expected) => {
    expect(redactSensitiveData(input)).toBe(expected)
  })

  it.each([
    ['risk_org_chart', 'acme/risk_org_chart'],
    ['capitalised word', 'acme/Disk_Org_Cleanup_Utility_Tool'],
    ['glued lowercase with a short tail', 'mysk_org_short'],
    ['upper case glued on both sides (accepted residual)', `keySK_ORG_${BODY}more`],
  ])('leaves alone: %s', (_name, input) => {
    expect(redactSensitiveData(input)).toBe(input)
  })

  it('is idempotent: redacting twice never stacks markers', () => {
    const once = redactSensitiveData(`k=${ORG}`)
    expect(once).toBe(`k=${MARK}`)
    expect(redactSensitiveData(once)).toBe(once)
  })

  it('redacts every string inside a nested object', () => {
    const out = redactSensitiveObject({ a: ORG, nested: { list: [`x ${ORG}`, 'plain'] } })
    expect(JSON.stringify(out)).not.toMatch(/sk_org_[A-Za-z0-9_-]/i)
    expect(out).toEqual({ a: MARK, nested: { list: [`x ${MARK}`, 'plain'] } })
  })
})
