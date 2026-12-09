/**
 * @fileoverview SMI-7304 — direct tests for `splitStatements` (SMI-6680 F2).
 *
 * Every migration-text tripwire splits SQL into statements before matching, so a `;` that the
 * splitter mistakes for a delimiter can cut a statement in two and hide its second half: SMI-6680
 * F2 measured `ADD COLUMN note TEXT DEFAULT 'a;b', DROP COLUMN metadata` producing zero hits under
 * a raw `split(';')`. The splitter is shared by several suites but had no tests of its own.
 */

import { describe, expect, it } from 'vitest'
import { splitStatements, stripComments } from './sql-statement-guards.ts'

describe('splitStatements splits on top-level ; only (SMI-7304, SMI-6680 F2)', () => {
  it.each([
    ['a string literal', "SELECT 'x;y'; SELECT 2;", ["SELECT 'x;y'", ' SELECT 2']],
    ['an escape string', "SELECT E'x\\';y'; SELECT 2;", ["SELECT E'x\\';y'", ' SELECT 2']],
    ['a quoted identifier', 'SELECT "we;ird"; SELECT 2;', ['SELECT "we;ird"', ' SELECT 2']],
    [
      'a dollar-quoted body',
      'CREATE FUNCTION f() RETURNS void AS $$ BEGIN PERFORM 1; END $$ LANGUAGE plpgsql; SELECT 2;',
      [
        'CREATE FUNCTION f() RETURNS void AS $$ BEGIN PERFORM 1; END $$ LANGUAGE plpgsql',
        ' SELECT 2',
      ],
    ],
    [
      'a tagged dollar-quoted body',
      'DO $fn$ BEGIN PERFORM 1; END $fn$; SELECT 2;',
      ['DO $fn$ BEGIN PERFORM 1; END $fn$', ' SELECT 2'],
    ],
  ])('keeps a ; inside %s within its statement', (_label, sql, expected) => {
    expect(splitStatements(sql)).toEqual(expected)
  })

  it("keeps F2's reproduction as one statement, so DROP COLUMN stays with its ALTER TABLE", () => {
    const sql =
      "ALTER TABLE public.audit_logs ADD COLUMN note TEXT DEFAULT 'a;b', DROP COLUMN metadata;"
    const statements = splitStatements(stripComments(sql))
    expect(statements).toHaveLength(1)
    expect(statements[0]).toMatch(/^ALTER TABLE public\.audit_logs[\s\S]*DROP COLUMN metadata$/)
  })

  it('treats $ inside an identifier as part of it, not as a dollar-quote opener', () => {
    // Review round 1: `t$q$` is an identifier (Postgres allows `$` after the first character), so
    // it must not open a `$q$` body that swallows the GRANT and every statement up to `u$q$`.
    const sql =
      'CREATE TABLE t$q$ (i INT); GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO anon; ' +
      'CREATE TABLE u$q$ (i INT);'
    expect(splitStatements(sql)).toEqual([
      'CREATE TABLE t$q$ (i INT)',
      ' GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO anon',
      ' CREATE TABLE u$q$ (i INT)',
    ])
    // A real dollar body after whitespace still opens.
    expect(splitStatements('DO $q$ BEGIN PERFORM 1; END $q$; SELECT 2;')).toHaveLength(2)
  })

  it('drops empty statements and keeps a trailing unterminated one', () => {
    expect(splitStatements(';; SELECT 1;;\n SELECT 2')).toEqual([' SELECT 1', '\n SELECT 2'])
  })
})
