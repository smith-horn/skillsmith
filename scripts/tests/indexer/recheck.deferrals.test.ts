/**
 * SMI-7325 T4-T7b: the deferral state recheck writes for live rows it cannot refresh.
 *
 *  T4   backoff and reset: a reference model of recheck_record_deferrals' strike transition, plus text
 *       pins on the migration (no database here; scripts/staging/smi-7325-recheck-deferrals-rehearsal.sql
 *       executes the real function on staging).
 *  T5   a throttled run records no transient deferral; deterministic ones are still recorded.
 *  T6   the deferral flush never writes skills.last_seen_at: only the live-touch does.
 *  T7   a refreshed row's deferral is cleared.
 *  T7b  the buffer is flushed on every exit path, including a throw mid-run.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { describeDecrypted, readDecrypted } from '../lib/git-crypt-lock.ts'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runRecheck } from '../../indexer/recheck.ts'
import { BASE_OPTS } from './recheck.test-helpers.ts'
import { liveRow, makeStuckDb, stubFetchByRepo } from './recheck.stuck-rows.test-helpers.ts'

const writeIndexerAuditLog = vi.fn<(...a: unknown[]) => Promise<undefined>>(async () => undefined)
vi.mock('../../indexer/indexer-audit-log.ts', () => ({
  writeIndexerAuditLog: (...args: unknown[]) => writeIndexerAuditLog(...args),
}))
vi.mock('../../indexer/_shared/github-auth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../indexer/_shared/github-auth.ts')>()
  return { ...actual, buildGitHubHeaders: vi.fn(async () => ({})) }
})

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const MIGRATION = resolve(
  REPO_ROOT,
  'supabase/migrations/20261204000000_smi7325_recheck_deferrals.sql'
)

/** Whole-file text through the git-crypt guard (never a raw read of a possibly-encrypted path). */
const readText = (path: string): string => readDecrypted(path) as string

beforeEach(() => {
  writeIndexerAuditLog.mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})
afterEach(() => vi.restoreAllMocks())

// ---------------------------------------------------------------------------
// T4: backoff and reset
// ---------------------------------------------------------------------------

interface Deferral {
  seen_at: string
  outcome: string
  strikes: number
}

/** The reference model of the strike transition in recheck_record_deferrals (plan section 3). */
function record(prev: Deferral | undefined, incoming: { seen_at: string; outcome: string }) {
  const strikes =
    !prev || prev.seen_at !== incoming.seen_at || prev.outcome !== incoming.outcome
      ? 1
      : prev.strikes + 1
  const days = Math.min(2 ** Math.min(strikes - 1, 10), 30)
  return { next: { ...incoming, strikes } as Deferral, days }
}

