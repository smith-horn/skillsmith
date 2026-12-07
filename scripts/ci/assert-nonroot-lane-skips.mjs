#!/usr/bin/env node
// assert-nonroot-lane-skips.mjs -- SMI-7298 (Change 5). The host
// post-merge-verify lane runs vitest as a non-root uid and sets
// SKILLSMITH_NONROOT_LANE=1, which lets exactly two root-only harness checks in
// scripts/tests/_lib/probe-path.test.ts skip. This reads vitest's JSON report
// and fails closed unless that file's result is exactly: every test passed,
// except those two, each skipped once. It is an allowlist of row states, not a
// comparison of skip sets, so an unknown status, a malformed row or a
// look-alike file fails rather than being ignored.
//
// Usage: node scripts/ci/assert-nonroot-lane-skips.mjs <vitest-json-report>
// Run from the repository root: the probe-path entry must be exactly
// <cwd>/scripts/tests/_lib/probe-path.test.ts.
// Exit 0 when the result is exact, 1 otherwise (each reason on stderr).

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const PROBE_PATH = 'scripts/tests/_lib/probe-path.test.ts'

// The statuses vitest 4.1.11 writes, measured from a genuinely non-root run
// (scripts/tests/fixtures/nonroot-lane/vitest-probe-path.json): 'skipped' for
// ctx.skip(), 'passed' for everything else in this file. No other is allowed.
export const SKIP_STATUS = 'skipped'
export const PASS_STATUS = 'passed'

export const REQUIRED_SKIPS = Object.freeze([
  'harness assumption: this process runs as root (SMI-6771) process.getuid() is 0, or this file documents why not',
  'harness assumption: this process runs as root (SMI-6771) uid 65534 (nobody) is resolvable for the dropped-privilege spawn above',
])

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * @param {unknown} report parsed vitest JSON report
 * @param {string} repoRoot the repository root the report's paths are under
 * @returns {string[]} problems; empty means the result is exact
 */
export function checkReport(report, repoRoot) {
  if (!isObject(report) || !Array.isArray(report.testResults)) {
    return ['report has no testResults array']
  }
  const want = resolve(repoRoot, PROBE_PATH)
  const matches = report.testResults.filter((r) => isObject(r) && r.name === want)
  if (matches.length !== 1) {
    return [`expected exactly one ${want} entry, matched ${matches.length}`]
  }
  const rows = matches[0].assertionResults
  if (!Array.isArray(rows) || rows.length === 0) {
    return [`${PROBE_PATH} has zero assertionResults`]
  }
  const required = new Set(REQUIRED_SKIPS)
  const seen = new Map()
  const problems = []
  rows.forEach((a, i) => {
    if (!isObject(a) || typeof a.fullName !== 'string' || typeof a.status !== 'string') {
      problems.push(`assertion ${i} is not an object with string fullName and status`)
      return
    }
    if (a.status === SKIP_STATUS && required.has(a.fullName)) {
      seen.set(a.fullName, (seen.get(a.fullName) ?? 0) + 1)
    } else if (a.status === SKIP_STATUS) {
      problems.push(`unexpected skipped test: ${a.fullName}`)
    } else if (a.status !== PASS_STATUS) {
      problems.push(`unexpected status '${a.status}': ${a.fullName}`)
    } else if (required.has(a.fullName)) {
      problems.push(`required skip missing (it ran): ${a.fullName}`)
    }
  })
  for (const name of REQUIRED_SKIPS) {
    const n = seen.get(name) ?? 0
    if (n === 0) problems.push(`required skip missing: ${name}`)
    else if (n !== 1) problems.push(`required skip appears ${n} times, expected once: ${name}`)
  }
  return problems
}

function main(argv) {
  const file = argv[2]
  if (!file) {
    process.stderr.write(
      '[nonroot-lane-skips] FAIL: usage: assert-nonroot-lane-skips.mjs <report>\n'
    )
    return 1
  }
  let report
  try {
    report = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    process.stderr.write(`[nonroot-lane-skips] FAIL: cannot read ${file}: ${err.message}\n`)
    return 1
  }
  const problems = checkReport(report, process.cwd())
  if (problems.length > 0) {
    for (const p of problems) process.stderr.write(`[nonroot-lane-skips] FAIL: ${p}\n`)
    return 1
  }
  process.stdout.write(
    `[nonroot-lane-skips] OK: exactly the ${REQUIRED_SKIPS.length} declared harness checks skipped; every other test passed\n`
  )
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main(process.argv))
}
