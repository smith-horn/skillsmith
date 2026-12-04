/**
 * Check 80 (SMI-7298, ADR-186 section 5): no test-side STATIC import of the encrypted function tree.
 *
 * Vite's module loader reads an imported file outside the patched `fs` functions, so the runtime
 * tripwire (vitest.encrypted-read-tripwire.ts) cannot see it, and a static import of ciphertext
 * fails at transform time before any skip can run. A test-side file may reach supabase/functions
 * only through `importDecrypted` (a conditional dynamic import). This rule fails a static `import`,
 * a side-effect `import '...'` or an `export ... from '...'` whose specifier resolves into
 * supabase/functions. Tests inside that tree are exempt: the root vitest configs exclude them on a
 * locked tree.
 *
 * Scope, stated plainly: relative specifiers only (no alias reaches that tree); `import type` and
 * `export type ... from` are erased before loading and pass; a dynamic `import()` is not covered
 * (it fails loudly on ciphertext, and `importDecrypted` is the sanctioned form). No taint
 * propagation, no baseline, no opt-out.
 *
 * @module scripts/lib/audit-check80-encrypted-imports
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, dirname, sep } from 'node:path'

const TREE = 'supabase/functions'
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.worktrees', 'coverage', '.vercel'])
const SOURCE_EXT = /\.(?:ts|mts|cts|tsx|js|mjs|cjs)$/
const TEST_NAME = /\.(?:test|spec)\.(?:ts|mts|cts|tsx|js|mjs|cjs)$/

/** Blank out comments, keeping every newline so reported line numbers stay right. */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length))
}

// import x from 'a' | import {a} from 'a' | import * as x from 'a' | export {a} from 'a' | export * from 'a'
const FROM = /^[ \t]*(import|export)\b(?![ \t]*\()([^'";]*?)\bfrom\s*(['"])([^'"\n]+)\3/gm
// import 'a'  (side effect)
const SIDE = /^[ \t]*import\s*(['"])([^'"\n]+)\1/gm

/** Specifiers statically imported (or re-exported) by `src`, with 1-based line numbers. */
export function staticSpecifiers(src) {
  const text = stripComments(src)
  const out = []
  const lineOf = (idx) => text.slice(0, idx).split('\n').length
  for (const m of text.matchAll(FROM)) {
    if (/^\s*type\b/.test(m[2])) continue // `import type {...}` / `export type {...}`: erased
    out.push({ spec: m[4], line: lineOf(m.index) })
  }
  for (const m of text.matchAll(SIDE)) out.push({ spec: m[2], line: lineOf(m.index) })
  return out
}

/** True for a test-side file: a test, or anything under a tests/ or __tests__/ directory. */
export function isTestSide(rel) {
  const p = rel.split(sep).join('/')
  if (p.startsWith(TREE + '/')) return false // exempt: excluded on a locked tree
  if (!SOURCE_EXT.test(p)) return false
  return (
    TEST_NAME.test(p) ||
    p.startsWith('scripts/tests/') ||
    p.startsWith('tests/') ||
    /^packages\/[^/]+\/tests\//.test(p) ||
    /(^|\/)__tests__\//.test(p)
  )
}

function walk(root, dir, out) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue
    const full = join(dir, e.name)
    if (e.isDirectory()) walk(root, full, out)
    else if (e.isFile() && isTestSide(relative(root, full))) out.push(full)
  }
}

/** Every test-side static import under `root` that resolves into supabase/functions. */
export function findEncryptedImports(root) {
  const files = []
  for (const top of ['scripts', 'packages', 'tests']) walk(root, join(root, top), files)
  const tree = resolve(root, TREE)
  const offenders = []
  for (const full of files) {
    for (const { spec, line } of staticSpecifiers(readFileSync(full, 'utf8'))) {
      if (!spec.startsWith('.')) continue
      const target = resolve(dirname(full), spec)
      if (target === tree || target.startsWith(tree + sep)) {
        offenders.push({ file: relative(root, full).split(sep).join('/'), line, spec })
      }
    }
  }
  return offenders
}

/** audit:standards Check 80 body. `root` defaults to the repo root. */
export function runCheck80({ root = '.', pass, fail }) {
  const offenders = findEncryptedImports(resolve(root))
  if (offenders.length === 0) {
    pass('Check 80: no test-side static import of supabase/functions')
    return true
  }
  for (const o of offenders) {
    fail(
      `Check 80: ${o.file}:${o.line} statically imports '${o.spec}', which resolves into supabase/functions ` +
        '(a static import of ciphertext fails at transform time and the tripwire cannot see the load)',
      'load it with importDecrypted() from scripts/tests/lib/git-crypt-lock.ts (a conditional dynamic import)'
    )
  }
  return false
}
