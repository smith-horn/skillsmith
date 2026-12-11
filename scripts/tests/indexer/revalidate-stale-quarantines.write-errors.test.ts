/**
 * SMI-7335 item 9: the sibling write helpers must log the DB error they hit.
 *
 * The 2026-12-11 list-A restore apply reported 3 rows as "ERROR updating" with
 * no code or message, because writeSiblingRecovery/writeSiblingRequarantine
 * returned 'error' and dropped the PostgREST error object. These tests drive
 * the REAL helpers with a fake client and assert the error's code, message and
 * the row id reach console.error, paired with a success case that proves the
 * spy is live and the helper's normal path logs nothing.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  writeSiblingRecovery,
  writeSiblingRequarantine,
  retagUnreachable,
  describeDbError,
  type SiblingRescanResult,
} from '../../indexer/revalidate-stale-quarantines.sibling.ts'
import type { StaleQuarantinedRow } from '../../indexer/revalidate-stale-quarantines.ts'

const ROW = {
  id: 'row-7335-a',
  author: 'example-owner',
  name: 'example-skill',
  repo_url: 'https://github.com/example-owner/example-repo/tree/main/skills/example-skill',
  quarantined: true,
  quarantine_reason: 'stale',
  security_findings: [{ type: 'stale' }],
} as unknown as StaleQuarantinedRow

const SIB: SiblingRescanResult = {
  status: 'clean',
  findings: [],
  mergedScore: 0,
} as unknown as SiblingRescanResult

const PG_ERROR = {
  code: '57014',
  message: 'canceling statement due to statement timeout',
  details: 'detail-7335',
  hint: 'hint-7335',
}

/** Chainable fake: every builder method returns the builder; `.select()` resolves to `result`. */
function fakeDb(result: { data: unknown; error: unknown }, auditError: unknown = null) {
  const auditInsert = vi.fn().mockResolvedValue({ error: auditError })
  const builder: Record<string, unknown> = {}
  builder.update = vi.fn(() => builder)
  builder.eq = vi.fn(() => builder)
  builder.select = vi.fn(() => Promise.resolve(result))
  const db = {
    from: vi.fn((table: string) => (table === 'audit_logs' ? { insert: auditInsert } : builder)),
  }
  return { db: db as unknown as SupabaseClient, auditInsert }
}

afterEach(() => {
  vi.restoreAllMocks()
})

/**
 * Every error-log path must carry the full context the PR promises: which site
 * (prefix), which row (author/name and id) and every PostgREST diagnostic field.
 */
function expectFullErrorLine(spy: { mock: { calls: unknown[][] } }, prefix: string): void {
  expect(spy.mock.calls).toHaveLength(1)
  const line = String(spy.mock.calls[0][0])
  for (const part of [
    prefix,
    'example-owner/example-skill (row-7335-a)',
    'code=57014',
    'message=canceling statement due to statement timeout',
    'details=detail-7335',
    'hint=hint-7335',
  ])
    expect(line).toContain(part)
}

describe('writeSiblingRecovery logs the DB error (SMI-7335)', () => {
  it('returns error and logs the full error line; writes no audit row', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, auditInsert } = fakeDb({ data: null, error: PG_ERROR })

    const out = await writeSiblingRecovery(db, ROW, SIB, 0)

    expect(out).toBe('error')
    expectFullErrorLine(spy, 'DB error (recovery clear)')
    expect(auditInsert).not.toHaveBeenCalled()
  })

  it('presence pair: on success it returns ok, logs nothing and writes the audit row', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, auditInsert } = fakeDb({ data: [{ id: ROW.id }], error: null })

    const out = await writeSiblingRecovery(db, ROW, SIB, 0)

    expect(out).toBe('ok')
    expect(spy).not.toHaveBeenCalled()
    expect(auditInsert).toHaveBeenCalledTimes(1)
  })
})

describe('writeSiblingRequarantine logs the DB error (SMI-7335)', () => {
  it('returns error and logs the full error line; writes no audit row', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, auditInsert } = fakeDb({ data: null, error: PG_ERROR })

    const out = await writeSiblingRequarantine(db, ROW, SIB, 'sibling malicious')

    expect(out).toBe('error')
    expectFullErrorLine(spy, 'DB error (requarantine)')
    expect(auditInsert).not.toHaveBeenCalled()
  })

  it('presence pair: on success it returns ok and logs nothing', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db } = fakeDb({ data: [{ id: ROW.id }], error: null })

    const out = await writeSiblingRequarantine(db, ROW, SIB, 'sibling malicious')

    expect(out).toBe('ok')
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('audit_logs insert failure after a committed write (SMI-7335)', () => {
  it('writeSiblingRecovery still returns ok but logs the failed audit insert', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, auditInsert } = fakeDb({ data: [{ id: ROW.id }], error: null }, PG_ERROR)

    const out = await writeSiblingRecovery(db, ROW, SIB, 0)

    expect(out).toBe('ok')
    expect(auditInsert).toHaveBeenCalledTimes(1)
    expectFullErrorLine(spy, 'audit_logs insert failed (quarantine:cleared)')
  })
})

describe('audit_logs insert failure on the other two writers (SMI-7335)', () => {
  it('writeSiblingRequarantine still returns ok but logs the failed audit insert', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db } = fakeDb({ data: [{ id: ROW.id }], error: null }, PG_ERROR)

    const out = await writeSiblingRequarantine(db, ROW, SIB, 'sibling malicious')

    expect(out).toBe('ok')
    expectFullErrorLine(spy, 'audit_logs insert failed (quarantine:requarantined)')
  })

  it('retagUnreachable logs the failed audit insert after a successful retag', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db } = fakeDb({ data: [{ id: ROW.id }], error: null }, PG_ERROR)

    await retagUnreachable(ROW, 'Repository deleted or not found: x', 'quarantine:repo_gone', db)

    expectFullErrorLine(spy, 'audit_logs insert failed (quarantine:repo_gone)')
  })
})

describe('retagUnreachable logs the DB error (SMI-7335)', () => {
  it('logs the update error and writes no audit row', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, auditInsert } = fakeDb({ data: null, error: PG_ERROR })

    await retagUnreachable(ROW, 'Repository deleted or not found: x', 'quarantine:repo_gone', db)

    expectFullErrorLine(spy, 'DB error (retag)')
    expect(auditInsert).not.toHaveBeenCalled()
  })

  it('presence pair: on success it writes the audit row and logs nothing', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, auditInsert } = fakeDb({ data: [{ id: ROW.id }], error: null })

    await retagUnreachable(ROW, 'Repository deleted or not found: x', 'quarantine:repo_gone', db)

    expect(auditInsert).toHaveBeenCalledTimes(1)
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('describeDbError', () => {
  it('omits details and hint when absent, and names a missing code or message', () => {
    expect(describeDbError({ code: '23505', message: 'dup' })).toBe('code=23505 message=dup')
    expect(describeDbError({})).toBe('code=none message=none')
  })
})
