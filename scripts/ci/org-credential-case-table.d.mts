/** SMI-7372 D9: types for scripts/ci/org-credential-case-table.mjs. */
export interface OrgCase {
  name: string
  text: string
  org: boolean
  live?: boolean
  glued?: boolean
  shortOrg?: boolean
}
export function caseSecret(c: OrgCase): string
export function randomAlnum(n: number): string
export function randomIssuedBody(): string
export function buildCaseTable(): OrgCase[]
