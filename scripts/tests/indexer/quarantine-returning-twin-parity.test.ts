/**
 * quarantine-returning.ts twin parity (SMI-7325)
 *
 * `supabase/functions/_shared/quarantine-returning.ts` (Deno) and
 * `scripts/indexer/_shared/quarantine-returning.ts` (Node) must stay identical, after whitespace
 * normalization, from `export const QUARANTINE_RETURNING_CHUNK` to EOF. They differ only in the module
 * header and the one `SupabaseClient` import line, which precede that marker. Same shape as
 * quarantine-twin-parity.test.ts. The Deno file is git-crypt encrypted, so the suite is registered
 * through `describeDecrypted`: it runs on a decrypted tree, skips (with the reason in the title) on a
 * lane that declared the lock, and throws on an undeclared lock (SMI-7298).
 */

import { expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'
import { normalizeWs } from './parity-utils.ts'
import { describeDecrypted, readDecrypted } from '../lib/git-crypt-lock.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const DENO = resolve(REPO_ROOT, 'supabase/functions/_shared/quarantine-returning.ts')
const NODE = resolve(REPO_ROOT, 'scripts/indexer/_shared/quarantine-returning.ts')
const MARKER = 'export const QUARANTINE_RETURNING_CHUNK'

function sharedRegion(path: string): string {
  const source = readDecrypted(path) as string
  const idx = source.indexOf(MARKER)
  if (idx < 0) throw new Error(`'${MARKER}' not found in ${path}`)
  return source.slice(idx)
}

describeDecrypted([DENO, NODE], 'quarantine-returning.ts twin parity (SMI-7325)', () => {
  it('the shared region is identical (normalized whitespace)', () => {
    const deno = normalizeWs(sharedRegion(DENO))
    const node = normalizeWs(sharedRegion(NODE))
    expect(deno.length).toBeGreaterThan(500) // presence: a real region was compared, not two empty strings
    expect(node).toBe(deno)
  })

  it('both twins call the same RPC with the same parameter names', () => {
    for (const p of [DENO, NODE]) {
      const src = readDecrypted(p) as string
      expect(src).toContain("rpc('quarantine_skills_returning'")
      expect(src).toContain('p_rows: chunk')
      expect(src).toContain('p_reason: reason')
      expect(src).toContain('p_finding: finding')
    }
  })
})