describe('T4: strikes, reset and backoff', () => {
  it('same seen_at and outcome back off 1, 2, 4, 8, 16, 30, 30 days', () => {
    let d: Deferral | undefined
    const days: number[] = []
    for (let i = 0; i < 7; i++) {
      const r = record(d, { seen_at: 't0', outcome: 'unreadable' })
      d = r.next
      days.push(r.days)
    }
    expect(days).toEqual([1, 2, 4, 8, 16, 30, 30])
  })

  it('a re-sighted row (changed seen_at) at strike 4 restarts at strike 1, one day', () => {
    let d: Deferral | undefined
    for (let i = 0; i < 4; i++) d = record(d, { seen_at: 't0', outcome: 'unreadable' }).next
    expect(d?.strikes).toBe(4)
    const r = record(d, { seen_at: 't1', outcome: 'unreadable' })
    expect(r.next.strikes).toBe(1)
    expect(r.days).toBe(1)
  })

  it('a changed outcome restarts at strike 1', () => {
    let d: Deferral | undefined
    for (let i = 0; i < 4; i++) d = record(d, { seen_at: 't0', outcome: 'unreadable' }).next
    expect(record(d, { seen_at: 't0', outcome: 'unavailable' }).next.strikes).toBe(1)
  })

  describeDecrypted(MIGRATION, 'the migration implements that transition', () => {
    const sql = readText(MIGRATION).replace(/\s+/g, ' ')

    it('both uses of the strike CASE reset on a changed seen_at OR a changed outcome', () => {
      const cases = sql.match(/CASE WHEN [^]*?THEN 1 ELSE d\.strikes \+ 1 END/g) ?? []
      // strikes = CASE ..., and the CASE inside deferred_until's exponent.
      expect(cases).toHaveLength(2)
      for (const c of cases) {
        expect(c).toContain('d.seen_at IS DISTINCT FROM EXCLUDED.seen_at')
        expect(c).toContain('d.outcome IS DISTINCT FROM EXCLUDED.outcome')
      }
    })

    it('backoff is least(2^(strikes-1), 30) days with an overflow-safe exponent', () => {
      expect(sql).toContain('least(power(2, least(')
      expect(sql).toContain('- 1, 10))::int, 30))')
    })

    it('returns (skill_id, strikes) for every row written, so the caller can see the strike count', () => {
      expect(sql).toContain('RETURNS TABLE (skill_id text, strikes integer)')
      expect(sql).toContain('RETURNING d.skill_id AS sid, d.strikes AS stk')
      expect(sql).toContain('SELECT ins.sid, ins.stk FROM ins')
    })

    it('a new row starts at strike 1 with a one-day deferral', () => {
      expect(sql).toContain('now() + make_interval(days => 1)')
    })
  })
})

// ---------------------------------------------------------------------------
// T5-T7b: the run's use of the buffer
// ---------------------------------------------------------------------------

function recordedRows(
  h: ReturnType<typeof makeStuckDb>
): Array<{ skill_id: string; outcome: string }> {
  return h.rpcCalls
    .filter(([n]) => n === 'recheck_record_deferrals')
    .flatMap(([, p]) => p.p_rows as Array<{ skill_id: string; outcome: string }>)
}

const cleanRows = (n: number) => Array.from({ length: n }, (_, i) => liveRow(`ok${i}`))
const cleanSpecs = (n: number) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`ok${i}`, 'clean' as const]))

describe('T5: a throttled run records no transient deferral', () => {
  it('1 transient in 5 rows (20% > 10%): only the deterministic row is recorded', async () => {
    stubFetchByRepo({ link: 'symlink', flaky: '503', ...cleanSpecs(3) })
    const h = makeStuckDb({ rows: [liveRow('link'), liveRow('flaky'), ...cleanRows(3)] })
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'apply' })

    expect(recordedRows(h).map((r) => `${r.skill_id}:${r.outcome}`)).toEqual(['id-link:unreadable'])
    const c = (writeIndexerAuditLog.mock.calls[0][2] as { recheck: Record<string, unknown> })
      .recheck
    expect(c.deferral_writes_skipped_throttled).toBe(1)
    expect(c.fetch_error_rate).toBeGreaterThan(0.1)
  })

  it('control: 1 transient in 20 rows (5%) IS recorded alongside the deterministic row', async () => {
    stubFetchByRepo({ link: 'symlink', flaky: '503', ...cleanSpecs(18) })
    const h = makeStuckDb({ rows: [liveRow('link'), liveRow('flaky'), ...cleanRows(18)] })
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'apply' })

    expect(
      recordedRows(h)
        .map((r) => `${r.skill_id}:${r.outcome}`)
        .sort()
    ).toEqual(['id-flaky:transient', 'id-link:unreadable'])
    const c = (writeIndexerAuditLog.mock.calls[0][2] as { recheck: Record<string, unknown> })
      .recheck
    expect(c.deferral_writes_skipped_throttled).toBe(0)
  })
})

