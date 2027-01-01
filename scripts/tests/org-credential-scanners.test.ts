/**
 * SMI-7372 PR 1c (D1, D2, D4, D5, D7, D9): one case table of org-credential shapes runs through
 * every scanner in its own engine: the .gitleaks.toml regex in JavaScript (regex semantics only;
 * the real gitleaks run is scripts/ci/verify-gitleaks-fixtures.mjs), the S3 mirror fallback and
 * the S6 hook-log redactor through real bash, grep -E and sed -E, and the S4/S5 e2e detectors
 * imported. Bodies are random bytes (no literal key is committed). Every negative case sits in the
 * same table as its positives, and each scanner block asserts at least one positive from the run.
 */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildCaseTable, randomAlnum } from '../ci/org-credential-case-table.mjs'
import { scanForHardcoded as scanMcp } from '../../packages/mcp-server/tests/e2e/utils/hardcoded-detector.ts'
import { scanForHardcoded as scanCli } from '../../packages/cli/tests/e2e/utils/hardcoded-detector.ts'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')
const table = buildCaseTable()

function tomlRuleRegex(id: string): RegExp {
  const block = read('.gitleaks.toml')
    .split('[[rules]]')
    .find((b) => b.includes(`id = "${id}"`))
  const m = block?.match(/regex = '''(.+)'''/)
  if (!m) throw new Error(`rule ${id} not found in .gitleaks.toml`)
  return new RegExp(m[1])
}

describe('D2/D9: .gitleaks.toml regex semantics over the case table', () => {
  const org = tomlRuleRegex('skillsmith-org-credential')
  it('flags exactly the usable org keys (positive control included)', () => {
    expect(table.filter((c) => c.org).length).toBeGreaterThan(0)
    for (const c of table)
      expect({ name: c.name, hit: org.test(c.text) }).toEqual({ name: c.name, hit: c.org })
  })
  it('the live-key control is not an org match and is a personal-key match', () => {
    const live = table.find((c) => c.live)!
    expect(org.test(live.text)).toBe(false)
    expect(tomlRuleRegex('skillsmith-api-key').test(live.text)).toBe(true)
  })
})

describe('D4/D9: S3 mirror fallback (real bash + grep -E)', () => {
  function fallbackHits(text: string): boolean {
    const dir = mkdtempSync(join(tmpdir(), 's3-'))
    try {
      writeFileSync(join(dir, 'f.txt'), `${text}\n`)
      const script =
        'source "$1"; warn() { :; }; err() { echo ERR; exit 1; }; TREE_DIR="$2"; run_manual_secret_grep'
      const r = spawnSync(
        'bash',
        ['-c', script, '_', join(ROOT, 'scripts/lib/mirror-mcp-server-gates.sh'), dir],
        {
          encoding: 'utf8',
        }
      )
      return r.status === 1 && r.stdout.includes('ERR')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  it('aborts on usable org and live keys, and not on the negatives', () => {
    expect(table.some((c) => c.org && fallbackHits(c.text))).toBe(true)
    for (const c of table) {
      expect({ name: c.name, hit: fallbackHits(c.text) }).toEqual({
        name: c.name,
        hit: c.org || !!c.live,
      })
    }
  })
  it('the live class includes - and _ (a live key whose body starts with a dash is caught)', () => {
    expect(fallbackHits(`KEY=sk_live_-${randomAlnum(40)}`)).toBe(true)
    expect(fallbackHits(`KEY=sk_live__${randomAlnum(40)}`)).toBe(true)
  })
})

describe('D7/D9: S6 hook-log redactor (real sed -E)', () => {
  const src = read('scripts/claude-hooks-log-wrapper.sh')
  const fn = src.match(/^redact\(\) \{[\s\S]*?^\}/m)?.[0]
  function redact(input: string): string {
    if (!fn) throw new Error('redact() not found in claude-hooks-log-wrapper.sh')
    const r = spawnSync('bash', ['-c', `${fn}\nredact "$1"`, '_', input], { encoding: 'utf8' })
    expect(r.status).toBe(0)
    return r.stdout
  }
  it('redacts every sk_org_/sk_live_ key whole, whatever the length or - and _ placement', () => {
    expect(redact(table[0].text)).toBe('KEY=[REDACTED]')
    for (const c of table.filter((x) => x.org || x.shortOrg || x.live)) {
      // A glued case keeps the letter before the key; the key itself must still go whole.
      const out = c.glued ? 'KEY=x[REDACTED]' : 'KEY=[REDACTED]'
      expect({ name: c.name, out: redact(c.text) }).toEqual({ name: c.name, out })
    }
  })
  it('leaves non-keys alone (identifiers, upper-case prefix)', () => {
    for (const name of ['short-body-identifier', 'upper-case-prefix']) {
      const c = table.find((x) => x.name === name)!
      expect({ name, out: redact(c.text) }).toEqual({ name, out: c.text })
    }
    for (const s of ['feature/task_live_updates', 'mask_test_suite.ts', 'docs/risk_org_chart.md']) {
      expect(redact(s)).toBe(s)
    }
  })
  it('redacts a full-length key glued after a letter, digit or literal escape', () => {
    // The left-bounded arm skips these (a letter or digit precedes the prefix); the full-length
    // arm catches them. A logged command often holds a literal \n or \t before a key.
    const org = table.find((x) => x.name === 'issued-43')!.text.slice('KEY='.length)
    expect(redact(`printf "a\\n${org}"`)).toBe('printf "a\\n[REDACTED]"')
    expect(redact(`id1${org}`)).toBe('id1[REDACTED]')
    expect(redact(`echo -e "x\\t${org}"`)).toBe('echo -e "x\\t[REDACTED]"')
  })
  it('redacts a live key with - and _ inside its body in full', () => {
    const body = `${randomAlnum(4)}-${randomAlnum(4)}_${randomAlnum(4)}`
    const out = redact(`x sk_live_${body} y`)
    expect(out).toBe('x [REDACTED] y')
  })
})

describe.each([
  ['S4 mcp-server e2e detector', scanMcp],
  ['S5 cli e2e detector', scanCli],
])('D5/D9: %s', (_label, scan) => {
  const orgHit = (text: string): boolean =>
    scan(text, 'cmd', 'stdout').some((i) => i.pattern === 'Skillsmith organization credential')
  it('flags exactly the usable org keys', () => {
    expect(table.some((c) => c.org && orgHit(c.text))).toBe(true)
    for (const c of table)
      expect({ name: c.name, hit: orgHit(c.text) }).toEqual({ name: c.name, hit: c.org })
  })
})
