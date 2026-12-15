// Paginated prefetch tests (SMI-4861 PostgREST max-rows cap; SMI-7358 keyset paging)
//
// SMI-4861: an unbounded `.select()` is silently capped at `max-rows` (1000),
// so the prefetch walks the table in pages.
// SMI-7358: pages must be fetched by keyset (`repo_url > lastKey`), never by
// `.range()`. `.range()` is SQL OFFSET, whose cost grows with depth: on prod
// (556k rows) page 45 took 20.5 s and every discovery run's prefetch timed
// out at ~8% coverage. The fake below throws on `.range()`, and models the
// server's keyset filter so coverage, ordering and resume points are real.

import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  prefetchExistingSkills,
  PREFETCH_PAGE_SIZE,
  MAX_PREFETCH_PAGES,
} from '../../indexer/prefetch-existing-skills.ts'

interface Row {
  repo_url: string
  repo_updated_at: string | null
  skill_path: string | null
  tree_hash: string | null
  last_tree_hash_check: string | null
}

interface PageRequest {
  gt: string | null
  limit: number | null
  order: { column: string; ascending: boolean } | null
}

/**
 * Fake of the supabase chain `.from().select().not()[.gt()].order().limit()`.
 * Emulates PostgREST: filters `repo_url > gt`, sorts by the requested column
 * in the requested direction (PostgREST's default is ascending), and never
 * returns more than PREFETCH_PAGE_SIZE rows. `.range()` throws, so any
 * regression to OFFSET paging fails loudly. Honouring the direction matters:
 * a descending sort with a `>` cursor would stop the real walk after one page.
 */
function makeFakeSupabase(
  dataset: Row[],
  opts: { failOnPage?: number } = {}
): { client: SupabaseClient; requests: PageRequest[] } {
  const requests: PageRequest[] = []
  const ascending = [...dataset].sort((a, b) =>
    a.repo_url < b.repo_url ? -1 : a.repo_url > b.repo_url ? 1 : 0
  )
  const descending = [...ascending].reverse()
  const client = {
    from: () => ({
      select: () => ({
        not: () => {
          const req: PageRequest = { gt: null, limit: null, order: null }
          const builder = {
            gt: (col: string, value: string) => {
              expect(col).toBe('repo_url')
              req.gt = value
              return builder
            },
            order: (col: string, o?: { ascending?: boolean }) => {
              expect(col).toBe('repo_url')
              req.order = { column: col, ascending: o?.ascending ?? true }
              return builder
            },
            range: () => {
              throw new Error('SMI-7358: prefetch must not page with .range() (SQL OFFSET)')
            },
            limit: (n: number) => {
              req.limit = n
              requests.push(req)
              const page = requests.length - 1
              if (opts.failOnPage === page) {
                return Promise.resolve({ data: null, error: { message: 'statement timeout' } })
              }
              const sorted = req.order?.ascending === false ? descending : ascending
              const after = req.gt === null ? sorted : sorted.filter((r) => r.repo_url > req.gt!)
              const width = Math.min(n, PREFETCH_PAGE_SIZE)
              return Promise.resolve({ data: after.slice(0, width), error: null })
            },
          }
          return builder
        },
      }),
    }),
  } as unknown as SupabaseClient
  return { client, requests }
}

function makeRows(count: number, withHashEvery = 0): Row[] {
  return Array.from({ length: count }, (_, i) => ({
    repo_url: `https://github.com/owner/repo${String(i).padStart(7, '0')}/tree/main/skills/s${i}`,
    repo_updated_at: `2026-05-15T00:00:${String(i % 60).padStart(2, '0')}Z`,
    skill_path: `skills/s${i}`,
    tree_hash: withHashEvery && i % withHashEvery === 0 ? `blob${i}` : null,
    last_tree_hash_check: withHashEvery && i % withHashEvery === 0 ? '2026-05-15T16:00:00Z' : null,
  }))
}

