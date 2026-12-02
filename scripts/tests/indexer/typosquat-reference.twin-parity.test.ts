/**
 * SMI-7279: the Node and Deno typosquat-reference twins build the same set from
 * the same data. The twins' header once claimed parity was enforced by
 * `parity.test.ts`; it was not (that file compares neither). This test does.
 */
import { describe, it, expect } from 'vitest'
import * as nodeTwin from '../../indexer/typosquat-reference.ts'
import { PINNED_REFERENCE_NAMES as CORE_PINNED } from '../../../packages/core/src/security/scanner/typosquat-reference-list.ts'
import { PINNED_REFERENCE_NAMES as NODE_MIRROR_PINNED } from '../../indexer/_shared/security-scanner-edge.brand-data.ts'
import { fileURLToPath } from 'node:url'
import { importDecrypted } from '../lib/git-crypt-lock.ts'
import { HIGH_TRUST_AUTHORS } from '../../indexer/high-trust-authors.ts'
import {
  createFakeSkillsClient,
  makeRow,
  verifiedSeed,
  VERIFIED_URL_COUNT,
  type FakeSkillRow,
} from './typosquat-reference.fake.ts'

// SMI-7298: a static import of a ciphertext Deno module fails at transform time on a locked lane,
// before any skip can run. importDecrypted loads each only when decrypted, registers a skipped suite
// with the reason when the lock was declared, and throws when it was not.
const SUITE = 'typosquat-reference twins: Node vs Deno'
const denoTwinMod = await importDecrypted(
  fileURLToPath(
    new URL('../../../supabase/functions/indexer/typosquat-reference.ts', import.meta.url)
  ),
  SUITE,
  () => import('../../../supabase/functions/indexer/typosquat-reference.ts')
)
const denoBrand = denoTwinMod
  ? await importDecrypted(
      fileURLToPath(
        new URL(
          '../../../supabase/functions/_shared/security-scanner-edge.brand-data.ts',
          import.meta.url
        )
      ),
      SUITE,
      () => import('../../../supabase/functions/_shared/security-scanner-edge.brand-data.ts')
    )
  : null
const denoTwin = denoTwinMod as typeof nodeTwin
const DENO_MIRROR_PINNED = denoBrand?.PINNED_REFERENCE_NAMES ?? []

const V0 = HIGH_TRUST_AUTHORS[0]
const V1 = HIGH_TRUST_AUTHORS[1]
const url = (a: { owner: string; repo: string }) => `https://github.com/${a.owner}/${a.repo}`

/** Two verified repos (one spanning two pages), a hog repo for the cap, mixed noise. */
function fixture(): FakeSkillRow[] {
  const rows: FakeSkillRow[] = []
  let i = 0
  for (let k = 0; k < 1300; k++)
    rows.push(makeRow(i++, { name: `v0-${k}`, repo_url: `${url(V0)}/tree/main/s${k}`, stars: 3 }))
  for (let k = 0; k < 40; k++)
    rows.push(
      makeRow(i++, {
        name: `V1-${k}`,
        repo_url: `${url(V1)}/`,
        quarantined: k % 2 === 0,
        installable: k % 2 === 1,
        stars: null,
      })
    )
  for (let k = 0; k < 30; k++)
    rows.push(
      makeRow(i++, { name: `hog-${k}`, repo_url: 'https://github.com/hog/hog', stars: 99999 })
    )
  for (let k = 0; k < 260; k++) rows.push(makeRow(i++, { name: `solo-${k}`, stars: 8000 - k }))
  rows.push(makeRow(i++, { name: null, stars: 50 }))
  rows.push(makeRow(i++, { name: 'Mixed-Case-Name', stars: 9000 }))
  return [...verifiedSeed(), ...rows]
}

const sorted = (s: ReadonlySet<string>) => [...s].sort()

