/**
 * SMI-7348: who may call what. Registered from ./vacuum-overdue-claim.pg.test.ts (inside its describe,
 * so its build and per-test fixture reload apply). Kept in its own module to hold both files under the
 * 500-line limit.
 *
 * The harness emulates hosted Supabase's default grants for functions AND tables, so a REVOKE that is
 * missing or too narrow shows up here as a successful call, not as a no-op.
 *
 * @module scripts/tests/supabase/vacuum-overdue-claim.pg-roles
 */

import { describe, it, expect } from 'vitest'
import {
  SKILLS,
  STATE_FNS,
  claim,
  inTxn,
  inTxnExpectingError,
  scalarQuery,
  settleWith,
  sqlstate,
  WRONG_TOKEN,
  type Ctx,
} from './vacuum-overdue-claim.test-helpers.ts'

const CALLS: Record<(typeof STATE_FNS)[number], string> = {
  vacuum_overdue_stats: 'SELECT count(*) FROM public.vacuum_overdue_stats();',
  claim_vacuum_overdue_alerts: claim([SKILLS]),
  settle_vacuum_overdue_alert: settleWith(SKILLS, WRONG_TOKEN, 'sent'),
}
const TABLE = 'vacuum_overdue_alert_state'
const DISPATCHER = 'invoke_vacuum_overdue_monitor'
const AS = (role: string) => `SET LOCAL ROLE ${role};`

export function registerRoleTests(ctx: Ctx): void {
  describe('privilege model (D6): service_role only, through the functions', () => {
    it('service_role reaches all three functions and the claim changes state', async () => {
      const r = await inTxn(ctx.ctl(), [
        AS('service_role'),
        CALLS.vacuum_overdue_stats,
        claim([SKILLS]),
        'RESET ROLE;',
        `SELECT 'claimed=' || count(*) FROM ${TABLE} WHERE claim_token IS NOT NULL;`,
        AS('service_role'),
        CALLS.settle_vacuum_overdue_alert,
      ])
      expect(r.stderr).not.toMatch(/ERROR/)
      expect(r.lines).toEqual(['5', `claim=${SKILLS}`, 'claimed=1', 'settle=false'])
    })

    for (const role of ['anon', 'authenticated']) {
      it.each(STATE_FNS)(`${role} is refused EXECUTE on %s with 42501`, async (fn) => {
        const r = await inTxnExpectingError(ctx.ctl(), [AS(role), CALLS[fn]])
        expect(r.state, r.stderr).toBe('42501')
        expect(r.stderr, 'refused for lack of EXECUTE, not for another reason').toMatch(
          new RegExp(`permission denied for function ${fn}`)
        )
      })
    }

    for (const role of ['service_role', 'anon', 'authenticated']) {
      it(`${role} has no direct SELECT or UPDATE on the state table`, async () => {
        for (const stmt of [
          `SELECT count(*) FROM ${TABLE};`,
          `UPDATE ${TABLE} SET claimed_at = now();`,
        ]) {
          const r = await inTxnExpectingError(ctx.ctl(), [AS(role), stmt])
          expect(r.state, `${role}: ${stmt}\n${r.stderr}`).toBe('42501')
          expect(r.stderr).toMatch(new RegExp(`permission denied for table ${TABLE}`))
        }
      })
    }

    it('no state function takes a timestamp argument; a control function does (positive control)', async () => {
      const names = STATE_FNS.map((f) => `'${f}'`).join(', ')
      const hasTs =
        `EXISTS (SELECT 1 FROM unnest(p.proargtypes::oid[]) AS t(typ) ` +
        `WHERE t.typ IN ('timestamptz'::regtype, 'timestamp'::regtype))`
      const count = (where: string) =>
        scalarQuery(
          ctx.ctl(),
          `SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace ` +
            `WHERE n.nspname = 'public' AND ${where};`
        )
      expect(await count(`p.proname IN (${names})`), 'presence: all three exist').toBe('3')
      expect(await count(`p.proname IN (${names}) AND ${hasTs}`), 'none takes a timestamp').toBe(
        '0'
      )
      const control = await inTxn(ctx.ctl(), [
        `CREATE FUNCTION public.smi7348_ts_control(p timestamptz) RETURNS void LANGUAGE sql AS 'SELECT 1';`,
        `SELECT 'control=' || count(*) FROM pg_proc p WHERE p.proname = 'smi7348_ts_control' AND ${hasTs};`,
      ])
      expect(control.lines, 'control: the check CAN see a timestamp argument').toEqual([
        'control=1',
      ])
    })

    describe(`dispatcher ${DISPATCHER}() (migration B)`, () => {
      it.each(['anon', 'authenticated'])('%s is refused EXECUTE with 42501 (D3)', async (role) => {
        const r = await inTxnExpectingError(ctx.ctl(), [AS(role), `SELECT public.${DISPATCHER}();`])
        expect(r.state, r.stderr).toBe('42501')
        expect(r.stderr).toMatch(new RegExp(`permission denied for function ${DISPATCHER}`))
      })

      it('service_role may call it; it POSTs once to the function path with the bearer key', async () => {
        await ctx
          .ctl()
          .send(
            `INSERT INTO vault.decrypted_secrets VALUES ` +
              `('vacuum_overdue_monitor_functions_base_url', 'https://x.example'), ` +
              `('vacuum_overdue_monitor_service_role_key', 'key-123');`
          )
        const r = await inTxn(ctx.ctl(), [
          AS('service_role'),
          `SELECT public.${DISPATCHER}();`,
          'RESET ROLE;',
          `SELECT 'calls=' || count(*) FROM net.calls;`,
          `SELECT 'url=' || url FROM net.calls;`,
          `SELECT 'auth=' || (headers->>'Authorization') FROM net.calls;`,
          `SELECT 'timeout=' || timeout_ms FROM net.calls;`,
        ])
        expect(r.stderr).not.toMatch(/ERROR/)
        // The stub defaults timeout_ms to 5000, so 60000 proves the dispatcher passed it (F9).
        expect(r.lines.slice(-4)).toEqual([
          'calls=1',
          'url=https://x.example/functions/v1/vacuum-overdue-monitor',
          'auth=Bearer key-123',
          'timeout=60000',
        ])
      })

      it.each([
        ['no secrets at all', [], 'vacuum_overdue_monitor_functions_base_url not found'],
        [
          'base url but no key',
          ["('vacuum_overdue_monitor_functions_base_url', 'https://x.example')"],
          'vacuum_overdue_monitor_service_role_key not found',
        ],
      ])('RAISES when %s are in Vault', async (_label, rows, message) => {
        if (rows.length)
          await ctx.ctl().send(`INSERT INTO vault.decrypted_secrets VALUES ${rows.join(', ')};`)
        const res = await ctx.ctl().send(`SELECT public.${DISPATCHER}();`)
        expect(sqlstate(res), res.stderr).toBe('P0001')
        expect(res.stderr).toContain(message)
        expect(await scalarQuery(ctx.ctl(), 'SELECT count(*) FROM net.calls;')).toBe('0')
      })

      it('is scheduled hourly at :37 and the job calls only the dispatcher', async () => {
        const row = await scalarQuery(
          ctx.ctl(),
          `SELECT schedule || '|' || command FROM cron.job WHERE jobname = 'vacuum-overdue-monitor';`
        )
        expect(row).toBe(`37 * * * *|SELECT public.${DISPATCHER}()`)
      })
    })
  })
}
