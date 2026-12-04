/**
 * SMI-7325 T8 (recheck half) and T10: what recheck does with a live row it cannot refresh.
 *
 * The contract: in `shadow` and `apply`, a LIVE row whose SKILL.md is a symlink, a 451, a 404, an
 * unparseable URL or a transient failure is classified, logged and (apply only) deferred; NO skills
 * row changes and nothing is quarantined, in either mode. The real processRow / runRecheck run
 * against the stateful double in recheck.stuck-rows.test-helpers.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { runRecheck } from '../../indexer/recheck.ts'
import { newTally, tallyRecheckOutcome, storedLocation } from '../../indexer/recheck.outcomes.ts'
import { ALL_STALE_OUTCOMES } from '../../indexer/revalidate-stale-quarantines.types.ts'
import { makeRow, BASE_OPTS } from './recheck.test-helpers.ts'
import {
  liveRow,
  makeStuckDb,
  stubFetchByRepo,
  recheckRowLines,
} from './recheck.stuck-rows.test-helpers.ts'

const writeIndexerAuditLog = vi.fn<(...a: unknown[]) => Promise<undefined>>(async () => undefined)
vi.mock('../../indexer/indexer-audit-log.ts', () => ({
  writeIndexerAuditLog: (...args: unknown[]) => writeIndexerAuditLog(...args),
}))
vi.mock('../../indexer/_shared/github-auth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../indexer/_shared/github-auth.ts')>()
  return { ...actual, buildGitHubHeaders: vi.fn(async () => ({})) }
})

beforeEach(() => {
  writeIndexerAuditLog.mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => vi.restoreAllMocks())

/** The recheck counters object of the single audit row a run wrote. */
function counters(): Record<string, unknown> {
  expect(writeIndexerAuditLog).toHaveBeenCalledTimes(1)
  return (writeIndexerAuditLog.mock.calls[0][2] as { recheck: Record<string, unknown> }).recheck
}

const STUCK_REPOS = {
  gone: '404',
  link: 'symlink',
  sub: 'submodule',
  big: 'large',
  legal: 'legal451',
  flaky: '503',
} as const

function stuckRows() {
  return [
    liveRow('gone'),
    liveRow('link'),
    liveRow('sub'),
    liveRow('big'),
    liveRow('legal'),
    liveRow('flaky'),
    liveRow('unparseable', { repo_url: 'not-a-github-url' }),
  ]
}

describe('recheck — stuck live rows never change a skills row (T8a)', () => {
  it.each(['shadow', 'apply'] as const)(
    'mode %s: classified, logged, nothing written',
    async (mode) => {
      stubFetchByRepo(STUCK_REPOS)
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      const h = makeStuckDb({ rows: stuckRows() })

      await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: mode })

      // Absence: no skills row changed and nothing was quarantined by any route.
      expect(h.applied).toEqual([])
      // SMI-7325: not even the (always no-op) CAS-gated retag UPDATE is attempted for a live row.
      expect(h.updateAttempts).toBe(0)
      expect(h.rpcCalls.map(([n]) => n)).not.toContain('quarantine_skills_returning')
      expect(h.rpcCalls.map(([n]) => n)).not.toContain('quarantine_stale_skills')
      // Presence (same run): every stuck row WAS processed and classified, so the absence above is real.
      const c = counters()
      expect(c.candidate_count).toBe(7)
      expect(c.unreadable).toBe(3) // symlink + submodule + too-large
      expect(c.unavailable).toBe(1)
      expect(c.not_found_live).toBe(1)
      expect(c.unparseable_live).toBe(1)
      expect(c.fetch_error).toBe(1) // only the 503 is a fetch error now
      expect(c.stuck_mode).toBe(mode)
      expect(recheckRowLines(log)).toHaveLength(7)

      const recorded = h.rpcCalls.filter(([n]) => n === 'recheck_record_deferrals')
      if (mode === 'apply') {
        // Presence of the deferral write in apply...
        expect(recorded).toHaveLength(1)
        const ids = (recorded[0][1].p_rows as Array<{ skill_id: string }>).map((r) => r.skill_id)
        expect(ids.sort()).toEqual(
          ['id-big', 'id-gone', 'id-legal', 'id-link', 'id-sub', 'id-unparseable'].sort()
        )
        expect(c.deferred_written).toBe(6)
        // ...and the 503 was dropped: 1 of 7 transient rows is 14% > 10%, a throttled run.
        expect(c.deferral_writes_skipped_throttled).toBe(1)
      } else {
        expect(recorded).toHaveLength(0) // shadow writes no deferral
        expect(c.deferred_written).toBe(0)
      }
    }
  )

  it('mode off: old loader, no deferral rpc, no recheck_row lines', async () => {
    stubFetchByRepo({ link: 'symlink' })
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const h = makeStuckDb({ rows: [liveRow('link')] })
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'off' })
    // Presence: the stuck row WAS loaded (OFFSET loader) and classified, so the absences below are real.
    expect(counters().candidate_count).toBe(1)
    expect(counters().unreadable).toBe(1)
    const names = h.rpcCalls.map(([n]) => n)
    expect(names).not.toContain('recheck_pass1_page')
    expect(names).not.toContain('recheck_record_deferrals')
    expect(names).not.toContain('recheck_excluded_count')
    expect(recheckRowLines(log)).toHaveLength(0)
    expect(counters().stuck_mode).toBe('off')
  })
})

