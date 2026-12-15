/**
 * SMI-7348 P-5: the two-session and crossed-input arms of the claim protocol. Registered from
 * ./vacuum-overdue-claim.pg.test.ts (inside its describe, so its build and per-test fixture reload
 * apply). Kept in its own module to hold both files under the 500-line limit.
 *
 * @module scripts/tests/supabase/vacuum-overdue-claim.pg-concurrency
 */

import { describe, it, expect } from 'vitest'
import {
  CATS,
  SKILLS,
  claim,
  claimInto,
  q,
  scalarQuery,
  seedRow,
  type Ctx,
} from './vacuum-overdue-claim.test-helpers.ts'

const hasDeadlock = (stderr: string): boolean => /40P01|deadlock detected/i.test(stderr)

/** The names a `claim=a,b` line carries, from the last such line of psql's output. */
function claimedNames(stdout: string): string[] {
  const line = stdout.split('\n').find((l) => l.startsWith('claim='))
  if (line === undefined) throw new Error(`no claim= line in:\n${stdout}`)
  return line
    .slice('claim='.length)
    .split(',')
    .filter((n) => n.length > 0)
}

// The mutant "iterate in input order" deadlocks only when the two sessions interleave between their
// first and second row lock, a window of microseconds, so the race is repeated (plan P-5).
const CROSSED_ROUNDS = 30

export function registerConcurrencyTests(ctx: Ctx): void {
  describe('P-5 two overlapping claims', () => {
    it.each([
      ['the state row already exists', true],
      ['the state row is absent beforehand (both insert)', false],
    ])('exactly one of two overlapping claims wins when %s', async (_label, preExisting) => {
      if (preExisting) {
        const seed = await ctx.ctl().send(seedRow(SKILLS, null, null))
        expect(seed.stderr).not.toMatch(/ERROR/)
      }
      const first = await ctx.s1().send(`BEGIN;\n${claimInto('won', [SKILLS])}`)
      expect(first.stderr).not.toMatch(/ERROR/)
      expect(first.stdout, 'presence: S1 won skills').toContain(`claim=${SKILLS}`)

      let secondSettled = false
      const second = ctx
        .s2()
        .fire(claim([SKILLS]))
        .then((r) => {
          secondSettled = true
          return r
        })
      await new Promise((r) => setTimeout(r, 600))
      expect(secondSettled, 'S2 must be BLOCKED on S1 row lock, not answered early').toBe(false)

      await ctx.s1().send('COMMIT;')
      const res = await second
      expect(res.stderr).not.toMatch(/ERROR/)
      expect(res.stdout, 'S2 must not also win').toBe('claim=')
      const owner = await scalarQuery(
        ctx.s1(),
        `SELECT (SELECT claim_token FROM vacuum_overdue_alert_state WHERE relname = ${q(SKILLS)}) = ` +
          `(SELECT out_claim_token FROM won);`
      )
      expect(owner, 'the row holds the winner token').toBe('t')
    })

    it('a call that wins several names holds them all against a second call for the same names', async () => {
      const first = await ctx.s1().send(`BEGIN;\n${claimInto('won', [SKILLS, CATS])}`)
      expect(claimedNames(first.stdout), 'presence: S1 won both').toEqual([CATS, SKILLS])
      const second = ctx.s2().fire(claim([CATS, SKILLS]))
      await new Promise((r) => setTimeout(r, 400))
      await ctx.s1().send('COMMIT;')
      const res = await second
      expect(res.stderr).not.toMatch(/ERROR/)
      expect(res.stdout, 'S2 wins neither').toBe('claim=')
    })
  })

  describe('P-5 crossed inputs cannot deadlock', () => {
    it(`${CROSSED_ROUNDS} rounds of [skills, skill_categories] against [skill_categories, skills]: no 40P01, each name claimed once`, async () => {
      for (let round = 0; round < CROSSED_ROUNDS; round++) {
        await ctx.s1().send('ROLLBACK;')
        await ctx.s2().send('ROLLBACK;')
        await ctx.ctl().send('DELETE FROM vacuum_overdue_alert_state;')
        // Alternate: rows already present (the DO UPDATE path) and rows absent (the INSERT path).
        if (round % 2 === 0)
          await ctx.ctl().send(`${seedRow(SKILLS, null, null)}\n${seedRow(CATS, null, null)}`)

        // Both transactions are sent before either is awaited, so they overlap.
        const a = ctx.s1().fire(`BEGIN;\n${claimInto('c1', [SKILLS, CATS])}\nCOMMIT;`)
        const b = ctx.s2().fire(`BEGIN;\n${claimInto('c2', [CATS, SKILLS])}\nCOMMIT;`)
        const [ra, rb] = await Promise.all([a, b])

        expect(
          hasDeadlock(ra.stderr + rb.stderr),
          `round ${round}: deadlock\n${ra.stderr}\n${rb.stderr}`
        ).toBe(false)
        expect(ra.stderr + rb.stderr, `round ${round}: no error at all`).not.toMatch(/ERROR/)
        const union = [...claimedNames(ra.stdout), ...claimedNames(rb.stdout)].sort()
        expect(union, `round ${round}: every name claimed exactly once`).toEqual([CATS, SKILLS])
      }
    }, 120_000)
  })
}