if (denoTwinMod && denoBrand)
  describe(SUITE, () => {
    it('build the same set from the same rows (pages, cap, pinned names, brands)', async () => {
      const a = await nodeTwin.fetchTyposquatReferenceSet(createFakeSkillsClient(fixture()).client)
      const b = await denoTwin.fetchTyposquatReferenceSet(createFakeSkillsClient(fixture()).client)
      expect(sorted(b)).toEqual(sorted(a))
      // The fixture must reach each feature, or equality proves nothing.
      expect(a.has('v0-1299')).toBe(true) // page two
      expect(a.has('mixed-case-name')).toBe(true) // lowercased
      expect([...a].filter((n) => n.startsWith('hog-')).length).toBe(5) // cap
      expect(a.has('docx')).toBe(true) // pinned
      expect(a.has('github')).toBe(true) // brand
    })

    it('send the same requests in the same order', async () => {
      const fa = createFakeSkillsClient(fixture())
      const fb = createFakeSkillsClient(fixture())
      await nodeTwin.fetchTyposquatReferenceSet(fa.client)
      await denoTwin.fetchTyposquatReferenceSet(fb.client)
      expect(fb.requests).toEqual(fa.requests)
      // ... and the one high-trust rpc call, with the same arguments.
      expect(fa.rpcCalls).toHaveLength(1)
      expect(fb.rpcCalls).toEqual(fa.rpcCalls)
    })

    it('agree on capPerRepository for the same rows', () => {
      const rows = [
        ...Array.from({ length: 12 }, (_, k) => ({
          id: `a${k}`,
          name: `A-${k}`,
          repo_url: 'https://github.com/o/r/tree/main/x',
          stars: 100,
        })),
        ...Array.from({ length: 12 }, (_, k) => ({
          id: `b${k}`,
          name: `a-${k}`, // same names as the first repo, different case
          repo_url: 'https://GitHub.com/O/R/',
          stars: 90,
        })),
        { id: 'c', name: 'solo', repo_url: null, stars: 80 },
        { id: 'd', name: null, repo_url: 'https://github.com/z/z', stars: 70 },
      ]
      for (const limit of [3, 5, 200]) {
        expect(denoTwin.capPerRepository(rows, 5, limit)).toEqual(
          nodeTwin.capPerRepository(rows, 5, limit)
        )
      }
    })

    it('build the same set from an rpc reply the table rows do not contain', async () => {
      const reply = () => ({
        data: [
          { names: ['rpc-name-a', 'rpc-name-b'], row_count: 9, matched_repos: VERIFIED_URL_COUNT },
        ],
        error: null,
      })
      const a = await nodeTwin.fetchTyposquatReferenceSet(
        createFakeSkillsClient(fixture(), { rpcReply: reply }).client
      )
      const b = await denoTwin.fetchTyposquatReferenceSet(
        createFakeSkillsClient(fixture(), { rpcReply: reply }).client
      )
      expect(a.has('rpc-name-a')).toBe(true)
      expect(sorted(b)).toEqual(sorted(a))
    })

    it('reject the same malformed rpc replies with the same message', async () => {
      const replies = [
        { data: null, error: { message: 'boom' } },
        { data: [], error: null },
        { data: [{ names: [], row_count: 0, matched_repos: VERIFIED_URL_COUNT }], error: null },
        { data: [{ names: [1], row_count: 1, matched_repos: VERIFIED_URL_COUNT }], error: null },
        {
          data: [{ names: ['x'], row_count: '1', matched_repos: VERIFIED_URL_COUNT }],
          error: null,
        },
        { data: [{ names: [], row_count: 5, matched_repos: VERIFIED_URL_COUNT }], error: null },
        { data: [{ names: ['x'], row_count: 5 }], error: null },
        { data: [{ names: ['x'], row_count: 5, matched_repos: '50' }], error: null },
        { data: [{ names: ['x'], row_count: 5, matched_repos: 44 }], error: null },
      ]
      for (const reply of replies) {
        const run = (twin: typeof nodeTwin) =>
          twin
            .fetchTyposquatReferenceSet(
              createFakeSkillsClient(fixture(), { rpcReply: () => reply }).client
            )
            .then(
              () => 'resolved',
              (e: Error) => e.message
            )
        const a = await run(nodeTwin)
        expect(a).not.toBe('resolved')
        expect(await run(denoTwin as typeof nodeTwin)).toBe(a)
      }
    })

    it('core PINNED_REFERENCE_NAMES equals both brand-data mirrors (order included)', () => {
      expect(CORE_PINNED.length).toBeGreaterThan(0)
      expect([...NODE_MIRROR_PINNED]).toEqual([...CORE_PINNED])
      expect([...DENO_MIRROR_PINNED]).toEqual([...CORE_PINNED])
    })

    it('reject an empty stars source with the same message', async () => {
      const rows = () => [...verifiedSeed(), makeRow(1, { quarantined: true })]
      const run = (twin: typeof nodeTwin) =>
        twin.fetchTyposquatReferenceSet(createFakeSkillsClient(rows()).client).then(
          () => 'resolved',
          (e: Error) => e.message
        )
      const a = await run(nodeTwin)
      expect(a).not.toBe('resolved')
      expect(await run(denoTwin as typeof nodeTwin)).toBe(a)
    })

    it('reject a stars page with no data array with the same message', async () => {
      const rows = () => [
        ...verifiedSeed(),
        ...Array.from({ length: 1200 }, (_, i) =>
          makeRow(i, { name: 'par-hog-' + i, repo_url: 'https://github.com/par/hog', stars: 500 })
        ),
      ]
      for (const later of [false, true]) {
        const run = (twin: typeof nodeTwin) =>
          twin
            .fetchTyposquatReferenceSet(
              createFakeSkillsClient(rows(), {
                dataOn: (r) =>
                  r.source === 'stars' && r.isLaterPage === later ? { data: null } : null,
              }).client
            )
            .then(
              () => 'resolved',
              (e: Error) => e.message
            )
        const a = await run(nodeTwin)
        expect(a).not.toBe('resolved')
        expect(await run(denoTwin as typeof nodeTwin)).toBe(a)
      }
    })

    it('reject a page-3 stars page with no data array with the same message', async () => {
      const rows = () => [
        ...verifiedSeed(),
        ...Array.from({ length: 2500 }, (_, i) =>
          makeRow(i, { name: 'par3-hog-' + i, repo_url: 'https://github.com/par3/hog', stars: 500 })
        ),
      ]
      for (const data of [null, undefined]) {
        const run = (twin: typeof nodeTwin) => {
          let seen = 0
          return twin
            .fetchTyposquatReferenceSet(
              createFakeSkillsClient(rows(), {
                dataOn: (r) => (r.source === 'stars' && ++seen === 3 ? { data } : null),
              }).client
            )
            .then(
              () => 'resolved',
              (e: Error) => e.message
            )
        }
        const a = await run(nodeTwin)
        expect(a).toMatch(/page 3 returned no data array/)
        expect(await run(denoTwin as typeof nodeTwin)).toBe(a)
      }
    })
  })
