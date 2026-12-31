/**
 * Org credential guard for Node clients (SMI-6636 Wave 1a / SMI-7372 PR 1b).
 *
 * An org credential (`sk_org_` + 43 base64url chars) is for the org admin
 * surface only. A Skillsmith client never stores one, sends one in a
 * personal-credential field, hashes one into an identity, or prints one.
 *
 * Read paths treat an org credential in a personal slot as absent and move on
 * to the next source (`personalCredentialOrUndefined`). Write paths throw
 * `OrgCredentialNotAcceptedError` and write nothing (`assertNotOrgCredential`).
 *
 * Twin copies of the three predicates below: supabase/functions/_shared/org-credential.ts
 * (edge) and packages/website/src/lib/org-credential.ts (website routes, which do
 * not depend on @skillsmith/core). scripts/tests/org-credential-parity.test.ts
 * runs one case table through all three.
 */

export const ORG_CREDENTIAL_REASON = 'org_credential_not_accepted'

/**
 * A value that is exactly one well-formed live key (optionally `Bearer `-prefixed;
 * only the scheme is case-insensitive, since `SK_LIVE_` is never a valid key).
 * Its random 43 char body may contain `sk_org_`; that is not an org credential.
 * Anything else in the value (a second key, extra characters) keeps it detected.
 */
const SINGLE_LIVE_KEY = /^(?:[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+)?sk_live_[A-Za-z0-9_-]{43}$/

/**
 * Header values only: true when `sk_org_` appears ANYWHERE in the value,
 * unanchored and case-insensitive. A header value never legitimately contains
 * `sk_org_`, so a key glued to a word or key body (`Bearer xsk_org_...`) is
 * still detected. Body and free-text values use the boundary-anchored
 * `carriesOrgCredential` below, where `risk_org_chart` is legitimate content.
 */
export function headerCarriesOrgCredential(value: unknown): boolean {
  if (typeof value !== 'string') return false
  if (SINGLE_LIVE_KEY.test(value.trim())) return false
  return /sk_org_/i.test(value)
}

/**
 * Body and free-text values only (headers use `headerCarriesOrgCredential`):
 * true when `sk_org_` appears at the start of the value or after any character
 * that cannot be part of a word or key body (anything outside `A-Za-z0-9_-`):
 * whitespace, comma, quotes, brackets, whatever the scheme (Bearer, Token,
 * none, duplicates, junk). `risk_org_`, `mysk_org_`, `-sk_org_` and `_sk_org_`
 * are glued to a word or key body and do not count.
 */
export function carriesOrgCredential(value: unknown): boolean {
  return typeof value === 'string' && /(?:^|[^A-Za-z0-9_-])sk_org_/i.test(value)
}

/**
 * Parse a strict `Bearer <token>` header. Returns null for anything else
 * (missing, no scheme, trailing junk, combined duplicate headers).
 */
export function parseBearer(header: string | null | undefined): string | null {
  if (header == null) return null
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header)
  return match ? match[1] : null
}

/**
 * True when a credential-slot value (an API key, license key, JWT, access or
 * refresh token) is or contains an org credential. A credential slot is a
 * header-like value, so the unanchored header rule applies.
 */
export function isOrgCredential(value: unknown): boolean {
  return headerCarriesOrgCredential(value)
}

/**
 * Thrown by every client write path handed an org credential. Never carries the value.
 * Guidance text here names the prefixes without their trailing underscore ("sk_org", "sk_live"):
 * a bare `sk_org_` or `sk_live_` is rewritten by log redaction (D8), so a message logged through
 * the core logger would otherwise read `sk_org_[REDACTED]`.
 */
export class OrgCredentialNotAcceptedError extends Error {
  readonly code = ORG_CREDENTIAL_REASON
  readonly field: string

  constructor(field: string) {
    super(
      `An organization credential (it begins "sk_org") can't be used as ${field}. ` +
        'Organization credentials are for the organization admin API only. ' +
        'Use a personal API key (it begins "sk_live") or run `skillsmith login`.'
    )
    this.name = 'OrgCredentialNotAcceptedError'
    this.field = field
  }
}

/** Throw `OrgCredentialNotAcceptedError` when `value` is an org credential. */
export function assertNotOrgCredential(value: unknown, field: string): void {
  if (isOrgCredential(value)) throw new OrgCredentialNotAcceptedError(field)
}

const warnedSources = new Set<string>()

/**
 * Read-path filter. Returns `value` unchanged unless it is an org credential;
 * then returns undefined, so the caller falls through to its next source, and
 * warns once per source on stderr. The warning names the source, never the value.
 */
export function personalCredentialOrUndefined<T extends string | null | undefined>(
  value: T,
  source: string
): T | undefined {
  if (!isOrgCredential(value)) return value
  if (!warnedSources.has(source)) {
    warnedSources.add(source)
    console.warn(
      `[skillsmith] Ignoring ${source}: it holds an organization credential (it begins "sk_org"), ` +
        'which only the organization admin API accepts. Use a personal API key (it begins "sk_live") ' +
        'or run `skillsmith login`.'
    )
  }
  return undefined
}

/** Test seam: forget which sources have already warned. */
export function resetOrgCredentialWarningsForTest(): void {
  warnedSources.clear()
}
