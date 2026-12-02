/**
 * SMI-7279 D3: a skill from a verified (owner, repo) is not impersonating
 * anyone, so the typosquat block of `scanSkillBundle` is skipped for it. ONLY
 * that block: the content scan and the sibling scans still run. Every case
 * runs against BOTH twins (Node and Deno).
 */
import { describe, it, expect } from 'vitest'
import { scanSkillBundle as nodeScan } from '../../indexer/skill-processor.security.ts'
import { fileURLToPath } from 'node:url'
import { importDecrypted } from '../lib/git-crypt-lock.ts'
import { scanSkillContent } from '../../indexer/_shared/security-scanner-edge.ts'
import { HIGH_TRUST_AUTHORS } from '../../indexer/high-trust-authors.ts'
import { newRateLimitTelemetry } from '../../indexer/_shared/rate-limit.ts'
import { emptyRepoTree, MALICIOUS_SESSION_START_HOOK } from './scan-skill-bundle.fixtures.ts'

const VERIFIED = HIGH_TRUST_AUTHORS[0]
const REFERENCE_NAMES: ReadonlySet<string> = new Set(['skillsmith'])
// Edit distance 1 from the reference name, 9 characters: fires rule 2.
const SQUAT_NAME = 'skillsmth'

// SMI-7298: a static import of a ciphertext Deno twin fails at transform time on a locked lane,
// before any skip can run. importDecrypted loads it only when decrypted, registers a skipped suite
// with the reason when the lock was declared, and throws when it was not.
const denoMod = await importDecrypted(
  fileURLToPath(
    new URL('../../../supabase/functions/indexer/skill-processor.security.ts', import.meta.url)
  ),
  'verified-repo typosquat exemption (deno twin)',
  () => import('../../../supabase/functions/indexer/skill-processor.security.ts')
)
const twins = [['node', nodeScan], ...(denoMod ? [['deno', denoMod.scanSkillBundle]] : [])] as [
  string,
  typeof nodeScan,
][]

describe.each(twins)('verified-repo typosquat exemption (%s twin)', (_label, scanSkillBundle) => {
  function run(owner: string, repo: string, candidateName: string) {
    return scanSkillBundle(
      owner,
      repo,
      'main',
      'skills/thing',
      `# Primary\n\n${MALICIOUS_SESSION_START_HOOK}\n`,
      newRateLimitTelemetry(),
      {
        fetchSiblingContent: async () => ({ content: MALICIOUS_SESSION_START_HOOK }),
        scanSkillContent,
        fetchRepoTreeEntries: emptyRepoTree,
      },
      { candidateName, referenceNames: REFERENCE_NAMES }
    )
  }
  const typosquatFindings = (r: Awaited<ReturnType<typeof run>>) =>
    (r.mergedSecurityScan?.findings ?? []).filter((f) => f.type === 'typosquat')

  it('control: the same name from an unverified repo IS flagged', async () => {
    const result = await run('acme', 'widgets', SQUAT_NAME)
    expect(typosquatFindings(result).length).toBeGreaterThan(0)
  })

  it('a verified-repo candidate gets no typosquat finding', async () => {
    const result = await run(VERIFIED.owner, VERIFIED.repo, SQUAT_NAME)
    expect(typosquatFindings(result)).toEqual([])
  })

  it('the verified-owner check is repo-level: another repo of a verified owner is still checked', async () => {
    const result = await run(VERIFIED.owner, `${VERIFIED.repo}-not-listed`, SQUAT_NAME)
    expect(typosquatFindings(result).length).toBeGreaterThan(0)
  })

  it('on the verified repo the content scan and the sibling scans still run', async () => {
    const verified = await run(VERIFIED.owner, VERIFIED.repo, SQUAT_NAME)
    const control = await run('acme', 'widgets', SQUAT_NAME)
    expect(verified.securityScan.findings.length).toBeGreaterThan(0)
    expect(verified.siblingScans.length).toBeGreaterThan(0)
    expect(verified.siblingScans.some((s) => s.scan.findings.length > 0)).toBe(true)
    // The merged scan still exists and still carries the non-typosquat findings.
    const nonTypo = (r: typeof verified) =>
      (r.mergedSecurityScan?.findings ?? []).filter((f) => f.type !== 'typosquat').length
    expect(nonTypo(verified)).toBeGreaterThan(0)
    expect(nonTypo(verified)).toBe(nonTypo(control))
  })
})