describe('recheck_persistent_transient: a row at the 30-day cap is reported', () => {
  const persistentLines = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('"event":"recheck_persistent_transient"'))
      .map((l) => JSON.parse(l) as { id: string; strikes: number; outcome: string })

  it('warns for strikes >= 6 only, naming the row, its outcome and its strikes', async () => {
    stubFetchByRepo({ link5: 'symlink', link6: 'symlink', link9: 'legal451' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const h = makeStuckDb({
      rows: [liveRow('link5'), liveRow('link6'), liveRow('link9')],
      strikesFor: { 'id-link5': 5, 'id-link6': 6, 'id-link9': 9 },
    })
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'apply' })

    expect(recordedRows(h)).toHaveLength(3) // presence: all three were written
    expect(persistentLines(warn)).toEqual([
      {
        event: 'recheck_persistent_transient',
        id: 'id-link6',
        outcome: 'unreadable',
        reason: 'symlink',
        strikes: 6,
      },
      {
        event: 'recheck_persistent_transient',
        id: 'id-link9',
        outcome: 'unavailable',
        reason: null,
        strikes: 9,
      },
    ])
    const c = (writeIndexerAuditLog.mock.calls[0][2] as { recheck: Record<string, unknown> })
      .recheck
    expect(c.deferred_written).toBe(3)
  })

  it('shadow writes nothing, so it warns about nothing', async () => {
    stubFetchByRepo({ link6: 'symlink' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const h = makeStuckDb({ rows: [liveRow('link6')], strikesFor: { 'id-link6': 6 } })
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'shadow' })
    expect(h.applied).toEqual([]) // the run did process the row
    expect(persistentLines(warn)).toEqual([])
  })
})

describe('a dry-run recheck never writes deferrals, whatever the stuck-row mode', () => {
  it('apply: false with stuckRowMode apply: no deferral RPC, row still classified and logged as would-defer', async () => {
    stubFetchByRepo({ link: 'symlink' })
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const h = makeStuckDb({ rows: [liveRow('link')] })
    await runRecheck({ ...BASE_OPTS, apply: false, supabase: h.db, stuckRowMode: 'apply' })

    const names = h.rpcCalls.map(([n]) => n)
    expect(names).not.toContain('recheck_record_deferrals') // absence
    expect(names).not.toContain('recheck_clear_deferrals')
    // Presence (same run): the stuck row was processed, counted and logged.
    const c = (writeIndexerAuditLog.mock.calls[0][2] as { recheck: Record<string, unknown> })
      .recheck
    expect(c.unreadable).toBe(1)
    expect(c.deferred_written).toBe(0)
    const lines = log.mock.calls
      .map((x) => String(x[0]))
      .filter((l) => l.includes('"event":"recheck_row"'))
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(lines).toHaveLength(1)
    expect(lines[0].action).toBe('would-defer') // not 'defer': nothing is written
  })
})

describe('a failed deferral write makes the run partial', () => {
  it('flush errors: the audit row is partial, not success', async () => {
    stubFetchByRepo({ link1: 'symlink' })
    const h = makeStuckDb({ rows: [liveRow('link1')], recordError: true })
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'apply' })
    const c = (writeIndexerAuditLog.mock.calls[0][2] as { recheck: Record<string, unknown> })
      .recheck
    expect(c.deferral_flush_errors).toBe(1) // presence: the failure happened
    expect(writeIndexerAuditLog.mock.calls[0][1]).toBe('partial')
  })

  it('control: a clean apply run is success', async () => {
    stubFetchByRepo({ link1: 'symlink' })
    const h = makeStuckDb({ rows: [liveRow('link1')] })
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'apply' })
    expect(writeIndexerAuditLog.mock.calls[0][1]).toBe('success')
  })
})

