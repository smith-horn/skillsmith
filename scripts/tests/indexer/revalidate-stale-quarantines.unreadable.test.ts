/**
 * SMI-7325 T8 (processRow and runSweep half): the two fetch outcomes that are neither content nor a
 * deletion. A symlink, submodule, directory or too-large file (`unreadable`) and an HTTP 451
 * (`unavailable`) used to be `transient`, so they were counted as fetch errors and re-selected every
 * run. They must now be their own outcomes, must write nothing, and must be handled by every switch
 * that consumes a StaleOutcome (the sweep's `tallySweepOutcome`; recheck's tally is covered in
 * recheck.stuck-rows.test.ts).
 *
 * Split from revalidate-stale-quarantines.outcomes.test.ts to keep that file under the 500-line gate.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { processRow } from '../../indexer/revalidate-stale-quarantines.ts'
import {
  tallySweepOutcome,
  type RowResult,
  type SweepCounts,
} from '../../indexer/revalidate-stale-quarantines.cli.ts'
import { ALL_STALE_OUTCOMES } from '../../indexer/revalidate-stale-quarantines.types.ts'
import { makeRow } from './recheck.test-helpers.ts'
import { makeStuckDb, stubFetchByRepo } from './recheck.stuck-rows.test-helpers.ts'

afterEach(() => vi.restoreAllMocks())

/** A stale-quarantined row (pass 2): `quarantined: true`, reason 'stale'. */
const quarantinedRow = (repo: string) =>
  makeRow({
    id: `id-${repo}`,
    repo_url: `https://github.com/acme/${repo}`,
    quarantined: true,
    quarantine_reason: 'stale',
  })

describe('processRow — unreadable / unavailable (SMI-7325)', () => {
  it('a symlink answer on a quarantined row: outcome unreadable, status and detail carried, no write', async () => {
    stubFetchByRepo({ link: 'symlink', gone: '404' })
    const row = quarantinedRow('link')
    const h = makeStuckDb({ rows: [row] })
    const result = await processRow(row, {}, true, h.db)

    expect(result).toMatchObject({
      outcome: 'unreadable',
      httpStatus: 200,
      reason: 'symlink',
      detail: '../../outside/dir/SKILL.md',
    })
    expect(h.updateAttempts).toBe(0)
    expect(h.applied).toEqual([])

    // Presence (control): the SAME harness DOES record a write for a genuine 404 on this row shape,
    // so the "no write" above is a property of the outcome, not of a blind double.
    const gone = quarantinedRow('gone')
    const h2 = makeStuckDb({ rows: [gone] })
    const r2 = await processRow(gone, {}, true, h2.db)
    expect(r2).toMatchObject({ outcome: 'repo-gone', httpStatus: 404 })
    expect(h2.applied).toHaveLength(1)
  })

  it.each([
    ['submodule', 'unreadable', 'submodule'],
    ['large', 'unreadable', 'too-large'],
    ['legal451', 'unavailable', undefined],
  ] as const)('%s → %s, no write', async (repo, outcome, reason) => {
    stubFetchByRepo({ [repo]: repo })
    const row = quarantinedRow(repo)
    const h = makeStuckDb({ rows: [row] })
    const result = await processRow(row, {}, true, h.db)
    expect(result.outcome).toBe(outcome)
    expect(result.reason).toBe(reason)
    expect(h.updateAttempts).toBe(0)
  })

  it('a 503 is still fetch-error (a transient, retried) and carries its status', async () => {
    stubFetchByRepo({ flaky: '503' })
    const row = quarantinedRow('flaky')
    const result = await processRow(row, {}, true, makeStuckDb({ rows: [row] }).db)
    expect(result).toMatchObject({ outcome: 'fetch-error', httpStatus: 503 })
  }, 15000)
})

describe('tallySweepOutcome — every outcome has a case (SMI-7325 T8)', () => {
  const freshCounts = (): SweepCounts => ({
    total: 0,
    cleared: 0,
    liveTouched: 0,
    keptSecurity: 0,
    repoGone: 0,
    parseFailed: 0,
    fetchErrors: 0,
    casSkipped: 0,
    errors: 0,
    scanIncomplete: 0,
    unreadable: 0,
    unavailable: 0,
  })

  // `requarantined` (loadCandidates filters quarantined=true) and `deferred-cap` (runSweep passes no
  // clear budget) cannot arise in the sweep; its default arm is the guard for exactly those.
  const SWEEP_UNREACHABLE = new Set(['requarantined', 'deferred-cap'])

  it.each(ALL_STALE_OUTCOMES.map((o) => [o]))('outcome %s', (outcome) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const handled = tallySweepOutcome(freshCounts(), [], [], { row: makeRow(), outcome })
    const hitDefault = warn.mock.calls.some((c) => String(c[0]).includes('unhandled outcome'))
    // Presence + absence in the same test: the unreachable pair MUST hit the default arm (so the
    // spy can see it); every other outcome must not.
    expect(hitDefault).toBe(SWEEP_UNREACHABLE.has(outcome))
    expect(handled).toBe(!SWEEP_UNREACHABLE.has(outcome))
  })

  it('counts unreadable and unavailable apart from fetch errors', () => {
    const counts = freshCounts()
    const rows: RowResult[] = [
      { row: makeRow(), outcome: 'unreadable' },
      { row: makeRow(), outcome: 'unreadable' },
      { row: makeRow(), outcome: 'unavailable' },
      { row: makeRow(), outcome: 'fetch-error' },
    ]
    for (const r of rows) tallySweepOutcome(counts, [], [], r)
    expect(counts).toMatchObject({ unreadable: 2, unavailable: 1, fetchErrors: 1 })
  })
})
