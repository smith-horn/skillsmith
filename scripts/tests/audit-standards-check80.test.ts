/**
 * SMI-7298 (ADR-186 section 5): audit:standards Check 80, no test-side STATIC import that resolves
 * into supabase/functions. Known-positive and known-negative fixtures, run through the pure finder
 * and, for the verdict a CI run sees, through the real `--only encrypted-imports` subprocess.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  findEncryptedImports,
  isTestSide,
  staticSpecifiers,
} from '../lib/audit-check80-encrypted-imports.mjs'
import { makeFixtureTempDir } from './_lib/git-fixture-env.js'

const REPO_ROOT = join(import.meta.dirname ?? __dirname, '..', '..')
const AUDIT = join(REPO_ROOT, 'scripts', 'audit-standards.mjs')
const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))

function tree(files: Record<string, string>): string {
  const root = makeFixtureTempDir('check80')
  roots.push(root)
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, body)
  }
  return root
}

const T = 'scripts/tests/indexer/x.test.ts'
const TARGET = '../../../supabase/functions/_shared/thing.ts'
const MIG = '../../../supabase/migrations/001_initial_schema.sql'

// Known positives: every one of these must be named.
const POSITIVE: Array<[string, string, string]> = [
  ['migration ?raw import', T, `import sql from '${MIG}?raw'\n`],
  ['migration ?url import', T, `import u from '${MIG}?url'\n`],
  ['migration plain import', T, `import sql from '${MIG}'\n`],
  ['migration side-effect import', T, `import '${MIG}'\n`],
  ['migration export-from', T, `export { default } from '${MIG}?raw'\n`],
  ['migration require()', T, `const sql = require('${MIG}')\n`],
  ['the migrations directory itself', T, `import m from '../../../supabase/migrations'\n`],
  ['named import', T, `import { a } from '${TARGET}'\n`],
  ['default import', T, `import a from '${TARGET}'\n`],
  ['namespace import', T, `import * as a from '${TARGET}'\n`],
  ['side-effect import', T, `import '${TARGET}'\n`],
  ['export-from', T, `export { a } from '${TARGET}'\n`],
  ['export-star', T, `export * from '${TARGET}'\n`],
  ['multi-line import', T, `import {\n  a,\n  b,\n} from\n  '${TARGET}'\n`],
  ['value specifier beside a type one', T, `import { type A, b } from '${TARGET}'\n`],
  ['import x = require()', T, `import a = require('${TARGET}')\n`],
  ['exported import x = require()', T, `export import a = require('${TARGET}')\n`],
  ['require() call', T, `const a = require('${TARGET}')\n`],
  ['require() in an expression', T, `void require('${TARGET}').a\n`],
  ['module.exports = require()', T, `module.exports = require('${TARGET}')\n`],
  ['empty named import (the module may still load)', T, `import {} from '${TARGET}'\n`],
  ['export * as ns', T, `export * as ns from '${TARGET}'\n`],
  [
    'helper under scripts/tests/',
    'scripts/tests/lib/h.ts',
    `import { a } from '../../../supabase/functions/x.ts'\n`,
  ],
  [
    'package tests dir',
    'packages/core/tests/a.ts',
    `import { a } from '../../../supabase/functions/x.ts'\n`,
  ],
  [
    'package colocated spec',
    'packages/core/src/a.spec.ts',
    `import { a } from '../../../supabase/functions/x.ts'\n`,
  ],
  [
    'an __tests__ dir',
    'packages/core/src/__tests__/a.ts',
    `import { a } from '../../../../supabase/functions/x.ts'\n`,
  ],
  ['the tree directory itself', T, `import { a } from '../../../supabase/functions'\n`],
]

// Known negatives: none of these may be named.
const NEGATIVE: Array<[string, string, string]> = [
  [
    'a dynamic ?raw import of a migration (not a static load)',
    T,
    `const m = await import('${MIG}?raw')\n`,
  ],
  ['import type from a migration path', T, `import type { A } from '${MIG}'\n`],
  [
    'a sibling that merely starts with the tree name',
    T,
    `import a from '../../../supabase/migrations-archive/x.ts'\n`,
  ],
  [
    'supabase/config.toml (not an encrypted tree)',
    T,
    `import c from '../../../supabase/config.toml?raw'\n`,
  ],
  ['import type', T, `import type { A } from '${TARGET}'\n`],
  ['export type from', T, `export type { A } from '${TARGET}'\n`],
  [
    'dynamic import (the sanctioned importDecrypted form)',
    T,
    `const m = await import('${TARGET}')\n`,
  ],
  [
    'a conditional dynamic import',
    T,
    `const m = await importDecrypted('p', 't', () => import('${TARGET}'))\n`,
  ],
  ['a Node twin', T, `import { a } from '../../indexer/_shared/thing.ts'\n`],
  [
    'a commented import',
    T,
    `// import { a } from '${TARGET}'\n/* import { b } from '${TARGET}' */\n`,
  ],
  ['import text inside a string', T, `const s = "import { a } from '${TARGET}'"\n`],
  ['import { type X }: no runtime binding', T, `import { type A } from '${TARGET}'\n`],
  [
    'import { type X, type Y }: no runtime binding',
    T,
    `import { type A, type B } from '${TARGET}'\n`,
  ],
  ['export { type X } from: no runtime binding', T, `export { type A } from '${TARGET}'\n`],
  ['import type X = require()', T, `import type A = require('${TARGET}')\n`],
  [
    'import text on its own line inside a template literal',
    T,
    "const s = `\nimport { a } from '" + TARGET + "'\nexport * from '" + TARGET + "'\n`\n",
  ],
  ['require text inside a string', T, `const s = "require('${TARGET}')"\n`],
  ['a property named require', T, `obj.require('${TARGET}')\n`],
  ['require() of a non-literal', T, `const p = '${TARGET}'\nrequire(p)\n`],
  ['a bare package specifier', T, `import { a } from 'supabase/functions/x'\n`],
  [
    'a test INSIDE the tree (exempt)',
    'supabase/functions/_shared/t.test.ts',
    `import { a } from './thing.ts'\nimport { b } from '../../../scripts/tests/lib/git-crypt-lock.ts'\n`,
  ],
  [
    'a non-test source file',
    'scripts/indexer/run.ts',
    `import { a } from '../../supabase/functions/_shared/thing.ts'\n`,
  ],
]

describe('Check 80: the finder', () => {
  it.each(POSITIVE)('KNOWN POSITIVE: %s is named', (_n, file, body) => {
    const hits = findEncryptedImports(tree({ [file]: body }))
    expect(hits.map((h) => h.file)).toEqual([file])
    expect(hits[0].line).toBeGreaterThan(0)
  })

  it.each(NEGATIVE)('KNOWN NEGATIVE: %s is not named', (_n, file, body) => {
    expect(findEncryptedImports(tree({ [file]: body }))).toEqual([])
  })

  it('reports the line of the import, not of the file start', () => {
    const hits = findEncryptedImports(tree({ [T]: `// c\n\nimport { a } from '${TARGET}'\n` }))
    expect(hits).toEqual([{ file: T, line: 3, spec: TARGET, tree: 'supabase/functions' }])
  })

  it('KNOWN FALSE POSITIVE (kept, conservative): a locally shadowed require is still named', () => {
    const body = `function load(require: (p: string) => unknown) {\n  return require('${TARGET}')\n}\n`
    expect(findEncryptedImports(tree({ [T]: body })).map((h) => h.line)).toEqual([2])
  })

  it('one offender among clean files is still found', () => {
    const hits = findEncryptedImports(
      tree({
        'scripts/tests/a.test.ts': `import { x } from './b.ts'\n`,
        'scripts/tests/b.test.ts': `import { y } from '../../supabase/functions/_shared/y.ts'\n`,
      })
    )
    expect(hits.map((h) => h.file)).toEqual(['scripts/tests/b.test.ts'])
  })

  it('CONTROL: the control instruments themselves discriminate', () => {
    expect(staticSpecifiers(`import { a } from 'x'\n`)).toHaveLength(1)
    expect(staticSpecifiers(`import type { a } from 'x'\n`)).toHaveLength(0)
    expect(isTestSide('supabase/functions/a/b.test.ts')).toBe(false)
    expect(isTestSide('scripts/tests/a.ts')).toBe(true)
    expect(isTestSide('scripts/indexer/a.ts')).toBe(false)
  })
})