describe('recheck — live 404 and the retag UPDATE', () => {
  it('shadow/apply attempt no skills UPDATE for a live 404, and still record the outcome', async () => {
    for (const mode of ['shadow', 'apply'] as const) {
      stubFetchByRepo({ gone: '404' })
      vi.spyOn(console, 'log').mockImplementation(() => undefined)
      writeIndexerAuditLog.mockClear()
      const h = makeStuckDb({ rows: [liveRow('gone')] })
      await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: mode })
      expect(h.updateAttempts).toBe(0) // absence
      expect(counters().not_found_live).toBe(1) // presence: the 404 row was processed and classified
      const recorded = h.rpcCalls.filter(([n]) => n === 'recheck_record_deferrals')
      expect(recorded).toHaveLength(mode === 'apply' ? 1 : 0)
      vi.restoreAllMocks()
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    }
  })

  it("off keeps today's CAS-gated retag attempt, which changes no live row", async () => {
    stubFetchByRepo({ gone: '404' })
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const h = makeStuckDb({ rows: [liveRow('gone')] })
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'off' })
    expect(h.updateAttempts).toBe(1) // presence: the attempt is made, as before
    expect(h.applied).toEqual([]) // and the quarantined=true guard keeps it a no-op
  })
})

describe('recheck — a stalled keyset cursor', () => {
  it('terminates after exactly 2 page calls, logs an error, and marks the run partial', async () => {
    // 1,000 live rows that fail to parse (no fetch needed). The double ignores the cursor, so page 2
    // returns the same rows as page 1: the loader must stop, say so, and the run must not look healthy.
    const rows = Array.from({ length: 1000 }, (_, i) =>
      liveRow(`stall${String(i).padStart(4, '0')}`, { repo_url: 'not-a-github-url' })
    )
    const h = makeStuckDb({ rows })
    const realRpc = h.db.rpc.bind(h.db) as (n: string, p: Record<string, unknown>) => unknown
    ;(h.db as unknown as { rpc: unknown }).rpc = (name: string, params: Record<string, unknown>) =>
      name === 'recheck_pass1_page'
        ? realRpc(name, { ...params, p_after_seen: null, p_after_id: null })
        : realRpc(name, params)
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)

    await runRecheck({ ...BASE_OPTS, cap: 2000, supabase: h.db, stuckRowMode: 'shadow' })

    expect(h.rpcCalls.filter(([n]) => n === 'recheck_pass1_page')).toHaveLength(2)
    expect(err).toHaveBeenCalledWith(expect.stringContaining('cursor stalled'))
    expect(counters().candidate_count).toBe(1000) // presence: the first page WAS processed
    expect(writeIndexerAuditLog.mock.calls[0][1]).toBe('partial')
  })
})

