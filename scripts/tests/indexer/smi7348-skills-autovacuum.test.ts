/**
 * SMI-7348: the per-table autovacuum thresholds on public.skills, and their rollback.
 *
 * Text pins only (no database here). The lock mode was measured on staging in a rolled-back transaction, and the
 * prod apply is verified by reading pg_class.reloptions afterwards.
 */

import { it, expect } from 'vitest'
import { describeDecrypted, readDecrypted } from '../lib/git-crypt-lock.ts'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const MIGRATION = resolve(
  REPO_ROOT,
  'supabase/migrations/20261213000000_smi7348_skills_autovacuum_tuning.sql'
)
const ROLLBACK = resolve(
  REPO_ROOT,
  'supabase/rollbacks/20261213000000_smi7348_skills_autovacuum_tuning_down.sql'
)

/** SQL with `--` comments removed, so a pin can never be satisfied by the header prose. */
function code(path: string): string {
  const text = readDecrypted(path) as string
  return text
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
}

/** Every `key = value` storage parameter inside the one `ALTER TABLE public.skills SET ( ... )` statement. */
function setParams(sql: string): Record<string, string> {
  const m = sql.match(/ALTER\s+TABLE\s+public\.skills\s+SET\s*\(([^)]*)\)/gi)
  expect(m, 'exactly one ALTER TABLE public.skills SET (...)').toHaveLength(1)
  const body = /\(([^)]*)\)/.exec(m![0])![1]
  const out: Record<string, string> = {}
  for (const part of body.split(',')) {
    const kv = /^\s*([a-z_]+)\s*=\s*([^\s]+)\s*$/i.exec(part)
    expect(kv, `parseable parameter: ${part}`).not.toBeNull()
    out[kv![1]] = kv![2]
  }
  return out
}

/** Every key inside the one `ALTER TABLE public.skills RESET ( ... )` statement. */
function resetKeys(sql: string): string[] {
  const m = sql.match(/ALTER\s+TABLE\s+public\.skills\s+RESET\s*\(([^)]*)\)/gi)
  expect(m, 'exactly one ALTER TABLE public.skills RESET (...)').toHaveLength(1)
  return /\(([^)]*)\)/
    .exec(m![0])![1]
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
}

describeDecrypted([MIGRATION, ROLLBACK], 'SMI-7348 skills autovacuum thresholds', () => {
  it('sets both scale factors on skills to 0.05, and nothing else', () => {
    expect(setParams(code(MIGRATION))).toEqual({
      autovacuum_vacuum_scale_factor: '0.05',
      autovacuum_analyze_scale_factor: '0.05',
    })
  })

  it('fails fast on a lock wait instead of queueing (lock_timeout set before the ALTER, in one transaction)', () => {
    for (const path of [MIGRATION, ROLLBACK]) {
      const sql = code(path)
      const begin = sql.search(/^\s*BEGIN;/m)
      const timeout = sql.search(/SET\s+LOCAL\s+lock_timeout\s*=\s*'3s';/i)
      const alter = sql.search(/ALTER\s+TABLE\s+public\.skills/i)
      const commit = sql.search(/^\s*COMMIT;/m)
      expect(begin, `${path}: BEGIN`).toBeGreaterThanOrEqual(0)
      expect(timeout, `${path}: lock_timeout after BEGIN`).toBeGreaterThan(begin)
      expect(alter, `${path}: ALTER after lock_timeout`).toBeGreaterThan(timeout)
      expect(commit, `${path}: COMMIT after ALTER`).toBeGreaterThan(alter)
    }
  })

  it('the rollback resets exactly the keys the migration sets', () => {
    const set = Object.keys(setParams(code(MIGRATION))).sort()
    expect(resetKeys(code(ROLLBACK)).sort()).toEqual(set)
  })

  it('touches no other table', () => {
    for (const path of [MIGRATION, ROLLBACK]) {
      const tables = [...code(path).matchAll(/ALTER\s+TABLE\s+([a-z_.]+)/gi)].map((m) => m[1])
      expect(tables, path).toEqual(['public.skills'])
    }
  })
})