function audit(root: string) {
  return spawnSync('node', [AUDIT, '--only', 'encrypted-imports', '--paths', root], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  })
}

describe('Check 80: the audit:standards entry point', () => {
  it('fails (exit 1) and names the file and line for an offender', () => {
    const r = audit(tree({ [T]: `\nimport { a } from '${TARGET}'\n` }))
    expect(r.status).toBe(1)
    expect(r.stdout).toContain(`${T}:2`)
    expect(r.stdout).toContain('importDecrypted')
  })

  it('names the tree the offender actually resolves into', () => {
    const mig = audit(tree({ [T]: `import sql from '${MIG}?raw'\n` }))
    expect(mig.status).toBe(1)
    expect(mig.stdout).toContain('resolves into supabase/migrations')
    expect(mig.stdout).not.toContain('resolves into supabase/functions')
    const fn = audit(tree({ [T]: `import { a } from '${TARGET}'\n` }))
    expect(fn.stdout).toContain('resolves into supabase/functions')
    expect(fn.stdout).not.toContain('resolves into supabase/migrations')
  })

  it('passes (exit 0) on a clean tree', () => {
    const r = audit(tree({ [T]: `const m = await import('${TARGET}')\n` }))
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('no test-side static import of supabase/functions')
  })

  it('this repository lists ZERO offenders (no baseline)', () => {
    expect(findEncryptedImports(REPO_ROOT)).toEqual([])
  })
})
