#!/usr/bin/env node
// assert-nonroot-lane-skips.mjs -- SMI-7298 (Change 5). The host
// post-merge-verify lane runs vitest as a non-root uid and sets
// SKILLSMITH_NONROOT_LANE=1, which lets exactly two root-only harness checks in
// scripts/tests/_lib/probe-path.test.ts skip. This reads vitest's JSON report
// and fails closed unless the probe-path file's skipped tests are exactly those
// two, so the opt-out can never quietly spread to another test.
//
// Usage: node scripts/ci/assert-nonroot-lane-skips.mjs <vitest-json-report>
// Exit 0 when the skip set is exact, 1 otherwise (each reason on stderr).

import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const PROBE_PATH_SUFFIX = 'scripts/tests/_lib/probe-path.test.ts'

// The status vitest 4.1.11 writes for a ctx.skip() test, measured from a
// genuinely non-root run (scripts/tests/fixtures/nonroot-lane/vitest-probe-path.json).
export const SKIP_STATUS = 'skipped'

export const REQUIRED_SKIPS = Object.freeze([
  'harness assumption: this process runs as root (SMI-6771) process.getuid() is 0, or this file documents why not',
  'harness assumption: this process runs as root (SMI-6771) uid 65534 (nobody) is resolvable for the dropped-privilege spawn above',
])

/**
 * @param {unknown} report parsed vitest JSON report
 * @returns {string[]} problems; empty means the skip set is exact
 */
export function checkReport(report) {
  if (report === null || typeof report !== 'object' || !Array.isArray(report.testResults)) {
    return ['report has no testResults array']
  }
  const matches = report.testResults.filter(
    (r) => r !== null && typeof r === 'object' && String(r.name ?? '').endsWith(PROBE_PATH_SUFFIX)
  )
  if (matches.length !== 1) {
    const names = matches.map((r) => String(r.name)).join(', ') || '(none)'
    return [`expected exactly one ${PROBE_PATH_SUFFIX} entry, matched ${matches.length}: ${names}`]
  }
  const assertions = Array.isArray(matches[0].assertionResults) ? matches[0].assertionResults : []
  if (assertions.length === 0) {
    return [`${PROBE_PATH_SUFFIX} has zero assertionResults`]
  }
  const skipped = new Set(
    assertions.filter((a) => a && a.status === SKIP_STATUS).map((a) => String(a.fullName))
  )
  const required = new Set(REQUIRED_SKIPS)
  const problems = []
  for (const name of skipped) {
    if (!required.has(name)) problems.push(`unexpected skipped test: ${name}`)
  }
  for (const name of required) {
    if (!skipped.has(name)) problems.push(`required skip missing: ${name}`)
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
  const problems = checkReport(report)
  if (problems.length > 0) {
    for (const p of problems) process.stderr.write(`[nonroot-lane-skips] FAIL: ${p}\n`)
    return 1
  }
  process.stdout.write(
    `[nonroot-lane-skips] OK: exactly the ${REQUIRED_SKIPS.length} declared harness checks skipped\n`
  )
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(main(process.argv))
}
