/**
 * SMI-7372 D9: the shared org-credential case table. Every scanner (the gitleaks rule, the S3 and
 * S6 shell patterns, the S2 website canary, the S4 and S5 e2e detectors) runs the same cases in its
 * own engine. Bodies are random bytes everywhere, negatives included: gitleaks' default allowlist
 * silently drops fake-looking bodies (sequential or repeated characters), so a negative built that
 * way would pass for the wrong reason. No literal key is ever committed; each call builds fresh keys.
 */
import { randomBytes } from 'node:crypto'

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/** Random `[A-Za-z0-9]` string of exactly `n` characters (from random bytes). */
export function randomAlnum(n) {
  const bytes = randomBytes(n)
  let out = ''
  for (let i = 0; i < n; i += 1) out += ALNUM[bytes[i] % ALNUM.length]
  return out
}

/** The issuing RPC's construction: 32 random bytes, base64url, no padding (43 characters). */
export function randomIssuedBody() {
  const body = randomBytes(32).toString('base64url')
  if (body.length !== 43) throw new Error('issued body must be 43 characters')
  return body
}

/** A 43-character body whose character at `index` is `ch`, the rest random alphanumerics. */
function bodyWith(ch, index) {
  const rest = randomAlnum(42)
  return rest.slice(0, index) + ch + rest.slice(index)
}

/**
 * @typedef {object} OrgCase
 * @property {string} name        file-safe case name
 * @property {string} text        the text that is scanned (one line)
 * @property {boolean} org        scanners that detect usable org keys must flag it
 * @property {boolean} [live]     the personal-key rule must flag it (positive control for the engine)
 * @property {boolean} [shortOrg] true for the cases whose body is below the D1 floor of 32
 */

/** @returns {OrgCase[]} */
export function buildCaseTable() {
  return [
    { name: 'issued-43', text: `KEY=sk_org_${randomIssuedBody()}`, org: true },
    { name: 'body-32', text: `KEY=sk_org_${randomAlnum(32)}`, org: true },
    { name: 'body-31', text: `KEY=sk_org_${randomAlnum(31)}`, org: false, shortOrg: true },
    { name: 'dash-start', text: `KEY=sk_org_${bodyWith('-', 0)}`, org: true },
    { name: 'dash-middle', text: `KEY=sk_org_${bodyWith('-', 21)}`, org: true },
    { name: 'dash-end', text: `KEY=sk_org_${bodyWith('-', 42)}`, org: true },
    { name: 'underscore-start', text: `KEY=sk_org_${bodyWith('_', 0)}`, org: true },
    { name: 'underscore-middle', text: `KEY=sk_org_${bodyWith('_', 21)}`, org: true },
    { name: 'underscore-end', text: `KEY=sk_org_${bodyWith('_', 42)}`, org: true },
    // Word-embedded identifier, from the tracked tree (redact-credentials.test.ts): not a key.
    { name: 'disk-org-identifier', text: 'disk_org_cleanup_utility_tool', org: false },
    // Upper-case prefix is unusable (the resolver hashes the exact string), so scanners miss it by D1.
    { name: 'upper-case-prefix', text: `KEY=SK_ORG_${randomIssuedBody()}`, org: false },
    // A personal live key must not match the org rule; the personal-key rule must flag it.
    { name: 'live-key', text: `KEY=sk_live_${randomIssuedBody()}`, org: false, live: true },
  ]
}
