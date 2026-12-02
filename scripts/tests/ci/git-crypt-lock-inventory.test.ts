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
  ['scripts/tests/indexer/skill-processor.security.typosquat-exemption.test.ts', 0],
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
  ['scripts/tests/search-skills-tiered-migration.test.ts', 0],
  ['scripts/tests/supabase/backfill-autochain-markers.structural.test.ts', 2],
  ['scripts/tests/supabase/backfill-autochain-resume.structural.test.ts', 1],
  ['scripts/tests/supabase/backfill-autochain-silent-stop.structural.test.ts', 3],
  ['scripts/tests/supabase/cron-fn-grants.structural.test.ts', 0],
  ['scripts/tests/supabase/private-registry-audit-attempt.structural.test.ts', 1],
  ['scripts/tests/supabase/private-registry-content-release.structural.test.ts', 0],
  ['scripts/tests/supabase/registry-audit-volume-monitor.structural.test.ts', 2],
  ['scripts/tests/supabase/skills-refresh-metadata-pg-cron.structural.test.ts', 2],
]
const GUARD =
  "from '(?:\\./|\\.\\./)+(?:lib/git-crypt-lock|lib/migration-text-guards|indexer/parity-utils|parity-utils|[\\w./-]*test-helpers)(?:\\.ts)?'"
const RAW = /\breadFileSync\s*\(|\breadFile\s*\(/g

describe('converted git-crypt readers', () => {
  it.each(CONVERTED)('%s imports the guard and adds no raw read', (file, ceiling) => {
    const text = readFileSync(join(REPO_ROOT, file), 'utf8')
    expect(new RegExp(GUARD).test(text)).toBe(true)
    expect((text.match(RAW) ?? []).length).toBeLessThanOrEqual(ceiling)
  })

  it('CONTROL: the raw-read pattern counts a readFileSync call and the guard pattern a guard import', () => {
    expect("readFileSync('supabase/migrations/x.sql', 'utf8')".match(RAW)?.length).toBe(1)
    expect(new RegExp(GUARD).test("import { readDecrypted } from './lib/git-crypt-lock.ts'")).toBe(
      true
    )
  })
})
