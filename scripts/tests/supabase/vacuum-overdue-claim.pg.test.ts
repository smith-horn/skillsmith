/**
 * SMI-7348 -- live-Postgres suite for the vacuum-overdue monitor: the claim and settle protocol and the
 * statistics RPC (plan sections Tests and P-5). Harness, env vars and the real-vs-stubbed inventory:
 * ./vacuum-overdue-claim.test-helpers.ts.
 *
 * CI SKIPS THIS FILE UNLESS A WORKFLOW SETS SMI7348_TEST_PG*, exactly as its sibling
 * registry-audit-volume-claim.pg.test.ts does, so it is the implementing session's job to run it against
 * a throwaway Postgres and record the output on SMI-7348. The PG-free assertions about the migrations'
 * text live in ./vacuum-overdue-monitor.structural.test.ts.
 *
 * Every arm that depends on time runs its seed and its calls in ONE transaction (helpers: `inTxn`),
 * so `now()` is the same instant for both and the 24h and 2h boundaries are exact.
 */

import { describe, it, beforeAll, beforeEach, afterAll, expect } from 'vitest'
import {
  CATS,
  PsqlSession,
  SKILLS,
  STATE_FNS,
  WRONG_TOKEN,
  buildSql,
  claim,
  claimInto,
  fixtureSql,
  inTxn,
  inTxnExpectingError,
  noLiveTestPg,
  q,
  requireTestConn,
  rowState,
  scalarQuery,
  seedClaimed,
  seedRow,
  settle,
  settleWith,
  sqlstate,
} from './vacuum-overdue-claim.test-helpers.ts'
import { registerConcurrencyTests } from './vacuum-overdue-claim.pg-concurrency.ts'
import { registerRoleTests } from './vacuum-overdue-claim.pg-roles.ts'

const TXN_SEED = (ago: string | null, outcome: string | null) => seedRow(SKILLS, ago, outcome)

