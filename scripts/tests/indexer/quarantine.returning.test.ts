/**
 * SMI-7325 T16: `quarantine_skills_returning` and its TypeScript caller.
 *
 * Two halves, with different strength:
 *  - `quarantineSkillsReturning` (the caller) is executed here against an rpc double: params, chunking,
 *    the cap, error handling, result mapping.
 *  - The SQL function is checked as TEXT (the validations, the CAS on last_seen_at, the before-image
 *    taken from the locked pre-image). That pins the migration against an accidental edit but does NOT
 *    execute it; scripts/staging/smi-7325-recheck-deferrals-rehearsal.sql (S3a-S3d) does, on staging.
 */

import { describe, it, expect, vi } from 'vitest'
import { describeDecrypted, readDecrypted } from '../lib/git-crypt-lock.ts'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  quarantineSkillsReturning,
  QUARANTINE_RETURNING_CAP,
  QUARANTINE_RETURNING_CHUNK,
  QUARANTINE_RETURNING_MISSING,
} from '../../indexer/_shared/quarantine-returning.ts'

/** Whole-file text through the git-crypt guard. */
const readText = (path: string): string => readDecrypted(path) as string

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const FINDING = { type: 'stale', severity: 'info', op: 'req-1' }

const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `s${i}`,
    seen_at: `2026-01-01T00:00:00.${String(i).padStart(6, '0')}+00:00`,
  }))

function rpcDb(
  handler: (p: { p_rows: Array<{ id: string }> }) => { data: unknown; error: unknown }
) {
  const rpc = vi.fn(async (_name: string, p: { p_rows: Array<{ id: string }> }) => handler(p))
  return { db: { rpc } as unknown as SupabaseClient, rpc }
}

describe('quarantineSkillsReturning', () => {
  it('sends the rows, reason and finding to quarantine_skills_returning and returns exactly what it got back', async () => {
    const { db, rpc } = rpcDb(() => ({
      data: [
        { skill_id: 's1', before_reason: 'old' },
        { skill_id: 's3', before_reason: null },
      ],
      error: null,
    }))
    const r = await quarantineSkillsReturning(db, rows(4), FINDING, 'stale')
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0][0]).toBe('quarantine_skills_returning')
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_reason: 'stale', p_finding: FINDING })
    expect((rpc.mock.calls[0][1] as { p_rows: unknown[] }).p_rows).toEqual(rows(4))
    // Not a prefix of the input: s1 and s3 only.
    expect(r.returned).toEqual([
      { skill_id: 's1', before_reason: 'old' },
      { skill_id: 's3', before_reason: null },
    ])
    expect(r.errors).toEqual([])
  })

  it('calls in chunks of 100', async () => {
    expect(QUARANTINE_RETURNING_CHUNK).toBe(100)
    const { db, rpc } = rpcDb((p) => ({
      data: p.p_rows.map((x) => ({ skill_id: x.id, before_reason: null })),
      error: null,
    }))
    const r = await quarantineSkillsReturning(db, rows(250), FINDING, 'stale')
    expect(rpc.mock.calls.map((c) => (c[1] as { p_rows: unknown[] }).p_rows.length)).toEqual([
      100, 100, 50,
    ])
    expect(r.returned).toHaveLength(250)
  })

  it('sends at most 500 rows per sweep and reports how many it held back', async () => {
    expect(QUARANTINE_RETURNING_CAP).toBe(500)
    const { db, rpc } = rpcDb((p) => ({
      data: p.p_rows.map((x) => ({ skill_id: x.id, before_reason: null })),
      error: null,
    }))
    const r = await quarantineSkillsReturning(db, rows(620), FINDING, 'stale')
    const sent = rpc.mock.calls.flatMap((c) => (c[1] as { p_rows: unknown[] }).p_rows)
    expect(sent).toHaveLength(500)
    expect(r.returned).toHaveLength(500)
    expect(r.capped).toBe(120)
  })

  it('an RPC error: one error entry, nothing returned, the next chunk is NOT attempted, no fallback', async () => {
    const { db, rpc } = rpcDb(() => ({ data: null, error: { message: 'function does not exist' } }))
    const r = await quarantineSkillsReturning(db, rows(250), FINDING, 'stale')
    expect(rpc).toHaveBeenCalledTimes(1) // presence: attempted; stopped after the first failure
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toContain('function does not exist')
    expect(r.returned).toEqual([])
  })

  // SMI-7325: a missing RPC (migration not applied) fails closed with a message that names the fix.
  it.each(['PGRST202', '42883'])(
    'a missing function (%s): the specific error, no fallback, nothing returned',
    async (code) => {
      const { db, rpc } = rpcDb(() => ({
        data: null,
        error: { code, message: 'Could not find the function public.quarantine_skills_returning' },
      }))
      const r = await quarantineSkillsReturning(db, rows(250), FINDING, 'stale')
      expect(rpc).toHaveBeenCalledTimes(1) // presence: attempted once, then stopped
      expect(r.errors).toHaveLength(1)
      expect(r.errors[0]).toContain(QUARANTINE_RETURNING_MISSING)
      // the original error is kept, so the cause is not lost behind the fix text
      expect(r.errors[0]).toContain(
        `${code}: Could not find the function public.quarantine_skills_returning`
      )
      expect(r.returned).toEqual([])
    }
  )

  it('any other error code keeps the generic message (it is not a missing function)', async () => {
    const { db } = rpcDb(() => ({
      data: null,
      error: { code: '57014', message: 'canceling statement' },
    }))
    const r = await quarantineSkillsReturning(db, rows(1), FINDING, 'stale')
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toContain('canceling statement')
    // The generic form, with its row count; and none of the missing-function text (a message that merely
    // CONTAINS the fix text is the classifier misfiring, which `not.toBe` could never catch).
    expect(r.errors[0]).toMatch(/^quarantine_skills_returning failed for 1 rows: /)
    expect(r.errors[0]).not.toContain(QUARANTINE_RETURNING_MISSING)
  })

  it('keeps what earlier chunks quarantined when a later chunk fails', async () => {
    let call = 0
    const { db } = rpcDb((p) =>
      ++call === 1
        ? { data: p.p_rows.map((x) => ({ skill_id: x.id, before_reason: null })), error: null }
        : { data: null, error: { message: 'timeout' } }
    )
    const r = await quarantineSkillsReturning(db, rows(150), FINDING, 'stale')
    expect(r.returned).toHaveLength(100)
    expect(r.errors).toHaveLength(1)
  })

  it('a malformed result is an error, not a silent empty success', async () => {
    const { db } = rpcDb(() => ({ data: { not: 'an array' }, error: null }))
    const r = await quarantineSkillsReturning(db, rows(1), FINDING, 'stale')
    expect(r.errors).toEqual(['quarantine_skills_returning returned a non-array result'])
    const { db: db2 } = rpcDb(() => ({ data: [{ before_reason: 'x' }], error: null }))
    const r2 = await quarantineSkillsReturning(db2, rows(1), FINDING, 'stale')
    expect(r2.errors).toEqual(['quarantine_skills_returning returned a row without a skill_id'])
  })
})

