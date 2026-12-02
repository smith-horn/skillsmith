/**
 * SMI-7113: the 48h block-history lookup must see the WHOLE window, not its newest 1,000 rows.
 * @module scripts/tests/indexer/batch-upsert-waf-lookup-pages
 *
 * The defer guard (scheduled discovery only) and the "newly blocked" alert both read that lookup. A lookup that stops
 * at one PostgREST page lets an older, still-recent repo fall off the end: it is re-sent
 * inside its 24h window and re-alerted as new. Both twins run every case.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as nodeMod from '../../indexer/indexer-runners.batch.ts'
import { fileURLToPath } from 'node:url'
import { importDecrypted } from '../lib/git-crypt-lock.ts'
import {
  T0,
  HOUR,
  blockingRows,
  fillerBlocks,
  makeDb,
  makeItems,
  sentUrls,
  urlOf,
} from './batch-upsert-waf.test-helpers.ts'

type Mod = typeof nodeMod

// SMI-7298: a static import of the ciphertext Deno twin fails at transform time on a locked lane,
// before any skip can run. importDecrypted loads it only when decrypted, registers a skipped suite
// with the reason when the lock was declared, and throws when it was not.
const denoMod = await importDecrypted(
  fileURLToPath(
    new URL('../../../supabase/functions/indexer/indexer-runners.batch.ts', import.meta.url)
  ),
  'block-history lookup completeness (Deno twin)',
  () => import('../../../supabase/functions/indexer/indexer-runners.batch.ts')
)
const TARGET = urlOf(17)
const targetRow = (ageMs: number) => ({
  created_at: new Date(T0 - ageMs).toISOString(),
  metadata: { repo_url: TARGET },
})
const flush = (m: Mod, db: ReturnType<typeof makeDb>) =>
  m.flushUpsertAccumulator(db.db, makeItems(53), new Set(), 2000, { nowMs: T0 })

describe.each([['scripts twin', nodeMod], ...(denoMod ? [['Deno twin', denoMod]] : [])] as [
  string,
  Mod,
][])('block-history lookup completeness (%s)', (_label, m) => {
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => vi.restoreAllMocks())

  it('defers a repo that is only on page two behind 1,100 newer rows', async () => {
    const t = makeDb({
      respond: blockingRows([TARGET]),
      recent: [...fillerBlocks(1100, 10 * 60 * 1000), targetRow(2 * HOUR)],
    })
    const r = await flush(m, t)

    expect(t.ranges).toEqual([
      [0, 999],
      [1000, 1999],
    ])
    expect(sentUrls(t.upserts)).not.toContain(TARGET)
    expect(r.deferredCount).toBe(1)
    expect(r.failed).toBe(0)
    expect(r.blocked).toEqual([])
    expect(r.newlyBlocked).toEqual([])
    expect(t.blockAudits()).toEqual([])
    expect(r.lookupTruncated).toBe(false)
  })

  it('keeps asking until a short page: 2,500 rows take three pages and are not truncated', async () => {
    const t = makeDb({
      respond: blockingRows([TARGET]),
      recent: [...fillerBlocks(2400, 10 * 60 * 1000), targetRow(2 * HOUR)],
    })
    const r = await flush(m, t)
    expect(t.ranges).toEqual([
      [0, 999],
      [1000, 1999],
      [2000, 2999],
    ])
    expect(r.deferredCount).toBe(1)
    expect(r.lookupTruncated).toBe(false)
  })

  it('a 25h-old block beyond page one is probed, and is known (not newly blocked)', async () => {
    const t = makeDb({
      respond: blockingRows([TARGET]),
      recent: [...fillerBlocks(1100, 10 * 60 * 1000), targetRow(25 * HOUR)],
    })
    const r = await flush(m, t)
    expect(sentUrls(t.upserts)).toContain(TARGET)
    expect(r.blocked.map((b) => b.repoUrl)).toEqual([TARGET])
    expect(r.newlyBlocked).toEqual([])
  })

  it.each([
    ['scheduled discovery', {}],
    ['backfill', { backfillMode: true }],
  ])(
    'at the page bound (%s) NOTHING is withheld: every row is sent, blocked rows are still recorded, none is newly blocked',
    async (_mode, waf) => {
      // 20,000 newer rows fill the 20-page bound; the target (25h old: normally probed) is row 20,001.
      const t = makeDb({
        respond: blockingRows([TARGET]),
        recent: [
          ...fillerBlocks(20_000, 10 * 60 * 1000),
          targetRow(25 * HOUR),
          ...fillerBlocks(100, 30 * HOUR),
        ],
      })
      const r = await m.flushUpsertAccumulator(t.db, makeItems(53), new Set(), 2000, {
        nowMs: T0,
        ...waf,
      })

      expect(t.ranges).toHaveLength(20)
      expect(r.lookupTruncated).toBe(true)
      // Nothing deferred: all 53 rows reached the database (one chunk holding the blocked row,
      // then its bisect halves), and the target itself was sent.
      expect(r.deferredCount).toBe(0)
      expect(sentUrls(t.upserts)).toContain(TARGET)
      expect(new Set(sentUrls(t.upserts)).size).toBe(53)
      expect(r.indexed).toBe(52)
      expect(r.failed).toBe(1)
      // The blocked row is isolated and recorded as usual; a partial map proves nothing, so it
      // is NOT classified newly blocked.
      expect(r.blocked.map((b) => b.repoUrl)).toEqual([TARGET])
      expect(r.newlyBlocked).toEqual([])
      expect(t.blockAudits()).toHaveLength(1)
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('page bound')
      const report = m.toBlockReport(r)
      expect(report.upsert_block_lookup_truncated).toBe(true)
      expect(report.upsert_deferred_count).toBe(0)
      expect(report.upsert_newly_blocked).toEqual([])
    }
  )

  it('CONTROL: the same target 25h old, with the window fully read (19,000 rows ahead), IS sent and known', async () => {
    const t = makeDb({
      respond: blockingRows([TARGET]),
      recent: [...fillerBlocks(19_000, 10 * 60 * 1000), targetRow(25 * HOUR)],
    })
    const r = await flush(m, t)
    expect(r.lookupTruncated).toBe(false)
    expect(sentUrls(t.upserts)).toContain(TARGET)
    expect(r.blocked.map((b) => b.repoUrl)).toEqual([TARGET])
    expect(r.newlyBlocked).toEqual([])
  })

  it('a page read that fails mid-lookup fails open: page one is discarded, nothing deferred, not truncated', async () => {
    // The target is on page ONE (read before page two fails): a lookup that kept the partial
    // map would defer it; fail-open must forget it.
    const t = makeDb({
      respond: blockingRows([TARGET]),
      recent: [targetRow(5 * 60 * 1000), ...fillerBlocks(1100, 10 * 60 * 1000)],
      errorFromOffset: 1000,
    })
    const r = await flush(m, t)
    expect(sentUrls(t.upserts)).toContain(TARGET)
    expect(r.deferredCount).toBe(0)
    expect(r.lookupTruncated).toBe(false)
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('lookup failed')
  })

  it('reports an untouched lookup as not truncated in the run report', () => {
    expect(m.emptyBlockReport().upsert_block_lookup_truncated).toBe(false)
  })
})
