/**
 * Org credential predicate and strict Bearer parser for website routes
 * (SMI-7372, D1/D2). Local copy until PR 1b replaces it with the
 * @skillsmith/core import. Kept in lock-step with
 * supabase/functions/_shared/org-credential.ts by
 * tests/lib/org-credential-parity.test.ts, which runs one case table through
 * both modules.
 */

/**
 * True when `sk_org_` appears at the start of the value or after any character
 * that cannot be part of a word or key body (anything outside `A-Za-z0-9_-`).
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