const MIGRATION = resolve(
  REPO_ROOT,
  'supabase/migrations/20261204000000_smi7325_recheck_deferrals.sql'
)

describeDecrypted(
  MIGRATION,
  'quarantine_skills_returning migration text (executed by the staging rehearsal, not here)',
  () => {
    const sql = readText(MIGRATION).replace(/\s+/g, ' ')
    const fn = sql.slice(
      sql.indexOf('CREATE OR REPLACE FUNCTION public.quarantine_skills_returning')
    )

    it('raises on every invalid input class', () => {
      expect(fn).toContain("jsonb_typeof(p_rows) <> 'array'")
      expect(fn).toContain("e->>'id' IS NULL OR e->>'seen_at' IS NULL")
      expect(fn).toContain('p_rows contains duplicate ids')
      expect(fn).toContain("p_reason IS DISTINCT FROM 'stale'")
      expect(fn).toContain("jsonb_typeof(p_finding) <> 'object'")
      expect(fn).toContain("p_finding->>'op' IS NULL")
      expect(fn).toContain("p_finding->>'type' IS DISTINCT FROM p_reason")
    })

    it('skips a re-sighted row: the CAS compares last_seen_at to the caller-supplied seen_at, under a row lock', () => {
      expect(fn).toContain('WHERE NOT s.quarantined AND s.last_seen_at = r.seen_at FOR UPDATE OF s')
    })

    it('returns the reason read from the locked PRE-image, not the post-update row', () => {
      expect(fn).toContain('s.quarantine_reason AS prev')
      expect(fn).toContain('RETURNING s.id AS uid, pre.prev AS uprev')
      expect(fn).not.toMatch(/RETURNING s\.id,? s\.quarantine_reason/)
    })

    it('is SECURITY INVOKER with a pinned search_path, executable only by service_role', () => {
      expect(fn).toContain('SECURITY INVOKER SET search_path = public, pg_temp')
      expect(sql).toContain(
        'REVOKE ALL ON FUNCTION public.quarantine_skills_returning(jsonb, text, jsonb) FROM PUBLIC, anon, authenticated'
      )
      expect(sql).toContain(
        'GRANT EXECUTE ON FUNCTION public.quarantine_skills_returning(jsonb, text, jsonb) TO service_role'
      )
    })
  }
)
