/**
 * SMI-7372 D3/D9: scripts/check-website-ssr-key-leak.mjs over temp trees. Each failing case has a
 * passing sibling from the same fixture builder, so a failure is attributable to the one property
 * that differs (a leak, the marker, the file count, the path suffix), not to a broken harness.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildCaseTable, randomIssuedBody } from '../ci/org-credential-case-table.mjs'

const SCRIPT = fileURLToPath(new URL('../check-website-ssr-key-leak.mjs', import.meta.url))
const MARKER_TEXT = 'Keys start with sk_live_ and are shown once.'
const roots: string[] = []

function tree(files: Record<string, string>, leaf = ['output', 'static']): string {
  const root = mkdtempSync(join(tmpdir(), 'ssr-'))
  roots.push(root)
  const dir = join(root, ...leaf)
  mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  return dir
}
function run(dir: string) {
  const r = spawnSync('node', [SCRIPT, dir], { encoding: 'utf8' })
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stderr: r.stderr }
}
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

describe('check-website-ssr-key-leak', () => {
  it('passes a clean tree that shows the marker, and reports the directory and file count', () => {
    const r = run(tree({ 'index.html': MARKER_TEXT, 'app.js': 'console.log(1)' }))
    expect(r.code).toBe(0)
    expect(r.out).toContain('scanned 2 file(s) in')
    expect(r.out).toContain('output/static')
  })

  it('fails a leak in a .js asset without printing the value (control: same tree, no leak, passes)', () => {
    const key = `sk_org_${randomIssuedBody()}`
    const leaked = run(tree({ 'index.html': MARKER_TEXT, 'app.js': `var k="${key}"` }))
    expect(leaked.code).toBe(1)
    expect(leaked.out).toContain('app.js')
    expect(leaked.out).toContain('sk_org_ key-shape')
    expect(leaked.out).not.toContain(key)
    expect(leaked.out).not.toContain(key.slice('sk_org_'.length))
    expect(run(tree({ 'index.html': MARKER_TEXT, 'app.js': 'var k=1' })).code).toBe(0)
  })

  it('applies the shared case table: flags usable org and live keys, passes the negatives', () => {
    const outcomes = buildCaseTable().map((c) => ({
      name: c.name,
      code: run(tree({ 'index.html': MARKER_TEXT, 'case.js': c.text })).code,
      expected: c.org || c.live ? 1 : 0,
    }))
    expect(outcomes.some((o) => o.expected === 1 && o.code === 1)).toBe(true)
    for (const o of outcomes)
      expect({ name: o.name, code: o.code }).toEqual({ name: o.name, code: o.expected })
  })

  it('still flags the env var name and a live key', () => {
    expect(
      run(tree({ 'a.html': MARKER_TEXT, 'b.js': 'SKILLSMITH_WEBSITE_SSR_API_KEY' })).code
    ).toBe(1)
    expect(run(tree({ 'a.html': MARKER_TEXT, 'b.js': `sk_live_${randomIssuedBody()}` })).code).toBe(
      1
    )
  })

  it('fails when the marker was never seen, naming both causes (control: adding the marker passes)', () => {
    const r = run(tree({ 'index.html': 'hello', 'app.js': 'console.log(1)' }))
    expect(r.code).toBe(1)
    expect(r.out).toContain('marker not seen: confirm the directory')
    expect(r.out).toContain('update the marker if the docs no longer show `sk_live_`')
    expect(run(tree({ 'index.html': 'hello', 'docs.html': MARKER_TEXT })).code).toBe(0)
  })

  it('fails when zero files were scanned (control: one file with the marker passes)', () => {
    const r = run(tree({}))
    expect(r.code).toBe(1)
    expect(r.out).toContain('scanned 0 file(s)')
    expect(r.out).toContain('scanned 0 files')
    expect(run(tree({ 'index.html': MARKER_TEXT })).code).toBe(0)
  })

  it('refuses a directory not ending in output/static (control: same files under output/static pass)', () => {
    const files = { 'index.html': MARKER_TEXT }
    for (const leaf of [['output'], ['output', 'functions'], ['dist', 'client'], ['static']]) {
      const r = run(tree(files, leaf))
      expect({ leaf, code: r.code }).toEqual({ leaf, code: 2 })
      expect(r.stderr).toContain('must end in `output/static`')
    }
    expect(run(tree(files)).code).toBe(0)
  })

  it('exits 2 for a missing output/static directory', () => {
    const dir = tree({})
    rmSync(dir, { recursive: true })
    const r = run(dir)
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('does not exist')
  })
})
