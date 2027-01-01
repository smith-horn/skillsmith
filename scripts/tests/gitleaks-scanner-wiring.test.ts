/**
 * SMI-7372 D2/D3/D8: the CI fixture verdict (verifyReport), the real-gitleaks run when the binary
 * is available, the --redact flag on every gitleaks invocation, and the canary wiring in the three
 * build-to-deploy paths. The real-gitleaks run is also a CI step (ci.yml secret-scan job), which
 * is where it always executes; here it runs only where a gitleaks binary is on PATH.
 */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildCaseTable, caseSecret } from '../ci/org-credential-case-table.mjs'
import { verifyReport } from '../ci/verify-gitleaks-fixtures.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

/**
 * Is `set -e` in force at workflow line `s`? Walks back to the scan's own literal `run: |` block
 * (a folded `run: >` joins its lines into one command, and a `- ` list item is a step boundary),
 * then replays that block: `set -e…` turns errexit on, `set +e…` turns it off, and heredoc bodies
 * are skipped because they are data, not commands.
 */
function errexitAtScan(lines: string[], s: number): { ok: boolean; why: string } {
  let r = s - 1
  while (r >= 0 && !/^\s*run:\s*\|/.test(lines[r]) && !/^\s*-\s/.test(lines[r])) r -= 1
  if (r < 0 || !/^\s*run:\s*\|/.test(lines[r])) return { ok: false, why: 'no literal run block' }
  let errexit = false
  let heredoc: string | null = null
  for (const l of lines.slice(r + 1, s)) {
    if (heredoc) {
      if (l.trim() === heredoc) heredoc = null
      continue
    }
    if (/^\s*set\s+-[a-z]*e/.test(l)) errexit = true
    if (/^\s*set\s+\+[a-z]*e/.test(l)) errexit = false
    const h = l.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/)
    if (h) heredoc = h[1]
  }
  return { ok: errexit, why: errexit ? 'errexit' : 'no errexit in force' }
}
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')
const ORG = 'skillsmith-org-credential'

function goodReport(cases: ReturnType<typeof buildCaseTable>) {
  const hit = (rule: string, name: string) => ({
    RuleID: rule,
    File: `/tmp/glk-x/input/${name}.txt`,
    Secret: 'REDACTED',
    Match: 'REDACTED',
  })
  return cases.flatMap((c) => [
    ...(c.org ? [hit(ORG, c.name)] : []),
    ...(c.live ? [hit('skillsmith-api-key', c.name)] : []),
  ])
}

describe('verifyReport (the CI fixture verdict)', () => {
  const cases = buildCaseTable()
  const secrets = cases.filter((c) => c.org || c.live).map(caseSecret)
  it('passes the exact expected report (positive control)', () => {
    expect(verifyReport(goodReport(cases), cases, 'clean output', secrets)).toEqual([])
  })
  it('fails when an expected org case is not reported (rule deleted or floor raised)', () => {
    const report = goodReport(cases).filter((r) => !r.File.includes('issued-43'))
    expect(verifyReport(report, cases, '', secrets).join('\n')).toContain('issued-43: expected')
    expect(verifyReport([], cases, '', secrets).join('\n')).toContain('reported nothing')
  })
  it('fails when a negative case is reported under the org rule', () => {
    const extra = {
      RuleID: ORG,
      File: '/t/short-body-identifier.txt',
      Secret: 'REDACTED',
      Match: 'REDACTED',
    }
    expect(verifyReport([...goodReport(cases), extra], cases, '', secrets).join('\n')).toContain(
      'short-body-identifier: reported under'
    )
  })
  it('fails when the org rule reports a file outside the case table', () => {
    const stray = { RuleID: ORG, File: '/t/not-a-case.txt', Secret: 'REDACTED', Match: 'REDACTED' }
    expect(verifyReport([...goodReport(cases), stray], cases, '', secrets).join('\n')).toContain(
      'unexpected file'
    )
  })
  it('fails when the live-key control is missing (engine not running that rule)', () => {
    const report = goodReport(cases).filter((r) => r.RuleID !== 'skillsmith-api-key')
    expect(verifyReport(report, cases, '', secrets).join('\n')).toContain('live-key: expected')
  })
  it('fails when the report or the output carries a key (--redact dropped)', () => {
    const unredacted = goodReport(cases).map((r) => ({ ...r, Secret: secrets[0] }))
    expect(verifyReport(unredacted, cases, '', secrets).join('\n')).toContain('not redacted')
    expect(
      verifyReport(goodReport(cases), cases, `leak ${secrets[0]}`, secrets).join('\n')
    ).toContain('--redact')
  })
  it('catches a leak of a glued key in the form gitleaks captures (without the leading letter)', () => {
    const glued = cases.find((c) => c.name === 'letter-glued-key')!
    const bare = glued.text.slice('KEY=x'.length)
    expect(bare.startsWith('sk_org_')).toBe(true)
    // Positive control: a clean run reports nothing for the same inputs.
    expect(verifyReport(goodReport(cases), cases, 'clean output', secrets)).toEqual([])
    expect(verifyReport(goodReport(cases), cases, `leak ${bare}`, secrets).join('\n')).toContain(
      '--redact'
    )
  })
})

