/**
 * SMI-7298 (Change 5): scripts/ci/assert-nonroot-lane-skips.mjs fails the host
 * lane unless exactly the two named probe-path harness checks skipped.
 *
 * The fixture was captured from a genuinely non-root run: vitest as uid 65534
 * in the dev container with SKILLSMITH_NONROOT_LANE=1 (plan Wave 2 Step 1). The
 * schema test pins the fields and skip status the checker depends on, so a
 * vitest upgrade that renames them fails here rather than in CI.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const CHECKER = join(REPO_ROOT, 'scripts', 'ci', 'assert-nonroot-lane-skips.mjs')
const FIXTURE = join(
  REPO_ROOT,
  'scripts',
  'tests',
  'fixtures',
  'nonroot-lane',
  'vitest-probe-path.json'
)

const SKIP_1 =
  'harness assumption: this process runs as root (SMI-6771) process.getuid() is 0, or this file documents why not'
const SKIP_2 =
  'harness assumption: this process runs as root (SMI-6771) uid 65534 (nobody) is resolvable for the dropped-privilege spawn above'
const THIRD = "requirePresence (SMI-6771) 'present' -> true"

type Assertion = { fullName: string; status: string; title: string; ancestorTitles: string[] }
type Entry = { name: string; assertionResults: Assertion[] }
type Report = { testResults: Entry[] }

const scratch = mkdtempSync(join(tmpdir(), 'smi7298-nonroot-skips-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const PROBE_PATH = 'scripts/tests/_lib/probe-path.test.ts'
const PROBE_ABS = join(REPO_ROOT, PROBE_PATH)
const loadRaw = (): Report => JSON.parse(readFileSync(FIXTURE, 'utf8')) as Report
// The fixture was captured at /app; re-root its entry so the checker, which
// requires exactly <cwd>/scripts/tests/_lib/probe-path.test.ts, sees this checkout.
const loadFixture = (): Report => {
  const r = loadRaw()
  for (const e of r.testResults) if (e.name.endsWith(`/${PROBE_PATH}`)) e.name = PROBE_ABS
  return r
}
const probeEntry = (r: Report): Entry => {
  const hits = r.testResults.filter((e) => e.name === PROBE_ABS)
  expect(hits).toHaveLength(1)
  return hits[0]
}

let seq = 0
function runChecker(content: string | null): {
  status: number | null
  stdout: string
  stderr: string
} {
  const args = [CHECKER]
  if (content !== null) {
    const file = join(scratch, `report-${seq++}.json`)
    writeFileSync(file, content)
    args.push(file)
  }
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', cwd: REPO_ROOT })
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}
const runOn = (r: Report) => runChecker(JSON.stringify(r))

describe('fixture schema (captured from a uid-65534 run)', () => {
  it('has the fields the checker reads, and the two declared skips use the measured status', () => {
    const report = loadRaw()
    expect(Array.isArray(report.testResults)).toBe(true)
    const entries = report.testResults.filter((e) => e.name.endsWith(`/${PROBE_PATH}`))
    expect(entries).toHaveLength(1)
    const entry = entries[0]
    expect(typeof entry.name).toBe('string')
    expect(entry.assertionResults.length).toBeGreaterThan(2)
    for (const a of entry.assertionResults) {
      expect(Object.keys(a)).toEqual(
        expect.arrayContaining(['fullName', 'status', 'title', 'ancestorTitles'])
      )
    }
    const skipped = entry.assertionResults.filter((a) => a.status === 'skipped')
    expect(skipped.map((a) => a.fullName).sort()).toEqual([SKIP_1, SKIP_2].sort())
    // Every other test in the file ran and passed under the non-root uid.
    const rest = entry.assertionResults.filter((a) => a.status !== 'skipped')
    expect(rest.every((a) => a.status === 'passed')).toBe(true)
  })
})

describe('assert-nonroot-lane-skips.mjs', () => {
  it('baseline: the captured fixture passes', () => {
    const r = runOn(loadFixture())
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('OK: exactly the 2 declared harness checks skipped')
  })

  it.each(['todo', 'pending', 'skip', 'failed', 'skipped-corrupt'])(
    'a non-required test with status %s fails',
    (status) => {
      const report = loadFixture()
      probeEntry(report).assertionResults.find((a) => a.fullName === THIRD)!.status = status
      const r = runOn(report)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`unexpected status '${status}': ${THIRD}`)
    }
  )

  it('a required test with a corrupted skip status fails', () => {
    const report = loadFixture()
    probeEntry(report).assertionResults.find((a) => a.fullName === SKIP_1)!.status =
      'skipped-corrupt'
    const r = runOn(report)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`required skip missing: ${SKIP_1}`)
  })

  it.each([
    ['a null row', null],
    ['a non-string fullName', { fullName: 42, status: 'passed' }],
    ['a missing status', { fullName: 'x' }],
  ])('%s fails', (_label, row) => {
    const report = loadFixture()
    ;(probeEntry(report).assertionResults as unknown[]).push(row)
    const r = runOn(report)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('is not an object with string fullName and status')
  })

  it('a look-alike path that only ends with the probe-path suffix does not count', () => {
    const report = loadFixture()
    probeEntry(report).name = `/tmp/not-the-probe-${PROBE_PATH}`
    const r = runOn(report)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('matched 0')
  })

  it('a third skipped test fails and is named verbatim', () => {
    const report = loadFixture()
    const third = probeEntry(report).assertionResults.find((a) => a.fullName === THIRD)
    expect(third, 'control: the third test exists in the fixture').toBeDefined()
    third!.status = 'skipped'
    const r = runOn(report)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`unexpected skipped test: ${THIRD}`)
  })

  it.each([SKIP_1, SKIP_2])('a missing required skip fails and is named: %s', (name) => {
    const report = loadFixture()
    const entry = probeEntry(report)
    entry.assertionResults = entry.assertionResults.filter((a) => a.fullName !== name)
    const r = runOn(report)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`required skip missing: ${name}`)
  })

  it('a required skip reported twice fails: three skipped rows are not two', () => {
    const report = loadFixture()
    const entry = probeEntry(report)
    const row = entry.assertionResults.find((a) => a.fullName === SKIP_1)
    expect(row, 'control: the required skip exists in the fixture').toBeDefined()
    entry.assertionResults.push({ ...row! })
    const r = runOn(report)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`required skip appears 2 times, expected once: ${SKIP_1}`)
  })

  it('a required test that ran instead of skipping fails', () => {
    const report = loadFixture()
    probeEntry(report).assertionResults.find((a) => a.fullName === SKIP_1)!.status = 'passed'
    const r = runOn(report)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`required skip missing: ${SKIP_1}`)
  })

  it('zero probe-path entries fails with matched 0', () => {
    const report = loadFixture()
    report.testResults = report.testResults.filter(
      (e) => !e.name.endsWith('scripts/tests/_lib/probe-path.test.ts')
    )
    const r = runOn(report)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('matched 0')
  })

  it('a duplicated probe-path entry fails with matched 2', () => {
    const report = loadFixture()
    const entry = probeEntry(report)
    report.testResults.push({ ...entry })
    const r = runOn(report)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`expected exactly one ${PROBE_ABS} entry, matched 2`)
  })

  it('zero assertionResults fails', () => {
    const report = loadFixture()
    probeEntry(report).assertionResults = []
    const r = runOn(report)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('zero assertionResults')
  })

  it('a report without testResults fails', () => {
    const r = runChecker(JSON.stringify({ success: true }))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('no testResults')
  })

  it('a missing report file fails', () => {
    const r = spawnSync(process.execPath, [CHECKER, join(scratch, 'does-not-exist.json')], {
      encoding: 'utf8',
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('cannot read')
  })

  it('no argument fails', () => {
    const r = runChecker(null)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('usage')
  })
})

// ---------------------------------------------------------------------------
// Exclusivity: the lane variable has exactly these consumers. Prose (.md) and
// the private docs submodule are out of scope; code and workflows are not.
// supabase/ is git-crypt encrypted and the encrypted-read tripwire forbids raw
// reads of it, so it is not scanned; no test lane reads the variable there.
// ---------------------------------------------------------------------------

const ALLOWED = [
  '.github/workflows/post-merge-verify.yml',
  'scripts/ci/assert-nonroot-lane-skips.mjs',
  'scripts/tests/_lib/probe-path.test.ts',
  'scripts/tests/ci/assert-nonroot-lane-skips.test.ts',
  // Not a consumer: the structural test that pins the workflow's env value.
  'scripts/tests/post-merge-verify-native-rebuild.test.ts',
]
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.turbo',
  '.vercel',
  '.astro',
  'coverage',
])
const ROOTS = [
  'scripts',
  'packages',
  '.github',
  '.husky',
  'tests',
  'docker-entrypoint.sh',
  'Dockerfile',
  'docker-compose.yml',
  'package.json',
  'vitest.config.ts',
  'vitest.config.root-tests.ts',
  'vitest.preset.ts',
]

function* walk(path: string): Generator<string> {
  let entries
  try {
    entries = readdirSync(path, { withFileTypes: true })
  } catch {
    yield path
    return
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) yield* walk(join(path, e.name))
    } else if (e.isFile() && !e.name.endsWith('.md')) {
      yield join(path, e.name)
    }
  }
}

// The scan matches the NONROOT component in any case, with or without an
// underscore, not the whole variable name, so a name assembled from parts
// ('SKILLSMITH_NONROOT_' + 'LANE', or a join of its components) is still found.
// A name split inside that component ('NON' + 'ROOT') would evade it; this
// guards against honest reuse, not deliberate obfuscation.
describe('SKILLSMITH_NONROOT_LANE exclusivity', () => {
  const token = /non_?root/i
  const hits: string[] = []
  let scanned = 0
  for (const root of ROOTS) {
    for (const file of walk(join(REPO_ROOT, root))) {
      let src: string
      try {
        src = readFileSync(file, 'utf8')
      } catch {
        continue
      }
      scanned++
      if (token.test(src)) hits.push(relative(REPO_ROOT, file))
    }
  }

  it('the scan covered a real file set', () => {
    expect(scanned).toBeGreaterThan(500)
  })

  it('appears in exactly the probe-path test, the checker, its test, the workflow and its structural test', () => {
    expect(hits.sort()).toEqual([...ALLOWED].sort())
  })
})
