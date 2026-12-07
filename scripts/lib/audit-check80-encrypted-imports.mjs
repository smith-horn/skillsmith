/**
 * Check 80 (SMI-7298, ADR-186 section 5): no test-side STATIC import of an encrypted tree
 * (supabase/functions or supabase/migrations).
 *
 * Vite's module loader reads an imported file outside the patched `fs` functions, so the runtime
 * tripwire (vitest.encrypted-read-tripwire.ts) cannot see it, and a static import of ciphertext
 * fails at transform time before any skip can run. A test-side file may reach supabase/functions
 * or supabase/migrations only through `importDecrypted` (a conditional dynamic import) or the guard.
 * This rule fails a static `import`, a side-effect `import '...'` or an `export ... from '...'`
 * whose specifier resolves into either tree, with or without a Vite query suffix (`?raw`). Tests
 * inside supabase/functions are exempt: the root vitest configs exclude them on a locked tree.
 *
 * Scope, stated plainly: relative literal specifiers only (no alias reaches that tree); an import
 * that binds only types (`import type`, `import { type A }`, `export type ... from`) has no runtime
 * binding and passes; a dynamic `import()` and a non-literal `require(x)` are not covered (a dynamic
 * import fails loudly on ciphertext, and `importDecrypted` is the sanctioned form). The file is
 * parsed with the TypeScript compiler API. No taint propagation, no baseline, no opt-out.
 *
 * Known false positive, kept on purpose: the parser does not resolve scopes, so a locally shadowed
 * `require` (a parameter or variable named `require`) called with a literal relative specifier into
 * supabase/functions is still named. Being conservative here costs a rename; resolving scopes would
 * risk a miss. Pinned by a test.
 *
 * @module scripts/lib/audit-check80-encrypted-imports
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, dirname, sep } from 'node:path'
import ts from 'typescript'

// Both git-crypt trees. supabase/functions tests are exempt (the root vitest configs exclude them on a
// locked tree); nothing under supabase/migrations is a test.
const TREES = ['supabase/functions', 'supabase/migrations']
const EXEMPT_TREE = 'supabase/functions'
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.worktrees', 'coverage', '.vercel'])
const SOURCE_EXT = /\.(?:ts|mts|cts|tsx|js|mjs|cjs)$/
const TEST_NAME = /\.(?:test|spec)\.(?:ts|mts|cts|tsx|js|mjs|cjs)$/

/** True when an import clause binds something at runtime (or is a bare side-effect import). */
function importHasRuntimeBinding(clause) {
  if (!clause) return true // import 'x'
  if (clause.isTypeOnly) return false // import type ...
  if (clause.name) return true // default binding
  const nb = clause.namedBindings
  if (!nb || ts.isNamespaceImport(nb)) return true
  // import { type A, type B } from 'x' binds nothing at runtime; one value specifier does. An empty
  // import {} from 'x' is kept (conservative: the module may still be loaded).
  return nb.elements.length === 0 || nb.elements.some((e) => !e.isTypeOnly)
}

function exportHasRuntimeBinding(decl) {
  if (decl.isTypeOnly) return false // export type { A } from 'x'
  const c = decl.exportClause
  if (!c || ts.isNamespaceExport(c)) return true // export * from 'x', export * as n from 'x'
  return c.elements.length === 0 || c.elements.some((e) => !e.isTypeOnly)
}

/**
 * Specifiers a file loads STATICALLY at runtime, with 1-based line numbers: `import`, side-effect
 * `import`, `export ... from`, `import x = require('...')` and a literal `require('...')` call
 * (which covers `module.exports = require('...')`). Parsed with the TypeScript compiler, so text in
 * a comment, string or template literal is never mistaken for code, and an import that binds only
 * types is classified as having no runtime binding. A dynamic `import()` is not a static load.
 */
export function staticSpecifiers(src, fileName = 'x.ts') {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true)
  const out = []
  const push = (node, lit) => {
    if (lit && ts.isStringLiteralLike(lit)) {
      out.push({
        spec: lit.text,
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      })
    }
  }
  const visit = (n) => {
    if (ts.isImportDeclaration(n)) {
      if (importHasRuntimeBinding(n.importClause)) push(n, n.moduleSpecifier)
    } else if (ts.isExportDeclaration(n)) {
      if (n.moduleSpecifier && exportHasRuntimeBinding(n)) push(n, n.moduleSpecifier)
    } else if (ts.isImportEqualsDeclaration(n)) {
      if (!n.isTypeOnly && ts.isExternalModuleReference(n.moduleReference)) {
        push(n, n.moduleReference.expression)
      }
    } else if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'require' &&
      n.arguments.length >= 1
    ) {
      push(n, n.arguments[0])
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

/** True for a test-side file: a test, or anything under a tests/ or __tests__/ directory. */
export function isTestSide(rel) {
  const p = rel.split(sep).join('/')
  if (p.startsWith(EXEMPT_TREE + '/')) return false // exempt: excluded on a locked tree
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

/**
 * Every test-side static import under `root` that resolves into supabase/functions or
 * supabase/migrations. A Vite query suffix (`?raw`, `?url`) is dropped before resolving: the loader
 * still reads the file.
 */
export function findEncryptedImports(root) {
  const files = []
  for (const top of ['scripts', 'packages', 'tests']) walk(root, join(root, top), files)
  const trees = TREES.map((t) => ({ name: t, abs: resolve(root, t) }))
  const offenders = []
  for (const full of files) {
    for (const { spec, line } of staticSpecifiers(readFileSync(full, 'utf8'), full)) {
      if (!spec.startsWith('.')) continue
      const target = resolve(dirname(full), spec.replace(/[?#].*$/, ''))
      const hit = trees.find((t) => target === t.abs || target.startsWith(t.abs + sep))
      if (hit) {
        offenders.push({
          file: relative(root, full).split(sep).join('/'),
          line,
          spec,
          tree: hit.name,
        })
      }
    }
  }
  return offenders
}

/** audit:standards Check 80 body. `root` defaults to the repo root. */
export function runCheck80({ root = '.', pass, fail }) {
  const offenders = findEncryptedImports(resolve(root))
  if (offenders.length === 0) {
    pass('Check 80: no test-side static import of supabase/functions or supabase/migrations')
    return true
  }
  for (const o of offenders) {
    fail(
      `Check 80: ${o.file}:${o.line} statically imports '${o.spec}', which resolves into ${o.tree} ` +
        '(a static import of ciphertext fails at transform time and the tripwire cannot see the load)',
      'load it with importDecrypted() from scripts/tests/lib/git-crypt-lock.ts (a conditional dynamic import)'
    )
  }
  return false
}