describe('T6: only the live-touch writes skills.last_seen_at', () => {
  it('a clean row is touched; the deferred row and the deferral flush write nothing to skills', async () => {
    stubFetchByRepo({ ok0: 'clean', link: 'symlink' })
    const h = makeStuckDb({ rows: [liveRow('ok0'), liveRow('link')] })
    const before = h.state.get('id-link')?.last_seen_at
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'apply' })

    // Presence: the live-touch ran and wrote last_seen_at for the clean row.
    expect(h.applied.map((w) => w.id)).toEqual(['id-ok0'])
    expect(h.applied[0].payload).toHaveProperty('last_seen_at')
    // Absence: nothing else wrote skills, and the deferred row's last_seen_at is unchanged.
    expect(h.updateAttempts).toBe(1)
    expect(h.state.get('id-link')?.last_seen_at).toBe(before)
    // Presence (same run): the deferral for the symlink row WAS recorded.
    expect(recordedRows(h).map((r) => r.skill_id)).toEqual(['id-link'])
  })
})

describe('T7: a refreshed row has its deferral cleared', () => {
  it('apply: recheck_clear_deferrals receives the touched id and only it', async () => {
    stubFetchByRepo({ ok0: 'clean', link: 'symlink' })
    const h = makeStuckDb({ rows: [liveRow('ok0'), liveRow('link')] })
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'apply' })
    const clears = h.rpcCalls.filter(([n]) => n === 'recheck_clear_deferrals')
    expect(clears).toHaveLength(1)
    expect(clears[0][1]).toEqual({ p_ids: ['id-ok0'] })
  })

  it('shadow: nothing is cleared (and nothing recorded)', async () => {
    stubFetchByRepo({ ok0: 'clean', link: 'symlink' })
    const h = makeStuckDb({ rows: [liveRow('ok0'), liveRow('link')] })
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'shadow' })
    expect(h.applied.map((w) => w.id)).toEqual(['id-ok0']) // presence: the run processed rows
    const names = h.rpcCalls.map(([n]) => n)
    expect(names).not.toContain('recheck_clear_deferrals')
    expect(names).not.toContain('recheck_record_deferrals')
  })
})

