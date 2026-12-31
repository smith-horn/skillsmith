#!/usr/bin/env node
/**
 * SMI-7372 D9 (Wave 1, step 2): prove the .gitleaks.toml org-credential rule against the real
 * gitleaks binary, with the shared case table (scripts/ci/org-credential-case-table.mjs) written to
 * a temp directory as random-body fixture files. Asserts that exactly the expected files are
 * reported under `skillsmith-org-credential`, that the live-key control is reported under
 * `skillsmith-api-key`, and that `--redact` kept every key out of the report and the output.
 *
 * Usage: node scripts/ci/verify-gitleaks-fixtures.mjs   (gitleaks must be on PATH)
 * Failure output names cases and rules only, never a key value.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildCaseTable } from './org-credential-case-table.mjs'

const ORG_RULE = 'skillsmith-org-credential'
const LIVE_RULE = 'skillsmith-api-key'
const CONFIG = join(fileURLToPath(import.meta.url), '..', '..', '..', '.gitleaks.toml')

/**
 * Pure verdict over a gitleaks JSON report. Returns a list of problems (empty means pass).
 * @param {Array<{RuleID: string, File: string, Secret?: string, Match?: string}>} report
 * @param {Array<{name: string, org: boolean, live?: boolean}>} cases
 * @param {string} output combined stdout and stderr of the gitleaks run
 * @param {string[]} secrets the key values that must never appear in report or output
 */
export function verifyReport(report, cases, output, secrets) {
  const problems = []
  const flagged = (rule) =>
    new Set(report.filter((r) => r.RuleID === rule).map((r) => basename(r.File)))
  const org = flagged(ORG_RULE)
  const live = flagged(LIVE_RULE)
  for (const c of cases) {
    const file = `${c.name}.txt`
    if (c.org && !org.has(file)) problems.push(`${c.name}: expected ${ORG_RULE}, not reported`)
    if (!c.org && org.has(file))
      problems.push(`${c.name}: reported under ${ORG_RULE}, expected not`)
    if (c.live && !live.has(file))
      problems.push(`${c.name}: expected ${LIVE_RULE} control, not reported`)
  }
  const known = new Set(cases.map((c) => `${c.name}.txt`))
  for (const f of org) if (!known.has(f)) problems.push(`unexpected file under ${ORG_RULE}`)
  if (org.size === 0) problems.push(`${ORG_RULE} reported nothing: the rule or the run is broken`)
  for (const r of report) {
    if (r.Secret !== 'REDACTED' || r.Match !== 'REDACTED')
      problems.push(`${r.RuleID}: report not redacted`)
  }
  if (secrets.some((s) => output.includes(s) || JSON.stringify(report).includes(s))) {
    problems.push('a key value appeared in gitleaks output or report: --redact is not effective')
  }
  return problems
}

function main() {
  const base = process.env.RUNNER_TEMP || tmpdir()
  mkdirSync(base, { recursive: true })
  // `glk-` has to avoid every allowlisted path word in .gitleaks.toml (fixtures, tests/, scripts/).
  const dir = mkdtempSync(join(base, 'glk-'))
  try {
    const cases = buildCaseTable()
    const input = join(dir, 'input')
    mkdirSync(input)
    for (const c of cases) writeFileSync(join(input, `${c.name}.txt`), `${c.text}\n`)
    const reportPath = join(dir, 'report.json')
    const version = spawnSync('gitleaks', ['version'], { encoding: 'utf8' })
    console.log(`[verify-gitleaks-fixtures] gitleaks ${String(version.stdout).trim()}`)
    const run = spawnSync(
      'gitleaks',
      [
        'detect',
        '--no-git',
        '--no-banner',
        '--source',
        input,
        '--config',
        CONFIG,
        '--report-format',
        'json',
        '--report-path',
        reportPath,
        '--redact',
      ],
      { encoding: 'utf8' }
    )
    if (run.error || (run.status !== 0 && run.status !== 1)) {
      console.error(`[verify-gitleaks-fixtures] gitleaks did not run (status ${run.status})`)
      process.exit(2)
    }
    const report = JSON.parse(readFileSync(reportPath, 'utf8') || '[]')
    const secrets = cases.filter((c) => c.org || c.live).map((c) => c.text.slice('KEY='.length))
    const problems = verifyReport(report, cases, `${run.stdout}${run.stderr}`, secrets)
    if (problems.length > 0) {
      console.error('[verify-gitleaks-fixtures] FAILED:')
      for (const p of problems) console.error(`  - ${p}`)
      process.exit(1)
    }
    console.log(`[verify-gitleaks-fixtures] OK: ${cases.length} cases, ${report.length} finding(s)`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
