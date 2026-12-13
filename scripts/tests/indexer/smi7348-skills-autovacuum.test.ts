/**
 * SMI-7348: the per-table autovacuum thresholds on public.skills, and their rollback.
 *
 * Text pins only (no database here). Each file's executable statements, with comments removed by a small SQL lexer,
 * must equal an exact list, so a commented-out ALTER, a second statement on another table (in any spelling) or a
 * reordered timeout all fail. The lock mode was measured on staging in a rolled-back transaction; the prod apply is
 * verified by reading pg_class.reloptions afterwards.
 */

import { describe, it, expect } from 'vitest'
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

/**
 * Executable statements of a SQL script: `--` line comments and (nested) block comments removed outside
 * single-quoted strings, split on `;` outside strings, whitespace collapsed, padding inside parentheses dropped.
 */
function statements(sql: string): string[] {
  let out = ''
  let i = 0
  let depth = 0
  let inString = false
  while (i < sql.length) {
    const c = sql[i]
    const n = sql[i + 1]
    if (depth > 0) {
      if (c === '/' && n === '*') {
        depth++
        i += 2
      } else if (c === '*' && n === '/') {
        depth--
        i += 2
        out += ' '
      } else i++
    } else if (inString) {
      out += c
      if (c === "'" && n === "'") {
        out += n
        i += 2
      } else {
        if (c === "'") inString = false
        i++
      }
    } else if (c === "'") {
      inString = true
      out += c
      i++
    } else if (c === '-' && n === '-') {
      while (i < sql.length && sql[i] !== '\n') i++
    } else if (c === '/' && n === '*') {
      depth = 1
      i += 2
    } else {
      out += c
      i++
    }
  }
  const parts: string[] = []
  let cur = ''
  let quoted = false
  for (const c of out) {
    if (c === "'") quoted = !quoted
    if (c === ';' && !quoted) {
      parts.push(cur)
      cur = ''
    } else cur += c
  }
  parts.push(cur)
  return parts
    .map((s) => s.replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim())
    .filter((s) => s.length > 0)
}

const MIGRATION_STATEMENTS = [
  'BEGIN',
  "SET LOCAL lock_timeout = '3s'",
  "SET LOCAL statement_timeout = '10s'",
  'ALTER TABLE public.skills SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.05)',
  'COMMIT',
]
const ROLLBACK_STATEMENTS = [
  'BEGIN',
  "SET LOCAL lock_timeout = '3s'",
  "SET LOCAL statement_timeout = '10s'",
  'ALTER TABLE public.skills RESET (autovacuum_vacuum_scale_factor, autovacuum_analyze_scale_factor)',
  'COMMIT',
]

/** Keys inside the parentheses of a `SET (...)` or `RESET (...)` statement. */
function keys(statement: string): string[] {
  return /\(([^)]*)\)/
    .exec(statement)![1]
    .split(',')
    .map((p) => p.split('=')[0].trim())
    .sort()
}

describe('SMI-7348 statement lexer (known positives and negatives)', () => {
  const real = MIGRATION_STATEMENTS.map((s) => `${s};`).join('\n')

  it('reproduces the expected list from a plain script with line comments', () => {
    expect(statements(`-- header\n${real}\n-- trailer`)).toEqual(MIGRATION_STATEMENTS)
  })
  it('a block-commented ALTER is not an executable statement', () => {
    const hidden = real.replace(/ALTER[^;]*;/, (m) => `/*\n${m}\n*/`)
    expect(statements(hidden)).not.toContainEqual(MIGRATION_STATEMENTS[3])
  })
  it('a nested block comment hides everything up to its matching close', () => {
    expect(statements('/* a /* b */ SELECT 1; */ COMMIT;')).toEqual(['COMMIT'])
  })
  it('a quoted second-table ALTER shows up as an extra statement', () => {
    const extra = `${real}\nALTER TABLE "public"."audit_logs" SET (autovacuum_enabled = false);`
    expect(statements(extra)).toHaveLength(MIGRATION_STATEMENTS.length + 1)
  })
  it('-- and ; inside a string literal are kept', () => {
    expect(statements("SELECT 'a--b;c';")).toEqual(["SELECT 'a--b;c'"])
  })
})

describeDecrypted([MIGRATION, ROLLBACK], 'SMI-7348 skills autovacuum thresholds', () => {
  it('the migration runs exactly: BEGIN, both timeouts, the one SET on public.skills, COMMIT', () => {
    expect(statements(readDecrypted(MIGRATION) as string)).toEqual(MIGRATION_STATEMENTS)
  })

  it('the rollback runs exactly: BEGIN, both timeouts, the one RESET on public.skills, COMMIT', () => {
    expect(statements(readDecrypted(ROLLBACK) as string)).toEqual(ROLLBACK_STATEMENTS)
  })

  it('the rollback resets exactly the keys the migration sets', () => {
    expect(keys(ROLLBACK_STATEMENTS[3])).toEqual(keys(MIGRATION_STATEMENTS[3]))
  })
})
