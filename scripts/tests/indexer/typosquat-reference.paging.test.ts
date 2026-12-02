/**
 * SMI-7279: the typosquat reference set is either complete or absent, never
 * silently partial. Runs against BOTH twins (Node and Deno) with the same fake.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import * as nodeTwin from '../../indexer/typosquat-reference.ts'
import { fileURLToPath } from 'node:url'
import { importDecrypted } from '../lib/git-crypt-lock.ts'
import { HIGH_TRUST_AUTHORS } from '../../indexer/high-trust-authors.ts'
import { PINNED_REFERENCE_NAMES } from '../../../packages/core/src/security/scanner/typosquat-reference-list.ts'
import {
  createFakeSkillsClient,
  makeRow,
  verifiedSeed,
  VERIFIED_URL_COUNT,
  type FakeOptions,
  type FakeSkillRow,
} from './typosquat-reference.fake.ts'

const VERIFIED = HIGH_TRUST_AUTHORS[0]
const VERIFIED_BARE = `https://github.com/${VERIFIED.owner}/${VERIFIED.repo}`

// SMI-7298: a static import of a ciphertext Deno twin fails at transform time on a locked lane,
// before any skip can run. importDecrypted loads it only when decrypted, registers a skipped suite
// with the reason when the lock was declared, and throws when it was not.
const denoTwin = await importDecrypted(
  fileURLToPath(
    new URL('../../../supabase/functions/indexer/typosquat-reference.ts', import.meta.url)
  ),
  'typosquat reference builder (deno twin)',
  () => import('../../../supabase/functions/indexer/typosquat-reference.ts')
)
const twins = [['node', nodeTwin], ...(denoTwin ? [['deno', denoTwin]] : [])] as [
  string,
  typeof nodeTwin,
][]

// 90% of the verified repos must match (a ratio of the input, not a hard-coded count).
const FLOOR = Math.ceil(0.9 * VERIFIED_URL_COUNT)

function verifiedRow(i: number, over: Partial<FakeSkillRow> = {}): FakeSkillRow {
  return makeRow(i, {
    author: VERIFIED.owner,
    name: `ht-name-${String(i).padStart(4, '0')}`,
    repo_url: `${VERIFIED_BARE}/tree/main/skills/s${i}`,
    stars: 10,
    ...over,
  })
}

afterEach(() => vi.restoreAllMocks())

describe.each(twins)('typosquat reference builder (%s twin)', (_label, twin) => {
  const build = (rows: FakeSkillRow[], options?: FakeOptions) => {
    const fake = createFakeSkillsClient([...verifiedSeed(), ...rows], options)
    return { fake, run: () => twin.fetchTyposquatReferenceSet(fake.client) }
  }

  // ---- high-trust source: ONE rpc call, never paged, never post-filtered ----

  it('takes the high-trust names from the rpc reply, not from table reads', async () => {
    const { run, fake } = build([makeRow(1)], {
      rpcReply: () => ({
        data: [
          {
            names: ['rpc-only-name', 'another-rpc-name'],
            row_count: 7,
            matched_repos: VERIFIED_URL_COUNT,
          },
        ],
        error: null,
      }),
    })
    const names = await run()
    expect(names.has('rpc-only-name')).toBe(true)
    expect(names.has('another-rpc-name')).toBe(true)
    expect(fake.rpcCalls).toHaveLength(1)
    expect(fake.rpcCalls[0].fn).toBe('typosquat_verified_repo_names')
    // No table read may stand in for the rpc: none of the requests is high-trust.
    expect(fake.requests.filter((r) => r.source === 'high-trust')).toEqual([])
  })

  it('passes every HIGH_TRUST_AUTHORS entry as a lowercased, de-duplicated bare repo URL', async () => {
    const { run, fake } = build([makeRow(1)])
    await run()
    expect(fake.rpcCalls).toHaveLength(1)
    const sent = fake.rpcCalls[0].args.p_repo_urls as string[]
    const expected = [
      ...new Set(
        HIGH_TRUST_AUTHORS.map((a) => `https://github.com/${a.owner}/${a.repo}`.toLowerCase())
      ),
    ]
    expect(sent).toEqual(expected)
    expect(expected.length).toBeGreaterThanOrEqual(50)
    // The mixed-case owner must have been lowercased, not sent as-is.
    expect(HIGH_TRUST_AUTHORS.some((a) => a.owner !== a.owner.toLowerCase())).toBe(true)
    expect(sent.every((u) => u === u.toLowerCase())).toBe(true)
    expect(sent).toContain('https://github.com/salesforcecommercecloud/b2c-developer-tooling')
  })

  it('keeps a verified repo larger than max_rows complete (the rpc is not subject to the row cap)', async () => {
    const rows = Array.from({ length: 2515 }, (_, i) => verifiedRow(i))
    const names = await build(rows).run()
    expect([...names].filter((n) => n.startsWith('ht-name-')).length).toBe(2515)
  })

  const badReplies: Array<
    [string, () => { data: unknown; error: { message: string } | null }, RegExp]
  > = [
    ['an rpc error', () => ({ data: null, error: { message: 'boom-rpc' } }), /boom-rpc/],
    ['zero rows', () => ({ data: [], error: null }), /exactly one row/i],
    [
      'two rows',
      () => ({
        data: [
          { names: ['a-name'], row_count: 1, matched_repos: VERIFIED_URL_COUNT },
          { names: ['b-name'], row_count: 1, matched_repos: VERIFIED_URL_COUNT },
        ],
        error: null,
      }),
      /exactly one row/i,
    ],
    ['a null reply', () => ({ data: null, error: null }), /exactly one row/i],
    [
      'names that is not an array',
      () => ({
        data: [{ names: 'a-name', row_count: 1, matched_repos: VERIFIED_URL_COUNT }],
        error: null,
      }),
      /names/i,
    ],
    [
      'names holding a non-string',
      () => ({
        data: [{ names: ['ok-name', 42], row_count: 2, matched_repos: VERIFIED_URL_COUNT }],
        error: null,
      }),
      /names/i,
    ],
    [
      'a row_count that is not a number',
      () => ({
        data: [{ names: ['a-name'], row_count: '1', matched_repos: VERIFIED_URL_COUNT }],
        error: null,
      }),
      /row_count/i,
    ],
    [
      'row_count 0 (a lost filter or a wrong key matches nothing)',
      () => ({
        data: [{ names: [], row_count: 0, matched_repos: VERIFIED_URL_COUNT }],
        error: null,
      }),
      /row_count/i,
    ],
    [
      'rows matched but no names (a broken function)',
      () => ({
        data: [{ names: [], row_count: 5, matched_repos: VERIFIED_URL_COUNT }],
        error: null,
      }),
      /no names/i,
    ],
    [
      'matched_repos missing',
      () => ({ data: [{ names: ['a-name'], row_count: 5 }], error: null }),
      /matched_repos/i,
    ],
    [
      'a matched_repos that is not a number',
      () => ({ data: [{ names: ['a-name'], row_count: 5, matched_repos: '50' }], error: null }),
      /matched_repos/i,
    ],
    [
      'matched_repos just below the 90% floor',
      () => ({
        data: [{ names: ['a-name'], row_count: 5, matched_repos: FLOOR - 1 }],
        error: null,
      }),
      /matched/i,
    ],
  ]

  // The ratio is the policy, so pin it. The floor is derived from the live
  // HIGH_TRUST_AUTHORS count, so assert the derivation, not today's number:
  // pinning "50" would fail every unrelated change to the verified list.
  it('exports the match ratio as 0.9, and the floor is ceil(0.9 x verified repos)', () => {
    expect(twin.MIN_MATCHED_REPO_RATIO).toBe(0.9)
    expect(VERIFIED_URL_COUNT).toBeGreaterThan(0)
    expect(FLOOR).toBe(Math.ceil(0.9 * VERIFIED_URL_COUNT))
    expect(FLOOR).toBeLessThan(VERIFIED_URL_COUNT)
  })

  it('passes with matched_repos exactly at the floor', async () => {
    const { run } = build([makeRow(1)], {
      rpcReply: () => ({
        data: [{ names: ['floor-name'], row_count: 5, matched_repos: FLOOR }],
        error: null,
      }),
    })
    expect((await run()).has('floor-name')).toBe(true)
  })

  it.each(badReplies)('throws on %s', async (_what, reply, message) => {
    const { run } = build([makeRow(1)], { rpcReply: reply })
    await expect(run()).rejects.toThrow(message)
  })

  it('throws when the stars request replies with an error', async () => {
    const { run } = build([makeRow(1)], {
      errorOn: (r) => (r.source === 'stars' ? 'boom-stars' : null),
    })
    await expect(run()).rejects.toThrow(/boom-stars/)
  })

  it('caps the stars source at five skills per repository and still fills 200 names', async () => {
    const hog = Array.from({ length: 60 }, (_, i) =>
      makeRow(i, {
        name: `hog-skill-${i}`,
        repo_url: 'https://github.com/hog/hog',
        stars: 90000,
      })
    )
    const others = Array.from({ length: 250 }, (_, i) =>
      makeRow(1000 + i, { name: `other-${i}`, stars: 5000 - i })
    )
    const { run } = build([...hog, ...others])
    const names = await run()
    expect([...names].filter((n) => n.startsWith('hog-skill-')).length).toBe(5)
    expect([...names].filter((n) => n.startsWith('other-')).length).toBe(195)
  })

  it('keyset-pages the stars source across a page boundary inside a stars tie', async () => {
    // 1,000 rows from one repo fill page one (all stars 500); 400 more rows from
    // distinct repos tie at 500, so only `stars = 500 AND id > last` reaches them.
    const hog = Array.from({ length: 1000 }, (_, i) =>
      makeRow(i, { name: `tie-hog-${i}`, repo_url: 'https://github.com/tie/hog', stars: 500 })
    )
    const rest = Array.from({ length: 400 }, (_, i) =>
      makeRow(2000 + i, { name: `tie-rest-${i}`, stars: 500 })
    )
    const { run } = build([...hog, ...rest])
    const names = await run()
    expect([...names].filter((n) => n.startsWith('tie-hog-')).length).toBe(5)
    expect([...names].filter((n) => n.startsWith('tie-rest-')).length).toBe(195)
  })

  it('never asks the stars query for an exact count (it times out on prod: 18.7 s > 8 s)', async () => {
    // Two pages: the first request is where a count would be requested.
    const rows = Array.from({ length: 1400 }, (_, i) =>
      makeRow(i, { name: 'cnt-hog-' + i, repo_url: 'https://github.com/cnt/hog', stars: 500 })
    )
    const { run, fake } = build(rows)
    await run()
    const stars = fake.requests.filter((r) => r.source === 'stars')
    expect(stars.length).toBeGreaterThanOrEqual(2)
    expect(stars.filter((r) => r.countExact)).toEqual([])
  })

  it('keeps paging past short pages when max_rows is below the page size (no count needed)', async () => {
    // max_rows 300 < page size 1000: every reply is "short". Only an empty page may end the read.
    const hog = Array.from({ length: 700 }, (_, i) =>
      makeRow(i, { name: 'short-hog-' + i, repo_url: 'https://github.com/short/hog', stars: 800 })
    )
    const rest = Array.from({ length: 300 }, (_, i) =>
      makeRow(2000 + i, { name: 'short-rest-' + i, stars: 700 - i })
    )
    const { run } = build([...hog, ...rest], { maxRows: 300 })
    const names = await run()
    expect([...names].filter((n) => n.startsWith('short-rest-')).length).toBe(195)
  })

  it('throws when the stars query matches nothing (an empty FIRST page)', async () => {
    // Every row is excluded from the stars source: quarantined or not installable.
    const { run } = build([makeRow(1, { quarantined: true }), makeRow(2, { installable: false })])
    await expect(run()).rejects.toThrow(/top starred.*no rows returned/i)
  })

  it('an empty page AFTER some rows is a normal end of the stars read', async () => {
    const { run, fake } = build([makeRow(1, { name: 'only-starred', stars: 9 })])
    expect((await run()).has('only-starred')).toBe(true)
    expect(fake.requests.filter((r) => r.source === 'stars')).toHaveLength(2)
  })

  describe('a stars page whose data is not an array is a throw, never a smaller set', () => {
    const hog = () =>
      Array.from({ length: 1200 }, (_, i) =>
        makeRow(i, { name: 'na-hog-' + i, repo_url: 'https://github.com/na/hog', stars: 500 })
      )

    it('first page data: null', async () => {
      const { run } = build(hog(), {
        dataOn: (r) => (r.source === 'stars' && !r.isLaterPage ? { data: null } : null),
      })
      await expect(run()).rejects.toThrow(/page 1.*no data array/i)
    })

    it('later page data: null, even after a full first page', async () => {
      const { run } = build(hog(), {
        dataOn: (r) => (r.source === 'stars' && r.isLaterPage ? { data: null } : null),
      })
      await expect(run()).rejects.toThrow(/page 2.*no data array/i)
    })

    it.each([
      ['an object', { rows: [] }],
      ['a string', 'oops'],
      ['undefined', undefined],
    ])('a later page whose data is %s', async (_what, data) => {
      const { run } = build(hog(), {
        dataOn: (r) => (r.source === 'stars' && r.isLaterPage ? { data } : null),
      })
      await expect(run()).rejects.toThrow(/no data array/i)
    })

    // Page 3 of a read that needs 3 pages: 2,500 rows from ONE repo cap at 5 names,
    // so the 200-name target is never reached before the data runs out.
    const threePages = () =>
      Array.from({ length: 2500 }, (_, i) =>
        makeRow(i, { name: 'p3-hog-' + i, repo_url: 'https://github.com/p3/hog', stars: 500 })
      )
    const nthStarsPage = (n: number, data: unknown) => {
      let seen = 0
      return (r: { source: string }) => (r.source === 'stars' && ++seen === n ? { data } : null)
    }

    it.each([
      ['null', null],
      ['undefined', undefined],
    ])('page 3 data: %s throws naming page 3', async (_what, data) => {
      const { run, fake } = build(threePages(), { dataOn: nthStarsPage(3, data) })
      await expect(run()).rejects.toThrow(/page 3 returned no data array/i)
      expect(fake.requests.filter((r) => r.source === 'stars')).toHaveLength(3)
    })

    it('Safe wrapper: a page-3 null emits typosquat_reference_failed and returns undefined', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const fake = createFakeSkillsClient([...verifiedSeed(), ...threePages()], {
        dataOn: nthStarsPage(3, null),
      })
      expect(await twin.fetchTyposquatReferenceSetSafe(fake.client)).toBeUndefined()
      const failed = err.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.startsWith('{'))
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .find((e) => e.event === 'typosquat_reference_failed')
      expect(String(failed?.reason)).toMatch(/page 3 returned no data array/)
    })

    it('Safe wrapper: a later-page null emits typosquat_reference_failed and returns undefined', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const fake = createFakeSkillsClient([...verifiedSeed(), ...hog()], {
        dataOn: (r) => (r.source === 'stars' && r.isLaterPage ? { data: null } : null),
      })
      expect(await twin.fetchTyposquatReferenceSetSafe(fake.client)).toBeUndefined()
      const events = (calls: unknown[][]) =>
        calls
          .map((c) => String(c[0]))
          .filter((l) => l.startsWith('{'))
          .map((l) => JSON.parse(l) as Record<string, unknown>)
      expect(events(err.mock.calls).some((e) => e.event === 'typosquat_reference_failed')).toBe(
        true
      )
      expect(events(log.mock.calls).some((e) => e.event === 'typosquat_reference_built')).toBe(
        false
      )
    })
  })

  it('throws when the stars source cannot fill 200 names within the page ceiling', async () => {
    // 21,000 rows from ONE repo: five names at most, so the ceiling (20 pages)
    // is reached with the set unfilled.
    const rows = Array.from({ length: 21000 }, (_, i) =>
      makeRow(i, { name: `lone-${i}`, repo_url: 'https://github.com/lone/lone', stars: 7 })
    )
    const { run } = build(rows)
    await expect(run()).rejects.toThrow(/ceiling/i)
  })

  it('always includes the pinned document names and the brand aliases', async () => {
    const { run } = build([makeRow(1)])
    const names = await run()
    for (const pinned of ['docx', 'pdf', 'pptx', 'xlsx']) expect(names.has(pinned)).toBe(true)
    for (const brand of ['github', 'slack', 'discord', 'openai', 'notion', 'stripe', 'supabase'])
      expect(names.has(brand)).toBe(true)
    expect(names.has('1password')).toBe(true)
  })

  describe('safe wrapper', () => {
    it('emits typosquat_reference_built with the source counts', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const rows = Array.from({ length: 3 }, (_, i) => verifiedRow(i))
      const fake = createFakeSkillsClient([...verifiedSeed(), ...rows])
      const names = await twin.fetchTyposquatReferenceSetSafe(fake.client)
      const events = log.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.startsWith('{'))
        .map((l) => JSON.parse(l) as Record<string, unknown>)
      const built = events.find((e) => e.event === 'typosquat_reference_built')
      expect(built).toMatchObject({
        names: names!.size,
        high_trust: verifiedSeed().length + 3,
        matched_repos: VERIFIED_URL_COUNT,
        pinned: PINNED_REFERENCE_NAMES.length,
      })
      expect(typeof built?.stars).toBe('number')
    })

    it('returns undefined and emits typosquat_reference_failed when no verified repo has rows', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      // Default fake, zero verified rows: the true reply is row_count 0, matched_repos 0.
      const fake = createFakeSkillsClient([makeRow(1)])
      expect(await twin.fetchTyposquatReferenceSetSafe(fake.client)).toBeUndefined()
      const failed = err.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.startsWith('{'))
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .find((e) => e.event === 'typosquat_reference_failed')
      expect(failed).toBeDefined()
    })

    it('returns undefined and emits typosquat_reference_failed when the build throws', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const fake = createFakeSkillsClient([verifiedRow(1)], {
        rpcThrow: () => 'network-down',
      })
      const names = await twin.fetchTyposquatReferenceSetSafe(fake.client as SupabaseClient)
      expect(names).toBeUndefined()
      const events = err.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.startsWith('{'))
        .map((l) => JSON.parse(l) as Record<string, unknown>)
      const failed = events.find((e) => e.event === 'typosquat_reference_failed')
      expect(failed).toBeDefined()
      expect(String(failed?.reason)).toMatch(/network-down/)
    })
  })
})