describe('T7b: the buffer is flushed on every exit path', () => {
  it('a throw mid-run still records the deferrals learned before it', async () => {
    stubFetchByRepo({ link1: 'symlink', link2: 'symlink', zboom: 'clean' })
    // batch 1: link1 and link2 are processed and buffered before the third row's write throws.
    const h = makeStuckDb({
      rows: [liveRow('link1'), liveRow('link2'), liveRow('zboom')],
      throwOnUpdateFor: 'id-zboom',
    })

    await expect(
      runRecheck({ ...BASE_OPTS, batch: 1, supabase: h.db, stuckRowMode: 'apply' })
    ).rejects.toThrow('forced update failure')

    expect(recordedRows(h).map((r) => r.skill_id)).toEqual(['id-link1', 'id-link2'])
  })

  it('a normal run records them too', async () => {
    stubFetchByRepo({ link1: 'symlink' })
    const h = makeStuckDb({ rows: [liveRow('link1')] })
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'apply' })
    expect(recordedRows(h).map((r) => r.skill_id)).toEqual(['id-link1'])
  })

  it('a failed flush is counted, never thrown', async () => {
    stubFetchByRepo({ link1: 'symlink' })
    const h = makeStuckDb({ rows: [liveRow('link1')], recordError: true })
    await runRecheck({ ...BASE_OPTS, supabase: h.db, stuckRowMode: 'apply' })
    const c = (writeIndexerAuditLog.mock.calls[0][2] as { recheck: Record<string, unknown> })
      .recheck
    expect(c.deferral_flush_errors).toBe(1)
    expect(c.deferred_written).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// The keyset cursor and the staging plan gate (text pins: no database here)
// ---------------------------------------------------------------------------

const norm = (t: string) => t.replace(/\s+/g, ' ').trim()
const rehearsal = norm(
  readText(resolve(REPO_ROOT, 'scripts/staging/smi-7325-recheck-deferrals-rehearsal.sql'))
)

// The rehearsal and its wrapper are plaintext: these pins run on a locked lane too.
describe('the rehearsal plan gate (plaintext pins)', () => {
  it('the rehearsal PREPAREs the page and count bodies and plans them with a generic plan', () => {
    expect(rehearsal).toContain('PREPARE rh_page (timestamptz, timestamptz, text, integer) AS')
    expect(rehearsal).toContain('PREPARE rh_count (timestamptz) AS')
    expect(rehearsal).toContain('SET LOCAL plan_cache_mode = force_generic_plan')
    expect(rehearsal).toContain('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE rh_page(')
    expect(rehearsal).toContain('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE rh_count(')
  })

  it('S5 lifts the block timeout above 8 s and times each function against 8 s on its own', () => {
    // The whole DO block is one statement: under the file-wide 8 s timeout it would be cancelled
    // before any per-call timing check could name the slow call (governance Low-G1).
    // Raw text, not norm(): the checks below are line-anchored, and norm() joins lines.
    const raw = readText(
      resolve(REPO_ROOT, 'scripts/staging/smi-7325-recheck-deferrals-rehearsal.sql')
    )
    const s5 = raw.indexOf('\nDO $s5$')
    expect(s5).toBeGreaterThan(-1)
    // The lift must be a real statement at line start (a commented-out copy must not count),
    // and the LAST timeout statement before the block.
    const lifts = [...raw.slice(0, s5).matchAll(/^SET LOCAL statement_timeout = '60s';$/gm)]
    expect(lifts.length).toBeGreaterThan(0)
    const lift = lifts[lifts.length - 1]
    const between = raw.slice((lift.index ?? 0) + lift[0].length, s5)
    expect(between).not.toContain('statement_timeout')
    expect(between).not.toMatch(/\bRESET\b/i)
    // Each function is timed on its own: a fresh t0 sits between the two RAISEs.
    const body = raw.slice(s5)
    const r1 = body.indexOf("RAISE EXCEPTION 'S5 FAIL: recheck_pass1_page took %'")
    const r2 = body.indexOf("RAISE EXCEPTION 'S5 FAIL: recheck_excluded_count took %'")
    expect(r1).toBeGreaterThan(-1)
    expect(r2).toBeGreaterThan(r1)
    expect(body.slice(r1, r2)).toMatch(/^\s*t0 := clock_timestamp\(\);$/m)
    expect(body.slice(r1, r2)).toContain("IF t1 - t0 > interval '8 seconds'") // r2's own guard
    expect(body.slice(0, r1)).toContain("IF t1 - t0 > interval '8 seconds'") // r1's own guard
  })

  it('the gate asserts plan PROPERTIES through jsonb_path, never index names', () => {
    expect(rehearsal).not.toContain('position(')
    expect(rehearsal).not.toContain('S5 FAIL: the first-page plan does not use')
    // The plan is read as jsonb.
    expect(rehearsal).toContain('v_plan jsonb')
    // Bounded reads: rows read from skills, INCLUDING rows removed by a Filter (the cursor-as-Filter case).
    expect(rehearsal).toContain(
      `jsonb_path_query(v_plan, 'strict $.** ? (exists(@."Node Type") && @."Relation Name" == "skills")')`
    )
    expect(rehearsal).toContain(`(n->>'Rows Removed by Filter')::numeric`)
    expect(rehearsal).toContain(`(n->>'Actual Loops')::numeric`)
    expect(rehearsal).toContain('IF v_reads > v_bound THEN')
    expect(rehearsal).toContain('IF v_reads = 0 THEN') // a probe that read nothing proves nothing
    // The deep page is bounded by one page plus slack plus the old non-github rows, NOT by page + seeded
    // rows (that bound would not distinguish a cursor that skips the seeded rows from one that reads them).
    expect(rehearsal).toContain('(v_limit + v_nonurl + v_slack)::numeric')
    expect(rehearsal).not.toContain('(v_limit + v_slack)::numeric')
  })

  it('the gate RAISES on a Sort and a Seq Scan of skills in the count, and has NO Anti-join requirement', () => {
    expect(rehearsal).toContain(
      `IF jsonb_path_exists(v_plan, 'strict $.** ? (@."Node Type" like_regex "Sort$")') THEN`
    )
    expect(rehearsal).toContain('S5 FAIL: the % plan contains a Sort')
    // How the planner runs the deferral exclusion is not the property that protects the 8 s limit.
    expect(rehearsal).not.toContain('"Anti"')
    expect(rehearsal).not.toContain('has no Anti join')
    expect(rehearsal).toContain(
      `IF jsonb_path_exists(v_plan, 'strict $.** ? (@."Node Type" == "Seq Scan" && @."Relation Name" == "skills")') THEN`
    )
    expect(rehearsal).toContain('S5 FAIL: the excluded-count plan sequentially scans skills')
    expect(rehearsal).toContain('S5 FAIL: the count plan never touches skills')
  })

  it('the first-page allowance is the rows the anti-join hides (recheck_excluded_count), not every deferral', () => {
    expect(rehearsal).toContain('v_seeded := public.recheck_excluded_count(v_cutts);')
    // S5 cannot pass without exercising the anti-join, and the allowance call is timed on its own.
    expect(rehearsal).toContain(
      "IF v_seeded = 0 THEN RAISE EXCEPTION 'S5 FAIL: the seeded deferrals hide no pass-1 rows"
    )
    expect(rehearsal).toContain(
      "RAISE EXCEPTION 'S5 FAIL: recheck_excluded_count (the first-page allowance) took %'"
    )
    // One cutoff value feeds both the dynamic EXPLAIN text and the direct function calls.
    expect(rehearsal).toContain('v_cut text := quote_literal(v_cutts::text)')
    expect(rehearsal).not.toContain("quote_literal((now() + interval '1 day')::text)")
    expect(rehearsal).not.toContain("recheck_pass1_page(now() + interval '1 day'")
    expect(rehearsal).toContain('(v_limit + v_seeded + v_nonurl + v_slack)::numeric')
    // The old non-github rows are counted (capped) and allowed for on both pages.
    expect(rehearsal).toContain(
      "AND s.repo_url NOT ILIKE 'https://github.com/%' LIMIT 5001) capped;"
    )
    expect(rehearsal).not.toContain('SELECT count(*) INTO v_seeded')
  })

  it('both probes run for BOTH pages (the loop covers first-page and deep-page)', () => {
    expect(rehearsal).toContain("('first-page',")
    expect(rehearsal).toContain("('deep-page',")
  })

  it('the PREPAREd statements are deallocated before the ROLLBACK', () => {
    const a = rehearsal.indexOf('DEALLOCATE rh_page;')
    const b = rehearsal.indexOf('DEALLOCATE rh_count;')
    const rb = rehearsal.lastIndexOf('ROLLBACK;')
    expect(a).toBeGreaterThan(0)
    expect(b).toBeGreaterThan(a)
    expect(rb).toBeGreaterThan(b)
  })

  it('the wrapper runs through the SESSION pooler (PREPARE needs one session)', () => {
    const wrapper = readText(
      resolve(REPO_ROOT, 'scripts/staging/smi-7325-recheck-deferrals-rehearsal.sh')
    )
    expect(wrapper).toContain('/scripts/pooler-psql-session.sh')
    expect(wrapper).not.toContain('/scripts/pooler-psql.sh')
  })
})

// These pins read the encrypted migration, so the suite is guarded (SMI-7298).
describeDecrypted(MIGRATION, 'recheck_pass1_page cursor and the migration text pins', () => {
  const migration = norm(readText(MIGRATION))

  it('on a populated table the migration never creates the skills index: a missing index RAISES; only an EMPTY table builds it in-band', () => {
    // Comments stripped, so a header that says "CREATE INDEX" cannot satisfy or trip the check.
    const code = readText(MIGRATION)
      .split('\n')
      .map((l) => l.replace(/--.*$/, ''))
      .join('\n')
      .replace(/\s+/g, ' ')
    // Presence: the verify block is there and raises when the index is absent...
    expect(code).toContain(
      "ELSE RAISE EXCEPTION 'SMI-7325: idx_skills_live_last_seen_id does not exist"
    )
    expect(code).toContain('Build it OUT OF BAND first')
    expect(code).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_skills_live_last_seen_id')
    // ...and the definition and validity raises are kept.
    expect(code).toContain('exists with an unexpected definition')
    expect(code).toContain('is not usable (indisvalid=%, indisready=%)')
    // Absence: no STATEMENT creates an index on skills. String literals are blanked first (the
    // expected-definition literal and the error message legitimately contain the words), and the
    // index on the NEW deferrals table is the only CREATE INDEX that may remain.
    const statements = code.replace(/'(?:[^']|'')*'/g, "''")
    // Fail loud on RLS: a role subject to RLS would see an empty skills and take the empty-table branch on a
    // populated database; with row_security off it gets an error instead. Set before the verify block.
    const rls = code.indexOf('SET LOCAL row_security = off;')
    expect(rls).toBeGreaterThan(0)
    expect(code.indexOf('IF v_def IS NULL THEN')).toBeGreaterThan(rls)
    expect(code.indexOf('SELECT 1 FROM public.skills')).toBeGreaterThan(rls)
    // The ONE allowed index build on skills: inside the empty-table branch, nowhere else, and only AFTER
    // SHARE is held (PR #3333 gate: without the lock, a writer's uncommitted insert is invisible to the
    // emptiness check and the build then runs over the rows it commits). NOWAIT, with a named error.
    // Assert the whole sequence as one string, then remove exactly those two statements and hold
    // everything else to the old rule.
    const lockStmt = 'LOCK TABLE public.skills IN SHARE MODE NOWAIT;'
    const buildStmt =
      'CREATE INDEX idx_skills_live_last_seen_id ON public.skills USING btree (last_seen_at, id) WHERE (NOT quarantined);'
    // First, the branch refuses unless it runs at READ COMMITTED: only then does the emptiness check take
    // a snapshot after the lock (literals are blanked in `statements`, so the setting is pinned on `code`).
    const isoGuard =
      "IF current_setting('') <> '' THEN RAISE EXCEPTION '', current_setting(''); END IF;"
    const guarded = `IF v_def IS NULL THEN ${isoGuard} BEGIN ${lockStmt} EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION ''; END; IF NOT EXISTS (SELECT 1 FROM public.skills) THEN ${buildStmt} ELSE RAISE EXCEPTION`
    expect(statements.split(guarded)).toHaveLength(2) // present exactly once, in this order
    expect(code).toContain(
      "IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION"
    )
    expect(code).toContain('public.skills is locked by another session (usually an open writer')
    const rest = statements.replace(buildStmt, '').replace(lockStmt, '')
    // Everything else: exactly one index-creating statement of any spelling (case, UNIQUE, schema-qualified
    // or not) and it is the one on the NEW deferrals table; and no dynamic SQL that could build another.
    expect(rest.match(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/gi) ?? []).toHaveLength(1)
    expect(rest).toContain(
      'CREATE INDEX IF NOT EXISTS recheck_deferrals_active ON public.recheck_deferrals'
    )
    expect(rest).not.toMatch(/\bEXECUTE\b(?!\s+ON\s+FUNCTION)/i)
    // The property, not just index statements: NO other DDL names skills. ALTER TABLE ... ADD
    // CONSTRAINT ... UNIQUE would build an index under a heavier lock.
    expect(rest).not.toMatch(
      /\b(?:ALTER\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|DROP|LOCK(?:\s+TABLE)?|CLUSTER|REINDEX|TRUNCATE|VACUUM)\b[^;]*?\bskills\b/i
    )
    // Presence pair: the scan does see DDL (the deferrals table's own CREATE TABLE and index).
    expect(statements).toMatch(/\bCREATE\s+TABLE\b[^;]*\brecheck_deferrals\b/i)
  })

  it('the migration header states its locks on skills as measured, and the in-band path never creates the index', () => {
    const header = readText(MIGRATION)
      .split('\n')
      .filter((l) => l.startsWith('--'))
      .join(' ')
    expect(header).toContain('this migration NEVER creates it')
    // The two cases are stated plainly: populated (never creates, raises) and empty (builds in-band).
    expect(header).toContain('POPULATED public.skills')
    expect(header).toContain('EMPTY public.skills')
    expect(header).toContain('NOT EXISTS (SELECT 1 FROM public.skills)')
    expect(header).toContain('the ONLY statement in this file that builds an index on skills')
    // The missing-index lock is stated, with its measurement, and the old unconditional claim is gone.
    expect(header).toContain('LOCK TABLE public.skills IN SHARE MODE NOWAIT, then')
    expect(header).toContain('rolled-back transactions on a stand-in table')
    expect(header).not.toContain(
      "transaction's only lock on skills, since no other statement names skills"
    )
    // Lock profile where the index exists: the only lock on skills is ACCESS SHARE from the LANGUAGE sql
    // bodies (measured on staging). The missing-index branch adds SHARE, pinned above.
    expect(header).toContain('ACCESS SHARE')
    expect(header).toContain('Measured on staging 2026-12-04')
    expect(header).not.toContain('Nothing in this transaction locks public.skills')
    expect(header).not.toContain('creates it only where the out-of-band step was skipped')
    // The observation the claim rests on is stated, and no sentence claims the transaction stays off skills.
    expect(header).toContain('ACCESS SHARE after CREATE FUNCTION')
    expect(header).toContain('runs no DDL on public.skills')
    expect(header).not.toMatch(/off public\.skills|takes no lock on (?:public\.)?skills/i)
  })

  it('the cursor is one AND-ed row comparison with COALESCEd bounds, not an OR (a NULL id must not drop rows)', () => {
    expect(migration).toContain(
      "AND (s.last_seen_at, s.id) > (COALESCE(p_after_seen, '-infinity'::timestamptz), COALESCE(p_after_id, ''))"
    )
    expect(migration).not.toContain('p_after_seen IS NULL OR')
  })

  it('the PREPAREd count body is the migration recheck_excluded_count body', () => {
    const fn =
      /recheck_excluded_count\(p_cutoff timestamptz\) RETURNS integer LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS \$\$ (SELECT count\(\*\)::integer.*?) \$\$;/.exec(
        migration
      )
    expect(fn).not.toBeNull()
    const asPrepared = (fn?.[1] ?? '').replace(/p_cutoff/g, '$1')
    const prepared = /PREPARE rh_count \([^)]*\) AS (SELECT count\(\*\)::integer.*?);/.exec(
      rehearsal
    )
    expect(prepared?.[1]).toBe(asPrepared)
  })

  it('the PREPAREd page body is the migration function body (the gate plans what the function runs)', () => {
    const fnBody =
      /recheck_pass1_page\([^)]*\)\s*RETURNS TABLE \([^)]*\) LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS \$\$ (SELECT s\.id.*?) \$\$;/.exec(
        migration
      )
    expect(fnBody).not.toBeNull()
    const asPrepared = (fnBody?.[1] ?? '')
      .replace(/p_cutoff/g, '$1')
      .replace(/p_after_seen/g, '$2')
      .replace(/p_after_id/g, '$3')
      .replace(/p_limit/g, '$4')
    const prepared = /PREPARE rh_page \([^)]*\) AS (SELECT s\.id.*?);/.exec(rehearsal)
    expect(prepared?.[1]).toBe(asPrepared)
  })
})