const hasGitleaks = spawnSync('gitleaks', ['version']).status === 0
describe('real gitleaks over the case table', () => {
  it.skipIf(!hasGitleaks)('the CI fixture script passes against the repo config', () => {
    const r = spawnSync('node', [join(ROOT, 'scripts/ci/verify-gitleaks-fixtures.mjs')], {
      encoding: 'utf8',
    })
    expect({ status: r.status, out: r.stdout + r.stderr }).toEqual({
      status: 0,
      out: expect.stringContaining('OK: 12 cases'),
    })
  })
})

describe('D8: --redact on every gitleaks invocation', () => {
  const files = [
    '.husky/pre-commit',
    '.github/workflows/ci.yml',
    '.github/workflows/docs-only.yml',
    'scripts/lib/mirror-mcp-server-gates.sh',
  ]
  it('finds the invocations (positive) and each carries --redact', () => {
    let total = 0
    for (const f of files) {
      const lines = read(f)
        .split('\n')
        .filter(
          (l) =>
            /^\s*(if (! )?)?gitleaks (detect|protect)\b/.test(l) ||
            /^\s*gitleaks (detect|protect)/.test(l)
        )
      total += lines.length
      expect(lines.length, f).toBeGreaterThan(0)
      for (const l of lines)
        expect({
          f,
          redact:
            /--redact\b/.test(stripComment(l)) || /--redact\b/.test(stripComment(joined(f, l))),
        }).toEqual({
          f,
          redact: true,
        })
    }
    expect(total).toBe(7)
  })
  // A trailing shell or YAML comment can't carry the flag: `--verbose # --redact` passes it 0 times.
  const stripComment = (l: string): string => l.replace(/\s#.*$/, '')
  function joined(f: string, line: string): string {
    // The mirror gate continues the command on the next line with a trailing backslash.
    const all = read(f).split('\n')
    const i = all.indexOf(line)
    return line.trimEnd().endsWith('\\') ? `${line} ${all[i + 1]}` : line
  }
})

describe('D3: canary wiring between vercel build and vercel deploy', () => {
  const CANARY = 'check-website-ssr-key-leak.mjs'
  const STATIC = 'packages/website/.vercel/output/static'
  const isScan = (l: string): boolean =>
    /\bnode\b.*check-website-ssr-key-leak\.mjs/.test(l) && l.includes(STATIC)
  it('staging workflow: both jobs scan the static output after build and before deploy', () => {
    const lines = read('.github/workflows/website-deploy-staging.yml').split('\n')
    const builds = lines.flatMap((l, i) => (/vercel" build\b/.test(l) ? [i] : []))
    const deploys = lines.flatMap((l, i) => (/vercel" deploy\b/.test(l) ? [i] : []))
    const scans = lines.flatMap((l, i) => (isScan(l) ? [i] : []))
    expect([builds.length, deploys.length, scans.length]).toEqual([2, 2, 2])
    for (let k = 0; k < 2; k += 1) {
      expect(builds[k]).toBeLessThan(scans[k])
      expect(scans[k]).toBeLessThan(deploys[k])
      // The step must be able to fail the job: no continue-on-error, no if:, no swallowed status.
      let start = scans[k]
      while (start > 0 && !/^\s*- name:/.test(lines[start])) start -= 1
      let end = scans[k] + 1
      while (end < lines.length && !/^\s*- name:/.test(lines[end])) end += 1
      const step = lines.slice(start, end).join('\n')
      expect(step).toContain('Scan static output')
      expect(step).not.toMatch(/continue-on-error|^\s*if:/m)
      expect(lines[scans[k]]).not.toMatch(/\|\||&&|;/)
    }
  })
  it('preview workflow: scan sits inside the run block between build and deploy; paths filter updated', () => {
    const text = read('.github/workflows/website-preview-pr.yml')
    const lines = text.split('\n')
    const b = lines.findIndex((l) => /vercel" build\b/.test(l))
    const s = lines.findIndex((l) => isScan(l))
    const d = lines.findIndex((l) => /vercel" deploy\b/.test(l))
    expect(b).toBeGreaterThan(-1)
    expect(b).toBeLessThan(s)
    expect(s).toBeLessThan(d)
    // Inside a `set -e` block, a failing scan stops before deploy, unless its status is swallowed.
    expect(errexitAtScan(lines, s)).toEqual({ ok: true, why: 'errexit' })
    expect(lines[s]).not.toMatch(/\|\||&&|;/)
    expect(text).toContain("- 'scripts/check-website-ssr-key-leak.mjs'")
    expect(text).toContain("- '.github/workflows/website-preview-pr.yml'")
    // The staging push filter is left alone (a canary-only change must not deploy staging).
    // Positive control: the same slice really is the paths filter.
    const head = read('.github/workflows/website-deploy-staging.yml')
      .split('\n')
      .slice(0, 30)
      .join('\n')
    expect(head).toContain("- 'packages/website/**'")
    expect(head).not.toContain(CANARY)
  })
})