describe('prefetchExistingSkills — keyset-paginated prefetch (SMI-4861, SMI-7358)', () => {
  it('single page: loads all rows when corpus < page size', async () => {
    const { client, requests } = makeFakeSupabase(makeRows(250))
    const { existingRepoUpdatedAt, rowsScanned } = await prefetchExistingSkills(client, 'req-1')
    expect(rowsScanned).toBe(250)
    expect(existingRepoUpdatedAt.size).toBe(250)
    expect(requests).toEqual([
      { gt: null, limit: PREFETCH_PAGE_SIZE, order: { column: 'repo_url', ascending: true } },
    ])
  })

  it('REGRESSION (SMI-7358): every page after the first resumes after the previous page’s last key', async () => {
    const rows = makeRows(5500)
    const { client, requests } = makeFakeSupabase(rows)
    const { existingRepoUpdatedAt, rowsScanned } = await prefetchExistingSkills(client, 'req-2')
    expect(rowsScanned).toBe(5500)
    // Coverage: every row exactly once.
    expect(existingRepoUpdatedAt.size).toBe(5500)
    for (const r of rows) expect(existingRepoUpdatedAt.has(r.repo_url)).toBe(true)
    // 5 full pages + 1 short page.
    expect(requests).toHaveLength(6)
    expect(requests[0].gt).toBeNull()
    // A `>` cursor is only correct over an ascending sort.
    for (const r of requests) expect(r.order).toEqual({ column: 'repo_url', ascending: true })
    const sortedUrls = rows.map((r) => r.repo_url).sort()
    for (let p = 1; p < requests.length; p++) {
      // The keyset cursor is the last repo_url of page p-1, in server order.
      expect(requests[p].gt).toBe(sortedUrls[p * PREFETCH_PAGE_SIZE - 1])
    }
  })

  it('terminates on an exactly-divisible corpus (one extra empty probe)', async () => {
    const { client, requests } = makeFakeSupabase(makeRows(2 * PREFETCH_PAGE_SIZE))
    const { rowsScanned } = await prefetchExistingSkills(client, 'req-3')
    expect(rowsScanned).toBe(2 * PREFETCH_PAGE_SIZE)
    expect(requests).toHaveLength(3)
  })

  it('seeds treeHashCache with the bare-repo-URL + skill_path key across pages', async () => {
    const { client } = makeFakeSupabase(makeRows(1500, 3))
    const { treeHashCache } = await prefetchExistingSkills(client, 'req-4')
    expect(treeHashCache.size).toBe(Math.ceil(1500 / 3))
    const entry = treeHashCache.get('https://github.com/owner/repo0000000:skills/s0')
    expect(entry).toEqual({ tree_hash: 'blob0', last_tree_hash_check: '2026-05-15T16:00:00Z' })
    // A row only on page 2 (index 1002) is present.
    expect(treeHashCache.has('https://github.com/owner/repo0001002:skills/s1002')).toBe(true)
  })

  it('non-fatal on a mid-walk error: returns the pages collected so far', async () => {
    const { client, requests } = makeFakeSupabase(makeRows(3000), { failOnPage: 1 })
    const { existingRepoUpdatedAt, rowsScanned } = await prefetchExistingSkills(client, 'req-5')
    expect(rowsScanned).toBe(PREFETCH_PAGE_SIZE)
    expect(existingRepoUpdatedAt.size).toBe(PREFETCH_PAGE_SIZE)
    expect(requests).toHaveLength(2)
  })

  it('stops at the page bound and logs an informational bounded event', async () => {
    // A fake that always returns a full page with ever-increasing keys never runs out.
    const requests: string[] = []
    let n = 0
    const fullPage = () =>
      Array.from({ length: PREFETCH_PAGE_SIZE }, () => {
        n += 1
        return {
          repo_url: `https://github.com/o/r${String(n).padStart(10, '0')}`,
          repo_updated_at: null,
          skill_path: null,
          tree_hash: null,
          last_tree_hash_check: null,
        }
      })
    const builder = {
      gt: () => builder,
      order: () => builder,
      limit: () => {
        requests.push('page')
        return Promise.resolve({ data: fullPage(), error: null })
      },
    }
    const client = {
      from: () => ({ select: () => ({ not: () => builder }) }),
    } as unknown as SupabaseClient
    const logs: string[] = []
    const errors: string[] = []
    const origLog = console.log
    const origErr = console.error
    console.log = (msg: string) => logs.push(msg)
    console.error = (msg: string) => errors.push(msg)
    try {
      const { rowsScanned } = await prefetchExistingSkills(client, 'req-6')
      expect(requests).toHaveLength(MAX_PREFETCH_PAGES)
      expect(rowsScanned).toBe(MAX_PREFETCH_PAGES * PREFETCH_PAGE_SIZE)
    } finally {
      console.log = origLog
      console.error = origErr
    }
    const bounded = logs
      .map((e) => JSON.parse(e))
      .find((e) => e.event === 'repo_updated_at_prefetch_bounded')
    expect(bounded).toMatchObject({
      request_id: 'req-6',
      max_pages: MAX_PREFETCH_PAGES,
      rows_scanned: MAX_PREFETCH_PAGES * PREFETCH_PAGE_SIZE,
    })
    // Reaching the bound is expected, so nothing is written to stderr.
    expect(errors).toEqual([])
  })
})
