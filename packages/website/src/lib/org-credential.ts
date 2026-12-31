/**
 * Org credential predicate and strict Bearer parser for website routes
 * (SMI-7372, D1/D2). A twin, not an import: the website does not depend on
 * @skillsmith/core, and adding that dependency for three small predicates would
 * pull core's build into every website deploy (SMI-7372 PR 1b decision). Kept in
 * lock-step with packages/core/src/security/org-credential.ts and
 * supabase/functions/_shared/org-credential.ts by
 * scripts/tests/org-credential-parity.test.ts, which runs one case table through
 * all three.
 */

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
 * `sk_org_`, so a glued key (`Bearer xsk_org_...`) is still detected. Body and
 * free-text values use the boundary-anchored `carriesOrgCredential`.
 */
export function headerCarriesOrgCredential(value: unknown): boolean {
  if (typeof value !== 'string') return false
  if (SINGLE_LIVE_KEY.test(value.trim())) return false
  return /sk_org_/i.test(value)
}

/**
 * Body and free-text values only: true when `sk_org_` appears at the start of the
 * value or after any character that cannot be part of a word or key body (anything
 * outside `A-Za-z0-9_-`).
 *
 * No production caller in the website yet: it is kept as the twin of the edge
 * and core body/free-text predicate, and the parity test pins it.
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