describe('recheck — an unrecognised stuck-row mode', () => {
  it('warns that it is treating the value as off, and runs in off', async () => {
    stubFetchByRepo({ link: 'symlink' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const h = makeStuckDb({ rows: [liveRow('link')] })
    await runRecheck({
      ...BASE_OPTS,
      supabase: h.db,
      stuckRowMode: 'off',
      stuckRowModeInvalid: 'Apply',
    })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"Apply"'))
    expect(counters().stuck_mode).toBe('off')
    expect(h.rpcCalls.map(([n]) => n)).not.toContain('recheck_record_deferrals')
  })
})

describe('recheck — every outcome has a tally case (T8c)', () => {
  it.each(ALL_STALE_OUTCOMES.map((o) => [o]))(
    'outcome %s never reaches the unhandled arm',
    (outcome) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const handled = tallyRecheckOutcome(newTally(), { row: makeRow(), outcome })
      expect(handled).toBe(true)
      expect(warn).not.toHaveBeenCalled()
    }
  )

  it('control: an outcome with no case DOES reach the unhandled arm and warns', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const handled = tallyRecheckOutcome(newTally(), {
      row: makeRow(),
      outcome: 'not-a-real-outcome' as never,
    })
    expect(handled).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unhandled processRow outcome'))
  })
})

describe('recheck_row log lines (T10)', () => {
  async function runAndParse(rows: ReturnType<typeof liveRow>[], specs: Record<string, never>) {
    stubFetchByRepo(specs as never)
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const h = makeStuckDb({ rows })
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'shadow' })
    const byId = new Map(recheckRowLines(log).map((l) => [String(l.id), l]))
    return byId
  }

  it('a 404 line carries stored_path, ref and ref_source; a symlink line carries detail.target; a 451 line carries http_status', async () => {
    const byId = await runAndParse(
      [
        liveRow('gone', { repo_url: 'https://github.com/acme/gone/tree/dev/skills/a' }),
        liveRow('link'),
        liveRow('legal'),
      ],
      { gone: '404', link: 'symlink', legal: 'legal451' } as never
    )
    const gone = byId.get('id-gone')!
    expect(gone).toMatchObject({
      outcome: 'repo-gone',
      http_status: 404,
      pass: 1,
      stored_path: 'skills/a/SKILL.md',
      ref: 'dev',
      ref_source: 'tree-url',
      action: 'would-defer',
    })
    const link = byId.get('id-link')!
    expect(link).toMatchObject({ outcome: 'unreadable', reason: 'symlink', http_status: 200 })
    expect(link.detail).toEqual({ target: '../../outside/dir/SKILL.md' })
    const legal = byId.get('id-legal')!
    expect(legal).toMatchObject({ outcome: 'unavailable', http_status: 451 })
  })

  it('a touched (clean) row writes no recheck_row line', async () => {
    const byId = await runAndParse([liveRow('ok')], { ok: 'clean' } as never)
    expect(counters().live_touched).toBe(1) // presence: the row WAS processed (and touched)
    expect(byId.size).toBe(0)
  })
})

describe('storedLocation — which stored field supplied the ref and path', () => {
  it.each([
    ['https://github.com/acme/r/tree/dev/skills/a', null, 'tree-url', 'dev', 'skills/a/SKILL.md'],
    ['https://github.com/acme/r', 'skills/b', 'skill_path', null, 'skills/b/SKILL.md'],
    ['https://github.com/acme/r', null, 'bare', null, 'SKILL.md'],
  ])('%s + %s → %s', (url, skillPath, source, ref, path) => {
    expect(storedLocation(makeRow({ repo_url: url, skill_path: skillPath }))).toEqual({
      stored_path: path,
      ref,
      ref_source: source,
    })
  })
})
