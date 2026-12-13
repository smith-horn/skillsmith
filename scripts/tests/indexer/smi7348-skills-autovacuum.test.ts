/**
 * SMI-7348: the per-table autovacuum thresholds on public.skills, and their rollback.
 *
 * Each SQL file must be a header of `--` comment lines (or blank lines), followed by a body that equals an exact
 * string byte for byte. There is no SQL lexer to get wrong: any added character in the body (a block comment, a
 * second statement on any table in any spelling, a changed value or order, a dangling `/*`) fails. A `--` line is a
 * comment to its end in PostgreSQL, so the header cannot hold an executable statement or open a block comment.
 *
 * No database here. The lock mode was measured on staging in a rolled-back transaction; the prod apply is verified
 * by reading pg_class.reloptions afterwards.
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

const MIGRATION_BODY = `BEGIN;

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

ALTER TABLE public.skills SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.05
);

COMMIT;
`

const ROLLBACK_BODY = `BEGIN;

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

ALTER TABLE public.skills RESET (
  autovacuum_vacuum_scale_factor,
  autovacuum_analyze_scale_factor
);

COMMIT;
`

/**
 * Everything from the first line that is neither blank nor a `--` comment line of printable ASCII, to the end of the
 * file. Restricting header lines to printable ASCII means a NUL, a control character or an invalid UTF-8 byte (which
 * decodes to U+FFFD) in a header line starts the body there, so the exact-body check fails: with the body pinned byte
 * for byte, every byte of the file is constrained.
 */
function body(text: string): string {
  const lines = text.split('\n')
  const first = lines.findIndex((line) => !/^(--[\x20-\x7E]*)?$/.test(line))
  return first === -1 ? '' : lines.slice(first).join('\n')
}

/** Keys inside the parentheses of the one `SET (...)` or `RESET (...)` in a body. */
function keys(sql: string): string[] {
  return /(?:SET|RESET) \(([^)]*)\)/
    .exec(sql)![1]
    .split(',')
    .map((p) => p.split('=')[0].trim())
    .sort()
}

describe('SMI-7348 body splitter (known positives and negatives)', () => {
  const file = `-- header line\n-- another /* inert inside a line comment\n\n${MIGRATION_BODY}`

  it('returns exactly the body after a header of -- and blank lines', () => {
    expect(body(file)).toBe(MIGRATION_BODY)
  })
  it('a dangling /* after COMMIT changes the body', () => {
    expect(body(`${file}/*\n`)).not.toBe(MIGRATION_BODY)
  })
  it('a block comment in the header starts the body early', () => {
    expect(body(`/* x */\n${file}`)).not.toBe(MIGRATION_BODY)
  })
  it('a NUL byte inside a header comment line starts the body there', () => {
    expect(body(file.replace('-- header line', `-- header${String.fromCharCode(0)}line`))).not.toBe(
      MIGRATION_BODY
    )
  })
  it('an invalid UTF-8 byte (decoded as U+FFFD) inside a header comment line starts the body there', () => {
    const decoded = new TextDecoder('utf-8').decode(Buffer.from([0x2d, 0x2d, 0x20, 0xff]))
    expect(body(`${decoded}\n${file}`)).not.toBe(MIGRATION_BODY)
  })
  it('a BOM before the header makes the whole file the body', () => {
    expect(body(`${String.fromCharCode(0xfeff)}${file}`)).not.toBe(MIGRATION_BODY)
  })
})

describeDecrypted([MIGRATION, ROLLBACK], 'SMI-7348 skills autovacuum thresholds', () => {
  it('the migration body is exactly BEGIN, both timeouts, the one SET on public.skills, COMMIT', () => {
    expect(body(readDecrypted(MIGRATION) as string)).toBe(MIGRATION_BODY)
  })

  it('the rollback body is exactly BEGIN, both timeouts, the one RESET on public.skills, COMMIT', () => {
    expect(body(readDecrypted(ROLLBACK) as string)).toBe(ROLLBACK_BODY)
  })

  it('the rollback resets exactly the keys the migration sets', () => {
    expect(keys(ROLLBACK_BODY.replace(/\s+/g, ' '))).toEqual(
      keys(MIGRATION_BODY.replace(/\s+/g, ' '))
    )
  })
})
