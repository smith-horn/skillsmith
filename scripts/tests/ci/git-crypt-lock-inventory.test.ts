/**
 * SMI-7298 (Wave 2): the readers converted to scripts/tests/lib/git-crypt-lock.ts stay converted.
 *
 * Each listed file must import the guard (directly or through migration-text-guards, parity-utils
 * or its own test-helpers), and its count of direct readFileSync/readFile calls may only fall.
 * Reverting a read to a raw one raises the count and fails here. This covers the known readers
 * only; a new reader elsewhere is the Wave 3 runtime tripwire's job (ADR-186 section 5).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { REPO_ROOT } from './git-crypt-lane.helpers'

// [file, ceiling on direct reads]. Lower a ceiling when a read goes away; never raise one.
const CONVERTED: Array<[string, number]> = [
  ['scripts/tests/category-browse-rank-migration.test.ts', 0],
  ['scripts/tests/indexer/backfill-autochain-resume-cron-parity.test.ts', 1],
  ['scripts/tests/indexer/backfill-autochain-runbook-sections.test.ts', 3],
  ['scripts/tests/indexer/backfill-defer-wiring.test.ts', 0],
  ['scripts/tests/indexer/batch-upsert-waf-bisect.test.ts', 0],
  ['scripts/tests/indexer/batch-upsert-waf-classifier.test.ts', 0],
  ['scripts/tests/indexer/batch-upsert-waf-lookup-pages.test.ts', 0],
  ['scripts/tests/indexer/compatibility-map.test.ts', 0],
  ['scripts/tests/indexer/parity-utils.ts', 5],
  ['scripts/tests/indexer/parity.test.ts', 17],
  ['scripts/tests/indexer/discovery-stale-errors-partial.test.ts', 0],
  ['scripts/tests/indexer/quarantine-returning-twin-parity.test.ts', 0],
  ['scripts/tests/indexer/quarantine.returning.test.ts', 0],
  ['scripts/tests/indexer/recheck.deferrals.test.ts', 0],
  ['scripts/tests/indexer/skill-processor.security.typosquat-exemption.test.ts', 0],
  ['scripts/tests/indexer/smi7325-prod-plan-check.test.ts', 0],
  ['scripts/tests/indexer/smi5879-census.heartbeat.test.ts', 0],
  ['scripts/tests/indexer/stale-reconciliation-boundary.test.ts', 0],
  ['scripts/tests/indexer/typosquat-reference.paging.test.ts', 0],
  ['scripts/tests/indexer/typosquat-reference.twin-parity.test.ts', 0],
  ['scripts/tests/private-registry-audit-trigger.static.test.ts', 1],
  ['scripts/tests/private-registry-audit-trigger.test-helpers.ts', 0],
  ['scripts/tests/private-registry-rls.test.ts', 0],
  ['scripts/tests/purge-schedule-dedup.test-helpers.ts', 0],
  ['scripts/tests/purge-schedule-dedup.test.ts', 1],
  ['scripts/tests/rbac-tools.meta-permission-migration.test.ts', 1],
  ['scripts/tests/search-metrics-analytics-rls.test.ts', 1],
  ['scripts/tests/recheck-live-last-seen-index-migration.test.ts', 3],
  ['scripts/tests/search-skills-tiered-migration.test.ts', 0],
  ['scripts/tests/supabase/backfill-autochain-markers.structural.test.ts', 2],
  ['scripts/tests/supabase/backfill-autochain-resume.structural.test.ts', 1],
  ['scripts/tests/supabase/backfill-autochain-silent-stop.structural.test.ts', 3],
  ['scripts/tests/supabase/cron-fn-grants.structural.test.ts', 0],
  ['scripts/tests/supabase/private-registry-audit-attempt.structural.test.ts', 1],
  ['scripts/tests/supabase/private-registry-content-release.structural.test.ts', 0],
  ['scripts/tests/supabase/registry-audit-volume-monitor.structural.test.ts', 2],
  ['scripts/tests/supabase/skills-refresh-metadata-pg-cron.structural.test.ts', 2],
  ['scripts/tests/supabase/vacuum-overdue-monitor.structural.test.ts', 0],
]
// A real import line (not a comment or a string) of the guard, directly or through its wrappers.
const GUARD =
  /^import[^\n]*\bfrom '(?:\.\/|\.\.\/)+(?:lib\/git-crypt-lock|lib\/migration-text-guards|indexer\/parity-utils|parity-utils|[\w./-]*test-helpers)(?:\.ts)?'/m
// Direct reads, including a namespace call such as fs.readFileSync( .
const RAW = /\breadFileSync\s*\(|\breadFile\s*\(/g
// An aliased, namespace or default import of fs would let a read escape RAW, so none is allowed.
const ALIASED =
  /\breadFile(?:Sync)?\s+as\s+\w+|import\s+(?:\*\s+as\s+\w+|\w+)\s+from\s+'(?:node:)?fs(?:\/promises)?'/

// Files whose guarded suite must stay guarded: a describe.skip in its place keeps the import and
// the read count, and silently drops every encrypted-content test on a decrypted tree.
const MUST_CALL: Array<[string, RegExp]> = [
  ['scripts/tests/recheck-live-last-seen-index-migration.test.ts', /\bdescribeDecrypted\(\s*MIG,/],
  [
    'scripts/tests/indexer/recheck.deferrals.test.ts',
    /\bdescribeDecrypted\(\s*MIGRATION,\s*'recheck_pass1_page cursor and the migration text pins'/,
  ],
  [
    'scripts/tests/indexer/recheck.deferrals.test.ts',
    /\bdescribeDecrypted\(\s*MIGRATION,\s*'the migration implements that transition'/,
  ],
  [
    'scripts/tests/indexer/smi7325-prod-plan-check.test.ts',
    /\bdescribeDecrypted\(\s*MIGRATION,\s*'prod plan check: planned bodies equal the migration function bodies'/,
  ],
  [
    'scripts/tests/indexer/quarantine.returning.test.ts',
    /\bdescribeDecrypted\(\s*MIGRATION,\s*'quarantine_skills_returning migration text/,
  ],
  [
    'scripts/tests/indexer/quarantine-returning-twin-parity.test.ts',
    /\bdescribeDecrypted\(\s*\[DENO, NODE\],/,
  ],
  [
    'scripts/tests/indexer/discovery-stale-errors-partial.test.ts',
    /\bdescribeDecrypted\(\s*DENO_DISCOVERY,/,
  ],
]

// Only the suites that read an encrypted path may be guarded. A plaintext pin put under describeDecrypted
// silently stops running on a lane that is locked by design, so the number of guarded suites per file is exact.
// Adding a LEGITIMATE guarded suite turns this red by design: raise that file's number here and add a MUST_CALL
// row for the new suite. Calls are counted from the syntax tree. Limit: moving a plaintext `it` INTO an existing
// guarded suite leaves the count unchanged; the per-suite MUST_CALL titles are the backstop for that.
const GUARDED_SUITES: Array<[string, number]> = [
  ['scripts/tests/indexer/recheck.deferrals.test.ts', 2],
  ['scripts/tests/indexer/smi7325-prod-plan-check.test.ts', 1],
  ['scripts/tests/indexer/discovery-stale-errors-partial.test.ts', 1],
]

// Counted from the syntax tree, not the text: comments and string literals can't add or hide a call (a text
// comment-stripper ate a real call after a string holding `//` or `/*`; governance on 8499d86a0).
const guardedCalls = (src: string): number => {
  const sf = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true)
  let n = 0
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'describeDecrypted'
    )
      n++
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return n
}

describe('converted git-crypt readers', () => {
  it.each(GUARDED_SUITES)(
    '%s guards exactly %i suite(s), the ones that read encrypted paths',
    (file, n) => {
      expect(guardedCalls(readFileSync(join(REPO_ROOT, file), 'utf8'))).toBe(n)
    }
  )

  it.each(CONVERTED)('%s imports the guard and adds no raw read', (file, ceiling) => {
    const text = readFileSync(join(REPO_ROOT, file), 'utf8')
    expect(GUARD.test(text)).toBe(true)
    expect(text).not.toMatch(ALIASED)
    expect((text.match(RAW) ?? []).length).toBeLessThanOrEqual(ceiling)
  })

  it.each(MUST_CALL)('%s keeps its guarded suite', (file, call) => {
    const text = readFileSync(join(REPO_ROOT, file), 'utf8')
    expect(text).toMatch(call)
    expect(text).not.toMatch(/\bdescribe\.skip\(/)
  })

  it('CONTROL: each pattern matches what it must and refuses what it must not', () => {
    expect("readFileSync('supabase/migrations/x.sql', 'utf8')".match(RAW)?.length).toBe(1)
    expect("fs.readFileSync('x', 'utf8')".match(RAW)?.length).toBe(1)
    expect(GUARD.test("import { readDecrypted } from './lib/git-crypt-lock.ts'")).toBe(true)
    expect(GUARD.test("// from '../lib/git-crypt-lock'")).toBe(false)
    expect(GUARD.test('const s = "import x from \'../lib/git-crypt-lock\'"')).toBe(false)
    expect("import { readFileSync as loadText } from 'node:fs'").toMatch(ALIASED)
    expect("import * as fs from 'node:fs'").toMatch(ALIASED)
    expect("import fs from 'fs'").toMatch(ALIASED)
    expect("import { readdirSync, readFileSync } from 'node:fs'").not.toMatch(ALIASED)
  })
})
