/**
 * SMI-7142 (plan change 1e): the pg_cron resume job and the workflow's GitHub `schedule` fallback must
 * run on the SAME cron line. Two places state it -- the migration's `cron.schedule(...)` literal and
 * `on.schedule[0].cron` in .github/workflows/indexer-backfill-autochain.yml -- and
 * backfill-busy-window.test.ts proves the YAML line places two ticks inside every open window, so the
 * migration must not drift from it.
 *
 * THE LOCK CONTRACT IS THE SHARED ONE (SMI-7298, owner decision 1). The migration is read through
 * lib/git-crypt-lock.ts: decrypted -> the suite runs; ciphertext AND the lock declared
 * (SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=1, written only by the lane scripts) -> the suite is skipped
 * with the reason in its title; ciphertext and NOT declared -> it throws, so a failed unlock can
 * never read as green. Before SMI-7298 this suite never skipped whatever the variable said; that
 * was the one outlier among the readers and is retired. A locked-by-design lane (post-merge-verify,
 * validate-publish-verify) gives up this comparison; the unlocked PR matrix is its authority. The
 * 'lock contract' suite below runs in every lane and pins both arms against a ciphertext fixture.
 *
 * Every predicate is paired with a known-negative run through the same code path.
 */
import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { stripComments } from '../lib/sql-statement-guards.ts'
import { describeDecrypted, readDecrypted } from '../lib/git-crypt-lock.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const MIGRATION = join(
  ROOT,
  'supabase',
  'migrations',
  '20261017000000_backfill_autochain_resume_pg_cron.sql'
)
const WORKFLOW = join(ROOT, '.github', 'workflows', 'indexer-backfill-autochain.yml')
const JOB = 'backfill-autochain-resume'
const COMMAND = 'SELECT public.invoke_backfill_autochain_resume()'
// Fixture bytes only (a ciphertext stand-in for the lock-contract suite); detection is the guard's.
const GIT_CRYPT_MAGIC = Buffer.from([0x00, 0x47, 0x49, 0x54, 0x43, 0x52, 0x59, 0x50, 0x54])
const DECLARATION = 'SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED'

/** The migration's text; only called inside describeDecrypted, so it is never ciphertext here. */
function loadMigration(): string {
  expect(existsSync(MIGRATION), `migration missing: ${MIGRATION}`).toBe(true)
  const sql = readDecrypted(MIGRATION)
  if (sql === null) throw new Error('unreachable: describeDecrypted skips a declared lock')
  return sql
}

/** The `schedule` entries of the shipped workflow. */
function workflowCrons(): string[] {
  const doc = parseYaml(readFileSync(WORKFLOW, 'utf8')) as {
    on?: { schedule?: Array<{ cron?: unknown }> }
  }
  const schedule = doc.on?.schedule
  expect(Array.isArray(schedule), 'the workflow has no on.schedule').toBe(true)
  return schedule!.map((s) => {
    expect(typeof s.cron, 'a schedule entry has no cron string').toBe('string')
    return s.cron as string
  })
}

/** Every `cron.schedule('<job>', '<literal>', ...)` for `job`, comments removed first. */
function scheduledLiterals(sql: string, job: string): string[] {
  const re = new RegExp(
    `cron\\.schedule\\(\\s*'${job}'\\s*,\\s*'([^']*)'\\s*,\\s*\\$\\$([^$]*)\\$\\$`,
    'g'
  )
  return [...stripComments(sql).matchAll(re)].map((m) => `${m[1]}\t${m[2]}`)
}

/** Every daily single-quoted cron literal in the SQL (the schedule and the smoke's comparison). */
function dailyCronLiterals(sql: string): string[] {
  return [...stripComments(sql).matchAll(/'([0-9,]+ [0-9,]+ \* \* \*)'/g)].map((m) => m[1])
}