describe.skipIf(noLiveTestPg)(
  'SMI-7348 -- vacuum-overdue claim protocol',
  { timeout: 120_000 },
  () => {
    let ctl: PsqlSession
    let s1: PsqlSession
    let s2: PsqlSession

    beforeAll(async () => {
      const conn = requireTestConn()
      ctl = new PsqlSession(conn, 'ctl')
      s1 = new PsqlSession(conn, 's1')
      s2 = new PsqlSession(conn, 's2')
      for (const s of [ctl, s1, s2]) await s.send('\\set VERBOSITY verbose')
      const res = await ctl.send(buildSql())
      expect(res.stderr, `schema + migrations build failed:\n${res.stderr}`).not.toMatch(/ERROR/)
      // Presence: the build really applied both migrations (their smoke NOTICEs) and left three functions.
      expect(res.stderr).toMatch(/SMI-7348 smoke: passed/)
      expect(res.stderr).toMatch(/SMI-7348 smoke \(dispatcher\): passed/)
      const n = await scalarQuery(
        ctl,
        `SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('${STATE_FNS.join("','")}');`
      )
      expect(n, 'the three state functions exist after the build').toBe('3')
    }, 90_000)

    afterAll(async () => {
      for (const s of [ctl, s1, s2]) await s?.close()
    })

    beforeEach(async () => {
      for (const s of [s1, s2]) await s.send('ROLLBACK;')
      const fx = await ctl.send(fixtureSql())
      expect(fx.stderr, `fixture reload failed:\n${fx.stderr}`).not.toMatch(/ERROR/)
    })

    registerConcurrencyTests({ ctl: () => ctl, s1: () => s1, s2: () => s2 })

    // --------------------------------------------------------------------------
    // The 24h boundary on last_alerted_at (strict: exactly 24h is still suppressed)
    // --------------------------------------------------------------------------
    describe('24h window', () => {
      it('never alerted: a fresh name is claimed, and the row records the claim', async () => {
        const r = await inTxn(ctl, [claim([SKILLS]), rowState(SKILLS)])
        expect(r.stderr).not.toMatch(/ERROR/)
        expect(r.lines).toEqual([
          `claim=${SKILLS}`,
          `row[${SKILLS}]=token=true,alerted=false,outcome=null`,
        ])
      })

      it.each([
        ['24 hours 1 microsecond', true],
        ['24 hours', false],
        ['23 hours 59 minutes 59 seconds', false],
        ['1 hour', false],
      ])('a row alerted %s ago is claimable: %s', async (ago, claimable) => {
        const r = await inTxn(ctl, [TXN_SEED(ago, 'sent'), claim([SKILLS])])
        expect(r.stderr).not.toMatch(/ERROR/)
        expect(r.lines).toEqual([claimable ? `claim=${SKILLS}` : 'claim='])
      })

      it('unconfirmed and shadow settles hold the name for 24h, like sent', async () => {
        for (const outcome of ['sent', 'unconfirmed', 'shadow']) {
          const r = await inTxn(ctl, [
            claimInto('t1', [SKILLS]),
            settle('t1', SKILLS, outcome),
            claim([SKILLS]),
            rowState(SKILLS),
          ])
          expect(r.lines, outcome).toEqual([
            `claim=${SKILLS}`,
            'settle=true',
            'claim=',
            `row[${SKILLS}]=token=false,alerted=true,outcome=${outcome}`,
          ])
        }
      })
    })

    // --------------------------------------------------------------------------
    // settle
    // --------------------------------------------------------------------------
    describe('settle', () => {
      it('failed releases the claim, leaves a fresh row never-alerted, and the next call claims again', async () => {
        const r = await inTxn(ctl, [
          claimInto('t1', [SKILLS]),
          settle('t1', SKILLS, 'failed'),
          rowState(SKILLS),
          claimInto('t2', [SKILLS]),
        ])
        expect(r.stderr).not.toMatch(/ERROR/)
        expect(r.lines).toEqual([
          `claim=${SKILLS}`,
          'settle=true',
          `row[${SKILLS}]=token=false,alerted=false,outcome=null`,
          `claim=${SKILLS}`,
        ])
      })

      it('failed does not advance last_alerted_at or last_outcome on an aged row', async () => {
        const r = await inTxn(ctl, [
          TXN_SEED('25 hours', 'sent'),
          claimInto('t1', [SKILLS]),
          settle('t1', SKILLS, 'failed'),
          `SELECT 'kept=' || (last_alerted_at = now() - interval '25 hours' AND last_outcome = 'sent') ` +
            `FROM vacuum_overdue_alert_state WHERE relname = ${q(SKILLS)};`,
          claim([SKILLS]),
        ])
        expect(r.lines).toEqual([`claim=${SKILLS}`, 'settle=true', 'kept=true', `claim=${SKILLS}`])
      })

      it('a sent settle is not retryable: the next call claims nothing', async () => {
        const r = await inTxn(ctl, [
          claimInto('t1', [SKILLS]),
          settle('t1', SKILLS, 'sent'),
          claim([SKILLS]),
        ])
        expect(r.lines).toEqual([`claim=${SKILLS}`, 'settle=true', 'claim='])
      })

      it('a wrong token or another name matches nothing and leaves the claim in place', async () => {
        const r = await inTxn(ctl, [
          claimInto('t1', [SKILLS, CATS]),
          settleWith(SKILLS, WRONG_TOKEN, 'sent'),
          `SELECT 'swapped=' || public.settle_vacuum_overdue_alert(${q(CATS)}, (SELECT t.out_claim_token FROM t1 t WHERE t.out_relname = ${q(SKILLS)}), 'sent');`,
          rowState(SKILLS),
          rowState(CATS),
          settle('t1', SKILLS, 'sent'),
        ])
        expect(r.stderr).not.toMatch(/ERROR/)
        expect(r.lines).toEqual([
          `claim=${CATS},${SKILLS}`,
          'settle=false',
          'swapped=false',
          `row[${SKILLS}]=token=true,alerted=false,outcome=null`,
          `row[${CATS}]=token=true,alerted=false,outcome=null`,
          'settle=true',
        ])
      })

      it.each([
        [
          'an unknown outcome',
          `SELECT public.settle_vacuum_overdue_alert('skills', ${q(WRONG_TOKEN)}::uuid, 'bogus');`,
        ],
        [
          'a NULL outcome',
          `SELECT public.settle_vacuum_overdue_alert('skills', ${q(WRONG_TOKEN)}::uuid, NULL);`,
        ],
        ['a NULL token', `SELECT public.settle_vacuum_overdue_alert('skills', NULL, 'sent');`],
        [
          'a NULL name',
          `SELECT public.settle_vacuum_overdue_alert(NULL, ${q(WRONG_TOKEN)}::uuid, 'sent');`,
        ],
      ])('%s raises 22023', async (_label, call) => {
        const r = await inTxnExpectingError(ctl, [call])
        expect(r.state, r.stderr).toBe('22023')
      })
    })

    // --------------------------------------------------------------------------
    // stale claims (2h) and p_live
    // --------------------------------------------------------------------------
    describe('stale claims', () => {
      it.each([
        ['2 hours 1 microsecond', true],
        ['2 hours', false],
        ['1 hour', false],
      ])('an unsettled claim %s old is reclaimable: %s', async (ago, reclaimable) => {
        const r = await inTxn(ctl, [claim([SKILLS]), seedClaimed(SKILLS, ago), claim([SKILLS])])
        expect(r.stderr).not.toMatch(/ERROR/)
        expect(r.lines, 'presence: the first claim wins').toEqual([
          `claim=${SKILLS}`,
          reclaimable ? `claim=${SKILLS}` : 'claim=',
        ])
      })

      it('an old token cannot settle over a newer reclaim; the new token can', async () => {
        const r = await inTxn(ctl, [
          claimInto('t1', [SKILLS]),
          seedClaimed(SKILLS, '2 hours 1 microsecond'),
          claimInto('t2', [SKILLS]),
          settle('t1', SKILLS, 'failed'),
          rowState(SKILLS),
          settle('t2', SKILLS, 'sent'),
        ])
        expect(r.stderr).not.toMatch(/ERROR/)
        expect(r.lines).toEqual([
          `claim=${SKILLS}`,
          `claim=${SKILLS}`,
          'settle=false',
          `row[${SKILLS}]=token=true,alerted=false,outcome=null`,
          'settle=true',
        ])
      })
    })

    describe('p_live over a shadow-settled row', () => {
      it('is claimable only with p_live; sent and unconfirmed rows stay suppressed (controls)', async () => {
        const r = await inTxn(ctl, [
          TXN_SEED('1 hour', 'shadow'),
          claim([SKILLS], false),
          claim([SKILLS], true),
          `UPDATE vacuum_overdue_alert_state SET claim_token = NULL, claimed_at = NULL, last_outcome = 'sent';`,
          claim([SKILLS], true),
          `UPDATE vacuum_overdue_alert_state SET claim_token = NULL, claimed_at = NULL, last_outcome = 'unconfirmed';`,
          claim([SKILLS], true),
        ])
        expect(r.stderr).not.toMatch(/ERROR/)
        expect(r.lines).toEqual(['claim=', `claim=${SKILLS}`, 'claim=', 'claim='])
      })
    })

    // --------------------------------------------------------------------------
    // input contract
    // --------------------------------------------------------------------------
    describe('claim input contract', () => {
      it('a name outside the watched list raises 22023 and writes no row; a watched name beside it is not claimed either', async () => {
        const res = await ctl.send(
          `SELECT * FROM public.claim_vacuum_overdue_alerts(ARRAY['skills', 'not_watched']::text[], false);`
        )
        expect(sqlstate(res), res.stderr).toBe('22023')
        expect(await scalarQuery(ctl, 'SELECT count(*) FROM vacuum_overdue_alert_state;')).toBe('0')
        const ok = await inTxn(ctl, [claim([SKILLS])])
        expect(ok.lines, 'control: the watched name alone is claimed').toEqual([`claim=${SKILLS}`])
      })

      it.each([
        ['a NULL array', `SELECT * FROM public.claim_vacuum_overdue_alerts(NULL::text[], false);`],
        [
          'a NULL p_live',
          `SELECT * FROM public.claim_vacuum_overdue_alerts(ARRAY['skills']::text[], NULL);`,
        ],
      ])('%s raises 22023', async (_label, call) => {
        const res = await ctl.send(call)
        expect(sqlstate(res), res.stderr).toBe('22023')
      })

      it('an empty array claims nothing; duplicates and NULL elements are collapsed or ignored', async () => {
        const r = await inTxn(ctl, [
          `SELECT 'empty=' || count(*) FROM public.claim_vacuum_overdue_alerts(ARRAY[]::text[], false);`,
          `SELECT 'dups=' || coalesce(string_agg(c.out_relname, ','), '') FROM public.claim_vacuum_overdue_alerts(ARRAY['skills', 'skills', NULL]::text[], false) AS c;`,
          `SELECT 'rows=' || count(*) FROM vacuum_overdue_alert_state;`,
        ])
        expect(r.stderr).not.toMatch(/ERROR/)
        expect(r.lines).toEqual(['empty=0', `dups=${SKILLS}`, 'rows=1'])
      })
    })

    // --------------------------------------------------------------------------
    // vacuum_overdue_stats(): known-positive and known-negative, executed live
    // --------------------------------------------------------------------------
    describe('vacuum_overdue_stats()', () => {
      const lineFor = (name: string) =>
        `SELECT s.out_relname || '=' || s.out_state FROM public.vacuum_overdue_stats() s WHERE s.out_relname = ${q(name)};`
      const stateOf = (lines: string[], name: string) => lines.find((l) => l.startsWith(`${name}=`))

      it('returns exactly one row per watched table; absent tables are missing (known-positive for that state)', async () => {
        const r = await inTxn(ctl, [
          `SELECT 'rows=' || count(*) || ',names=' || count(DISTINCT out_relname) FROM public.vacuum_overdue_stats();`,
          ...[SKILLS, CATS].map(lineFor),
        ])
        expect(r.stderr).not.toMatch(/ERROR/)
        expect(r.lines).toEqual(['rows=5,names=5', `${SKILLS}=missing`, `${CATS}=missing`])
      })

      it('autovacuum_enabled=false is disabled, a never-analyzed table is unanalyzed, an analyzed one is ok', async () => {
        const r = await inTxn(ctl, [
          `CREATE TABLE public.${CATS} (id int) WITH (autovacuum_enabled = false);`,
          `CREATE TABLE public.skill_transformations (id int);`,
          `CREATE TABLE public.skills_category_rank (id int);`,
          `INSERT INTO public.skills_category_rank SELECT g FROM generate_series(1, 100) g;`,
          `ANALYZE public.skills_category_rank;`,
          ...[CATS, 'skill_transformations', 'skills_category_rank', SKILLS].map(lineFor),
        ])
        expect(r.stderr).not.toMatch(/ERROR/)
        expect(r.lines).toEqual([
          `${CATS}=disabled`,
          'skill_transformations=unanalyzed',
          'skills_category_rank=ok',
          `${SKILLS}=missing`,
        ])
        // Negative control: the two non-disabled fixture tables are not reported disabled.
        expect(stateOf(r.lines, 'skill_transformations')).not.toMatch(/disabled/)
        expect(stateOf(r.lines, 'skills_category_rank')).not.toMatch(/disabled/)
      })

      it('reloptions propagate: threshold, scale and the rounded effective threshold; ratio is dead over effective', async () => {
        const r = await inTxn(ctl, [
          `CREATE TABLE public.${SKILLS} (id int) WITH (autovacuum_vacuum_threshold = 7, autovacuum_vacuum_scale_factor = 0.05);`,
          `INSERT INTO public.${SKILLS} SELECT g FROM generate_series(1, 100) g;`,
          `ANALYZE public.${SKILLS};`,
          `SELECT s.out_relname || '|' || s.out_state || '|' || s.out_vac_threshold || '|' || s.out_vac_scale || '|' || ` +
            `coalesce(s.out_effective_threshold::text, 'null') || '|' || coalesce(s.out_ratio::text, 'null') || '|' || ` +
            `s.out_autovacuum_enabled || '|' || s.out_reloption_parse_error ` +
            `FROM public.vacuum_overdue_stats() s WHERE s.out_relname = ${q(SKILLS)};`,
        ])
        expect(r.stderr).not.toMatch(/ERROR/)
        expect(r.lines).toEqual([`${SKILLS}|ok|7|0.05|12|0.0000|true|false`])
      })

      it('a zero effective threshold is never overdue (known-negative for the positive-threshold guard)', async () => {
        const r = await inTxn(ctl, [
          `CREATE TABLE public.skills_search_tiered (id int) WITH (autovacuum_vacuum_threshold = 0, autovacuum_vacuum_scale_factor = 0);`,
          `INSERT INTO public.skills_search_tiered SELECT g FROM generate_series(1, 10) g;`,
          `ANALYZE public.skills_search_tiered;`,
          `SELECT s.out_relname || '=' || s.out_state || ',eff=' || s.out_effective_threshold || ',dead=' || s.out_n_dead_tup ` +
            `FROM public.vacuum_overdue_stats() s WHERE s.out_relname = 'skills_search_tiered';`,
        ])
        expect(r.stderr).not.toMatch(/ERROR/)
        // eff = 0 and dead = 0 satisfied `dead >= 1.5 * eff` before the `eff > 0` guard (F4).
        expect(r.lines).toEqual(['skills_search_tiered=ok,eff=0,dead=0'])
      })

      // n_dead_tup comes from the cumulative statistics system, which a transaction never sees until it
      // ends, and which every always-rolled-back `inTxn` would never flush. So this arm COMMITS. The
      // fixture is deleted in the same transaction as pg_stat_force_next_flush() (PG15+; guarded, a no-op
      // on 14), which flushes this backend's pending counts when that transaction ends; a bounded poll
      // then covers a version without the function and the stats collector's own latency. Threshold 5,
      // scale 0: effective threshold 5, so 100 dead rows is far above the 1.5 factor (7.5). Autovacuum
      // could in principle vacuum the table first; the fixture lives for well under its 1 minute naptime.
      it('the overdue branch is reachable with real dead rows (committed, stats flushed, polled)', async () => {
        const setup = await ctl.send(
          `CREATE TABLE public.skills_search_tiered (id int) WITH (autovacuum_vacuum_threshold = 5, autovacuum_vacuum_scale_factor = 0);\n` +
            `INSERT INTO public.skills_search_tiered SELECT g FROM generate_series(1, 100) g;\n` +
            `ANALYZE public.skills_search_tiered;\n` +
            `BEGIN;\n` +
            `DELETE FROM public.skills_search_tiered;\n` +
            `DO $f$ BEGIN IF to_regproc('pg_stat_force_next_flush') IS NOT NULL THEN PERFORM pg_stat_force_next_flush(); END IF; END $f$;\n` +
            `COMMIT;`
        )
        expect(setup.stderr, setup.stderr).not.toMatch(/ERROR/)
        const probe =
          `SELECT s.out_state || ',dead=' || s.out_n_dead_tup || ',eff=' || s.out_effective_threshold ` +
          `FROM public.vacuum_overdue_stats() s WHERE s.out_relname = 'skills_search_tiered';`
        let line = ''
        for (let i = 0; i < 20; i++) {
          line = await scalarQuery(ctl, probe)
          if (line.startsWith('overdue')) break
          await new Promise((r) => setTimeout(r, 500))
        }
        expect(line, 'presence: dead rows reached the stats view and the row is overdue').toBe(
          'overdue,dead=100,eff=5'
        )
      })

      it.each([
        ['3 hours', 1],
        ['2 hours 1 microsecond', 1],
        ['2 hours', 0],
        ['1 hour', 0],
      ])(
        'a claim held %s reports stale_claim %i for its table and 0 elsewhere',
        async (ago, expected) => {
          const r = await inTxn(ctl, [
            seedRow(SKILLS, null, null),
            seedClaimed(SKILLS, ago),
            `SELECT 'stale=' || string_agg(s.out_relname || ':' || s.out_stale_claim, ',' ORDER BY s.out_relname) ` +
              `FROM public.vacuum_overdue_stats() s;`,
          ])
          expect(r.stderr).not.toMatch(/ERROR/)
          const line = r.lines[0]
          expect(line, 'presence: the aggregate printed').toMatch(/^stale=/)
          expect(line).toContain(`${SKILLS}:${expected}`)
          expect(line.match(/:0/g)?.length, 'the other four tables report 0').toBe(
            expected === 1 ? 4 : 5
          )
        }
      )
    })

    registerRoleTests({ ctl: () => ctl, s1: () => s1, s2: () => s2 })
  }
)
