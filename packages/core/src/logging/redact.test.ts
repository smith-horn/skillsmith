/**
 * SMI-883 / SMI-5615: Tests for logger sensitive data redaction, ported from
 * `packages/mcp-server/tests/unit/logger.test.ts` — same coverage, new
 * location (`@skillsmith/core`'s `logging/redact.ts`).
 * Ensures API keys, tokens, passwords, and secrets are never written to disk.
 */

import { describe, it, expect } from 'vitest'
import { redactSensitiveData, redactSensitiveObject, stripAnsi } from './redact.js'

describe('SMI-883: Logger Sensitive Data Redaction', () => {
  describe('redactSensitiveData', () => {
    describe('GitHub tokens', () => {
      it('should redact classic personal access tokens (ghp_)', () => {
        const input = 'Token: ghp_1234567890abcdefghijklmnopqrstuvwxyz'
        const result = redactSensitiveData(input)
        expect(result).toBe('Token: ghp_[REDACTED]')
        expect(result).not.toContain('1234567890')
      })

      it('should redact fine-grained personal access tokens (github_pat_)', () => {
        const input = 'Using github_pat_abcdefghijklmnopqrstuvwx12345'
        const result = redactSensitiveData(input)
        expect(result).toBe('Using github_pat_[REDACTED]')
      })

      it('should redact OAuth tokens (gho_)', () => {
        const input = 'OAuth: gho_1234567890abcdefghijklmnopqrstuvwxyz'
        const result = redactSensitiveData(input)
        expect(result).toBe('OAuth: gho_[REDACTED]')
      })

      it('should redact server-to-server tokens (ghs_)', () => {
        const input = 'Server: ghs_1234567890abcdefghijklmnopqrstuvwxyz'
        const result = redactSensitiveData(input)
        expect(result).toBe('Server: ghs_[REDACTED]')
      })

      it('should redact user-to-server tokens (ghu_)', () => {
        const input = 'User: ghu_1234567890abcdefghijklmnopqrstuvwxyz'
        const result = redactSensitiveData(input)
        expect(result).toBe('User: ghu_[REDACTED]')
      })

      it('should redact refresh tokens (ghr_)', () => {
        const input = 'Refresh: ghr_1234567890abcdefghijklmnopqrstuvwxyz'
        const result = redactSensitiveData(input)
        expect(result).toBe('Refresh: ghr_[REDACTED]')
      })
    })

    describe('Linear API keys', () => {
      it('should redact Linear API keys (lin_api_)', () => {
        const input = 'LINEAR_API_KEY=lin_api_abcdefghijklmnopqrstuvwxyz123456'
        const result = redactSensitiveData(input)
        expect(result).toContain('lin_api_[REDACTED]')
        expect(result).not.toContain('abcdefghij')
      })
    })

    describe('Stripe keys', () => {
      it('should redact live secret keys (sk_live_)', () => {
        const input = 'STRIPE_KEY=sk_live_abcdefghijklmnopqrstuvwx'
        const result = redactSensitiveData(input)
        expect(result).toContain('sk_live_[REDACTED]')
      })

      it('should redact test secret keys (sk_test_)', () => {
        const input = 'STRIPE_KEY=sk_test_abcdefghijklmnopqrstuvwx'
        const result = redactSensitiveData(input)
        expect(result).toContain('sk_test_[REDACTED]')
      })

      it('should redact live publishable keys (pk_live_)', () => {
        const input = 'STRIPE_PK=pk_live_abcdefghijklmnopqrstuvwx'
        const result = redactSensitiveData(input)
        expect(result).toContain('pk_live_[REDACTED]')
      })

      it('should redact test publishable keys (pk_test_)', () => {
        const input = 'STRIPE_PK=pk_test_abcdefghijklmnopqrstuvwx'
        const result = redactSensitiveData(input)
        expect(result).toContain('pk_test_[REDACTED]')
      })
    })

    describe('OpenAI API keys', () => {
      it('should redact OpenAI API keys (sk-)', () => {
        const input = 'OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz1234567890abcdefghijkl'
        const result = redactSensitiveData(input)
        expect(result).toContain('sk-[REDACTED]')
        expect(result).not.toContain('abcdefghij')
      })
    })

    describe('Anthropic API keys', () => {
      it('should redact Anthropic API keys (sk-ant-)', () => {
        const input = 'ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz12'
        const result = redactSensitiveData(input)
        expect(result).toContain('sk-ant-[REDACTED]')
      })
    })

    describe('AWS keys', () => {
      it('should redact AWS access key IDs (AKIA)', () => {
        const input = 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE'
        const result = redactSensitiveData(input)
        expect(result).toContain('AKIA[REDACTED]')
        expect(result).not.toContain('IOSFODNN7EXAMPLE')
      })
    })

    describe('Slack tokens', () => {
      it('should redact bot tokens (xoxb-)', () => {
        const input = 'SLACK_TOKEN=xoxb-123456789012-1234567890123-abcdefghijklmnop'
        const result = redactSensitiveData(input)
        expect(result).toContain('xox*-[REDACTED]')
      })

      it('should redact user tokens (xoxp-)', () => {
        const input = 'SLACK_TOKEN=xoxp-123456789012-1234567890123-abcdefghijklmnop'
        const result = redactSensitiveData(input)
        expect(result).toContain('xox*-[REDACTED]')
      })
    })

    describe('npm tokens', () => {
      it('should redact npm tokens (npm_)', () => {
        const input = 'NPM_TOKEN=npm_abcdefghijklmnopqrstuvwxyz1234567890'
        const result = redactSensitiveData(input)
        expect(result).toContain('npm_[REDACTED]')
      })
    })

    describe('Bearer and Basic auth', () => {
      it('should redact Bearer tokens', () => {
        const input = 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'
        const result = redactSensitiveData(input)
        expect(result).toContain('Bearer [REDACTED]')
      })

      it('should redact Basic auth credentials', () => {
        const input = 'Authorization: Basic dXNlcm5hbWU6cGFzc3dvcmQxMjM0NTY='
        const result = redactSensitiveData(input)
        expect(result).toContain('Basic [REDACTED]')
      })
    })

    describe('JWT tokens', () => {
      it('should redact JWT tokens', () => {
        const input =
          'Token: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
        const result = redactSensitiveData(input)
        expect(result).toContain('[JWT_REDACTED]')
        expect(result).not.toContain('eyJzdWI')
      })
    })

    describe('Generic patterns', () => {
      it('should redact api_key assignments', () => {
        const input = 'config.api_key = "my_secret_api_key_12345"'
        const result = redactSensitiveData(input)
        expect(result).toContain('api_key=[REDACTED]')
      })

      it('should redact password assignments', () => {
        const input = 'password: "supersecret123"'
        const result = redactSensitiveData(input)
        expect(result).toContain('password=[REDACTED]')
      })

      it('should redact secret assignments', () => {
        const input = 'client_secret = "abcdefghijklmnop"'
        const result = redactSensitiveData(input)
        expect(result).toContain('secret=[REDACTED]')
      })

      it('should redact token assignments', () => {
        const input = 'auth_token: "my_auth_token_value"'
        const result = redactSensitiveData(input)
        expect(result).toContain('token=[REDACTED]')
      })
    })

    describe('Connection strings', () => {
      it('should redact passwords in connection strings', () => {
        const input = 'postgresql://user:mysecretpassword@localhost:5432/db'
        const result = redactSensitiveData(input)
        expect(result).toBe('postgresql://user:[REDACTED]@localhost:5432/db')
        expect(result).not.toContain('mysecretpassword')
      })

      it('should redact passwords in MongoDB connection strings', () => {
        const input = 'mongodb://admin:p4ssw0rd123@cluster.mongodb.net/mydb'
        const result = redactSensitiveData(input)
        expect(result).toContain('[REDACTED]@cluster')
        expect(result).not.toContain('p4ssw0rd123')
      })
    })

    describe('Private keys', () => {
      it('should redact RSA private keys', () => {
        const input = `-----BEGIN RSA PRIVATE KEY-----
MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy
-----END RSA PRIVATE KEY-----`
        const result = redactSensitiveData(input)
        expect(result).toBe('-----[PRIVATE KEY REDACTED]-----')
        expect(result).not.toContain('MIIEpAIBAAKCAQEA')
      })

      it('should redact generic private keys', () => {
        const input = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEA
-----END PRIVATE KEY-----`
        const result = redactSensitiveData(input)
        expect(result).toBe('-----[PRIVATE KEY REDACTED]-----')
      })
    })

    describe('Edge cases', () => {
      it('should handle empty strings', () => {
        expect(redactSensitiveData('')).toBe('')
      })

      it('should handle null-ish values', () => {
        expect(redactSensitiveData(null as unknown as string)).toBe(null)
        expect(redactSensitiveData(undefined as unknown as string)).toBe(undefined)
      })

      it('should handle text with no sensitive data', () => {
        const input = 'This is a normal log message with no secrets'
        expect(redactSensitiveData(input)).toBe(input)
      })

      it('should handle multiple tokens in same string', () => {
        const input =
          'GitHub: ghp_1234567890abcdefghijklmnopqrstuvwxyz, Stripe: sk_live_abcdefghijklmnopqrstuvwx'
        const result = redactSensitiveData(input)
        expect(result).toContain('ghp_[REDACTED]')
        expect(result).toContain('sk_live_[REDACTED]')
      })

      it('should handle repeated calls (regex lastIndex reset)', () => {
        const input = 'Token: ghp_1234567890abcdefghijklmnopqrstuvwxyz'
        // Call multiple times to verify lastIndex is reset
        const result1 = redactSensitiveData(input)
        const result2 = redactSensitiveData(input)
        const result3 = redactSensitiveData(input)
        expect(result1).toBe('Token: ghp_[REDACTED]')
        expect(result2).toBe('Token: ghp_[REDACTED]')
        expect(result3).toBe('Token: ghp_[REDACTED]')
      })
    })
  })

  describe('redactSensitiveObject', () => {
    it('should redact strings in simple objects', () => {
      const input = {
        token: 'ghp_1234567890abcdefghijklmnopqrstuvwxyz',
        name: 'test',
      }
      const result = redactSensitiveObject(input) as Record<string, unknown>
      expect(result.token).toBe('ghp_[REDACTED]')
      expect(result.name).toBe('test')
    })

    it('should redact strings in nested objects', () => {
      const input = {
        config: {
          auth: {
            apiKey: 'sk_live_abcdefghijklmnopqrstuvwx',
          },
        },
      }
      const result = redactSensitiveObject(input) as Record<string, unknown>
      expect((result.config as Record<string, unknown>).auth).toEqual({
        apiKey: 'sk_live_[REDACTED]',
      })
    })

    it('should redact strings in arrays', () => {
      const input = ['ghp_1234567890abcdefghijklmnopqrstuvwxyz', 'normal string']
      const result = redactSensitiveObject(input) as string[]
      expect(result[0]).toBe('ghp_[REDACTED]')
      expect(result[1]).toBe('normal string')
    })

    it('should handle mixed arrays and objects', () => {
      const input = {
        tokens: [
          { key: 'ghp_1234567890abcdefghijklmnopqrstuvwxyz' },
          { key: 'sk_live_abcdefghijklmnopqrstuvwx' },
        ],
      }
      const result = redactSensitiveObject(input) as Record<string, unknown>
      const tokens = result.tokens as Array<Record<string, unknown>>
      expect(tokens[0].key).toBe('ghp_[REDACTED]')
      expect(tokens[1].key).toBe('sk_live_[REDACTED]')
    })

    it('should handle null and undefined', () => {
      expect(redactSensitiveObject(null)).toBe(null)
      expect(redactSensitiveObject(undefined)).toBe(undefined)
    })

    it('should preserve non-string primitives', () => {
      const input = {
        count: 42,
        enabled: true,
        ratio: 3.14,
      }
      const result = redactSensitiveObject(input)
      expect(result).toEqual(input)
    })

    it('should handle Error objects by converting to plain object', () => {
      const input = {
        error: new Error('Failed with token ghp_1234567890abcdefghijklmnopqrstuvwxyz'),
      }
      const result = redactSensitiveObject(input) as Record<string, unknown>
      // Error.message won't be in entries, but if serialized it would be redacted
      expect(result.error).toBeDefined()
    })

    it('should mark a directly circular reference as [Circular] instead of stack-overflowing (SMI-5615 NEW-2)', () => {
      const circular: Record<string, unknown> = { name: 'ghp_1234567890abcdefghijklmnopqrstuvwxyz' }
      circular.self = circular
      const result = redactSensitiveObject(circular) as Record<string, unknown>
      expect(result.name).toBe('ghp_[REDACTED]')
      expect(result.self).toBe('[Circular]')
    })

    it('should mark an indirect (two-hop) circular reference as [Circular]', () => {
      const a: Record<string, unknown> = {}
      const b: Record<string, unknown> = { a }
      a.b = b
      const result = redactSensitiveObject(a) as Record<string, unknown>
      const nestedB = result.b as Record<string, unknown>
      expect(nestedB.a).toBe('[Circular]')
    })

    it('should NOT treat the same object appearing twice at sibling (non-cyclic) positions as circular', () => {
      const shared = { key: 'ghp_1234567890abcdefghijklmnopqrstuvwxyz' }
      const input = { first: shared, second: shared }
      const result = redactSensitiveObject(input) as Record<string, unknown>
      expect((result.first as Record<string, unknown>).key).toBe('ghp_[REDACTED]')
      expect((result.second as Record<string, unknown>).key).toBe('ghp_[REDACTED]')
    })
  })

  describe('stripAnsi (SMI-5615 Mode-B Wave 2 pass)', () => {
    it('should strip chalk-style SGR color codes', () => {
      const chalkRed = '\x1b[31mError:\x1b[39m something failed'
      expect(stripAnsi(chalkRed)).toBe('Error: something failed')
    })

    it('should leave plain text with no escape codes untouched', () => {
      expect(stripAnsi('plain text, no colors')).toBe('plain text, no colors')
    })

    it('should handle empty and null-ish input like redactSensitiveData does', () => {
      expect(stripAnsi('')).toBe('')
    })

    it('redacts a secret immediately after an SGR code, with or without stripping ANSI first', () => {
      // \x1b[31m ends in 'm' (a word char) directly followed by the secret's 's'. The SMI-6840
      // rule had a leading \b and missed this unless ANSI was stripped first. SMI-7372 PR 1b's
      // rule also matches a prefix glued inside a word when its tail is 16+ chars, so the raw
      // text is redacted too; stripAnsi-then-redact (`redactForDisk` in logger.ts) still works.
      const secret = 'sk_live_' + 'c'.repeat(24)
      const chalkWrapped = `\x1b[31m${secret}\x1b[39m`

      expect(redactSensitiveData(chalkWrapped)).not.toContain(secret)
      expect(redactSensitiveData(chalkWrapped)).toContain('sk_live_[REDACTED]')
      expect(redactSensitiveData(stripAnsi(chalkWrapped))).not.toContain(secret)
      expect(redactSensitiveData(stripAnsi(chalkWrapped))).toContain('sk_live_[REDACTED]')
    })
  })
})

/**
 * SMI-6840: the `sk_live_` rule's alphabet against Skillsmith's own key shape.
 *
 * Every pre-existing `sk_live_` fixture above is pure alphanumeric ('c'.repeat(24),
 * 'abcdefghijklmnopqrstuvwx'), so the whole suite passed while ~74% of real keys leaked.
 * That is the SMI-6732 failure mode exactly: the assertions pinned an output format a
 * correct implementation happens to emit, not the property that makes it correct.
 *
 * These tests assert the PROPERTY — a generated key is wholly replaced by the marker —
 * and they are built from keys the real generator produces, not hand-written fixtures.
 */
describe('SMI-6840: sk_live_ redaction covers the real key alphabet', () => {
  /**
   * Verbatim port of `generateLicenseKey()` from
   * `supabase/functions/_shared/license.ts:45-60`. Copied rather than imported because
   * that module is Deno edge-runtime source outside this npm workspace (the same
   * cross-runtime sibling-copy situation ADR-137 governs). The base64url mapping below
   * is the whole point of these tests: if the generator's alphabet ever changes, this
   * copy must change with it.
   */
  function generateLicenseKeyBody(): string {
    const bytes = new Uint8Array(32)
    crypto.getRandomValues(bytes)
    return btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=/g, '')
  }

  it('redacts a generated key WHOLLY, leaving no fragment of the body', () => {
    // 400 keys: the two failure modes need a `-` or `_` in the body, which ~74% of keys
    // have, so this is overwhelmingly likely to exercise both. The deterministic cases
    // below pin them exactly, so this test is the population check, not the only guard.
    const leaks: string[] = []

    for (let i = 0; i < 400; i++) {
      const body = generateLicenseKeyBody()
      const key = `sk_live_${body}`
      const out = redactSensitiveData(`caller key=${key} status=ok`)

      // The property: the ENTIRE key is gone, replaced by the marker. Not `toContain`,
      // which a partial redaction satisfies while leaking the tail beside the marker.
      if (out !== 'caller key=sk_live_[REDACTED] status=ok') leaks.push(key)
    }

    expect(leaks).toEqual([])
  })

  it('redacts a body whose 31st character is an underscore (the \\b-cannot-match case)', () => {
    // `_` is a word character, so no \b can ever exist between an alphanumeric run and a
    // following `_`. A trailing \b therefore made this key unredactable outright — and
    // backtracking could not rescue it, because every shorter run is also followed by a
    // word character.
    const key = `sk_live_${'a'.repeat(30)}_${'b'.repeat(12)}`
    const out = redactSensitiveData(`key=${key}`)

    expect(out).toBe('key=sk_live_[REDACTED]')
    expect(out).not.toContain('bbbb')
  })

  it('redacts a body whose 31st character is a hyphen, leaving no tail (the partial-leak case)', () => {
    // The worst of the three modes: the old pattern matched the leading alphanumeric run
    // and stopped at the hyphen, emitting `sk_live_[REDACTED]-bbbb...`. The marker made a
    // leak look handled.
    const key = `sk_live_${'a'.repeat(30)}-${'b'.repeat(12)}`
    const out = redactSensitiveData(`key=${key}`)

    expect(out).toBe('key=sk_live_[REDACTED]')
    expect(out).not.toContain('bbbb')
    expect(out).not.toContain('-b')
  })

  it('redacts a body whose FIRST characters are special (the below-minimum-run case)', () => {
    // A `-` or `_` inside the first 24 body characters ended the run below the {24,}
    // minimum, so the match failed entirely rather than partially.
    const key = `sk_live_ab-cd_ef${'g'.repeat(28)}`
    const out = redactSensitiveData(`key=${key}`)

    expect(out).toBe('key=sk_live_[REDACTED]')
    expect(out).not.toContain('gggg')
  })

  it('still redacts a purely alphanumeric sk_live_ key (Stripe shape unaffected)', () => {
    // Widening the class is monotonic — alphanumeric is a subset — so Stripe's own live
    // secret keys must stay covered. This is the known-positive control: without it, a
    // regression that broke the alphanumeric path would look like a pass above.
    const key = `sk_live_${'a'.repeat(32)}`
    const out = redactSensitiveData(`key=${key}`)

    expect(out).toBe('key=sk_live_[REDACTED]')
  })

  // SMI-7372 PR 1b replaced the SMI-6840 `\b(sk_live_...{24,})` rule with the edge's D8 rule.
  // A standalone prefix (not preceded by an alphanumeric) is now redacted at any body length,
  // because a truncated key is still a key in intent. A prefix glued inside a word is redacted
  // only with a 16+ char tail, so ordinary identifiers that merely contain the prefix survive.
  // The negative controls below are therefore glued runs, and the boundary pair pins the 16.

  it('leaves a glued short run alone (known-negative control)', () => {
    // Without this, a pattern that redacted everything would satisfy every test above.
    expect(redactSensitiveData('id=foosk_live_tooshort')).toBe('id=foosk_live_tooshort')
  })

  it('does NOT redact a glued tail one character below the 16 minimum (lower boundary)', () => {
    const below = `xsk_live_${'a'.repeat(15)}`
    expect(redactSensitiveData(`id=${below}`)).toBe(`id=${below}`)
  })

  it('DOES redact a glued tail exactly at the 16 minimum (upper boundary)', () => {
    const atMin = `xsk_live_${'a'.repeat(16)}`
    expect(redactSensitiveData(`id=${atMin}`)).toBe('id=xsk_live_[REDACTED]')
  })

  it('DOES redact a standalone short sk_live_ value (truncated key)', () => {
    expect(redactSensitiveData('key=sk_live_tooshort')).toBe('key=sk_live_[REDACTED]')
  })

  it('redacts a full key glued to a word (the SMI-6840 leading-\\b gap)', () => {
    const key = `sk_live_${'Ab-_9'.repeat(8)}xyz`
    expect(redactSensitiveData(`prefix=foo${key}`)).toBe('prefix=foosk_live_[REDACTED]')
  })

  it('is idempotent: redacting twice never stacks markers', () => {
    const once = redactSensitiveData(`key=sk_live_${'a'.repeat(43)}`)
    expect(redactSensitiveData(once)).toBe(once)
    expect(once).toBe('key=sk_live_[REDACTED]')
  })

  it('stays case-exact for sk_live_ (SK_LIVE_ is never a valid key)', () => {
    const upper = `SK_LIVE_${'a'.repeat(43)}`
    expect(redactSensitiveData(`v=${upper}`)).toBe(`v=${upper}`)
  })
})