describeDecrypted(
  MIGRATION,
  'SMI-7142 -- the pg_cron resume schedule equals the workflow schedule',
  () => {
    it('the migration schedules the resume job on exactly the workflow cron line', () => {
      const crons = workflowCrons()
      expect(
        crons,
        'exactly one workflow schedule entry, so "the" cron line is unambiguous'
      ).toHaveLength(1)
      const found = scheduledLiterals(loadMigration(), JOB)
      expect(found, `exactly one cron.schedule for ${JOB}`).toHaveLength(1)
      const [literal, command] = found[0].split('\t')
      expect(literal, `migration cron ${literal} !== workflow cron ${crons[0]}`).toBe(crons[0])
      expect(command).toBe(COMMAND)
    })

    it("every daily cron literal in the migration, including the smoke block's, is the workflow line", () => {
      const [cron] = workflowCrons()
      const literals = dailyCronLiterals(loadMigration())
      // non-vacuity: the schedule call and the smoke comparison are both daily literals
      expect(literals.length).toBeGreaterThanOrEqual(2)
      expect(literals.filter((l) => l !== cron)).toEqual([])
    })

    it('known-negative: an edited minute list or hour list is detected, and so is a dropped job', () => {
      const [cron] = workflowCrons()
      const sql = loadMigration()
      // Anchored on the call: the header comment quotes the same literal and would take a bare replace.
      const call = /(cron\.schedule\(\s*'backfill-autochain-resume',\s*')([^']*)(')/
      const editedMinutes = sql.replace(
        call,
        (_m, a: string, lit: string, c: string) => a + lit.replace('3,23,43', '3,23,44') + c
      )
      expect(editedMinutes).not.toBe(sql)
      expect(scheduledLiterals(editedMinutes, JOB)[0].split('\t')[0]).not.toBe(cron)
      const editedHours = sql.replace(
        call,
        (_m, a: string, lit: string, c: string) => a + lit.replace('21,22', '21,23') + c
      )
      expect(editedHours).not.toBe(sql)
      expect(scheduledLiterals(editedHours, JOB)[0].split('\t')[0]).not.toBe(cron)
      // the smoke literal drifting alone is caught by the all-literals predicate
      const smokeOnly = sql.replace("IS DISTINCT FROM '3,23,43 ", "IS DISTINCT FROM '3,23,44 ")
      expect(smokeOnly).not.toBe(sql)
      expect(dailyCronLiterals(smokeOnly).filter((l) => l !== cron)).not.toEqual([])
      // a renamed job leaves no literal for the real one
      expect(scheduledLiterals(sql.replaceAll(`'${JOB}'`, "'other-job'"), JOB)).toEqual([])
      // a commented-out schedule is not a schedule
      expect(scheduledLiterals(`-- cron.schedule('${JOB}', '1 1 * * *', $$x$$)`, JOB)).toEqual([])
    })
  }
)

describe('SMI-7142 -- lock contract of the resume cron parity check (SMI-7298)', () => {
  const withFixture = (body: Buffer, declared: string | undefined, fn: (path: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'smi7298-cron-'))
    const previous = process.env[DECLARATION]
    try {
      const path = join(dir, 'migration.sql')
      writeFileSync(path, body)
      if (declared === undefined) delete process.env[DECLARATION]
      else process.env[DECLARATION] = declared
      fn(path)
    } finally {
      if (previous === undefined) delete process.env[DECLARATION]
      else process.env[DECLARATION] = previous
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const cipher = Buffer.concat([GIT_CRYPT_MAGIC, Buffer.from('....binary....')])

  it('ciphertext with the lock DECLARED reads as null (the suite above skips with a reason)', () => {
    withFixture(cipher, '1', (path) => expect(readDecrypted(path)).toBeNull())
    // known-positive control: plaintext passes through untouched
    withFixture(Buffer.from('-- plain'), '1', (path) =>
      expect(readDecrypted(path)).toBe('-- plain')
    )
  })

  it('ciphertext with the lock UNDECLARED throws, so a failed unlock cannot read as a skip', () => {
    withFixture(cipher, undefined, (path) =>
      expect(() => readDecrypted(path)).toThrow(/git-crypt-locked/)
    )
    withFixture(Buffer.from('-- plain'), undefined, (path) =>
      expect(readDecrypted(path)).toBe('-- plain')
    )
  })
})
