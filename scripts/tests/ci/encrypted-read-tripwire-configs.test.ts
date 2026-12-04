/**
 * SMI-7298 (ADR-186 section 5): every committed vitest config installs the encrypted-read tripwire.
 *
 * A config that neither spreads the shared preset nor names the tripwire would run its tests with no
 * guard at all, and nothing else would say so. The preset itself must list the tripwire first, so it
 * is installed before any other setup file can read.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { ENCRYPTED_READ_TRIPWIRE_FILE, sharedTestConfig } from '../../../vitest.preset'

const ROOT = join(import.meta.dirname, '..', '..', '..')
// The tripwire's own fixture config is spawned by its test and installs the preset explicitly.
const EXEMPT = new Set(['scripts/tests/fixtures/encrypted-read-tripwire/vitest.fixture.config.ts'])

// A directory walk, not `git ls-files`: a worktree's container has no usable .git.
const SKIP = new Set([
  'node_modules',
  'dist',
  '.git',
  '.turbo',
  'coverage',
  'docs',
  '.claude',
  '.worktrees',
])
const CONFIG_NAME = /^vitest[\w.-]*\.config(?:\.[\w-]+)?\.ts$|^vitest\.config\.[\w.-]+\.ts$/

function configs(dir = ROOT, rel = ''): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = rel ? rel + '/' + e.name : e.name
    if (e.isDirectory()) {
      if (!SKIP.has(e.name)) out.push(...configs(join(dir, e.name), path))
    } else if (e.isFile() && CONFIG_NAME.test(e.name) && !EXEMPT.has(path)) {
      out.push(path)
    }
  }
  return out.sort()
}

const PRESET_SPEC = /(?:^|\/)vitest\.preset(?:\.ts)?$/
const TRIPWIRE_PATH = /(?:^|\/)vitest\.encrypted-read-tripwire\.ts$/

type Setup = 'none' | 'preset' | 'ok' | 'bad'

/**
 * True when the config really installs the tripwire. It follows the DEFAULT EXPORT: the object
 * passed to `defineConfig` (a local identifier is resolved), then that object's `test` property,
 * then that object's members IN ORDER. The result is decided by the last thing to touch
 * `setupFiles`: a spread of `sharedTestConfig` (imported from the preset) installs it; a
 * `setupFiles` array installs it only when its first entry names the tripwire (the preset's
 * `ENCRYPTED_READ_TRIPWIRE_FILE`, or a path ending in the tripwire file). Any other spread, a
 * computed key, or a conditional that does not name it in every branch is rejected, and a spread or
 * `setupFiles` in any object that is not the exported one's `test` does not count.
 */
export function installsTripwire(text: string): boolean {
  const sf = ts.createSourceFile('config.ts', text, ts.ScriptTarget.Latest, true)
  const shared = new Set<string>()
  const tripwireConst = new Set<string>()
  const defineConfigLocals = new Set<string>()
  const locals = new Map<string, ts.Expression>()
  let exported: ts.Expression | undefined
  for (const st of sf.statements) {
    if (
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      st.moduleSpecifier.text === 'vitest/config' &&
      st.importClause?.namedBindings &&
      ts.isNamedImports(st.importClause.namedBindings)
    ) {
      for (const e of st.importClause.namedBindings.elements) {
        if ((e.propertyName ?? e.name).text === 'defineConfig') defineConfigLocals.add(e.name.text)
      }
    }
    if (
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      PRESET_SPEC.test(st.moduleSpecifier.text) &&
      st.importClause?.namedBindings &&
      ts.isNamedImports(st.importClause.namedBindings)
    ) {
      for (const e of st.importClause.namedBindings.elements) {
        const imported = (e.propertyName ?? e.name).text
        if (imported === 'sharedTestConfig') shared.add(e.name.text)
        if (imported === 'ENCRYPTED_READ_TRIPWIRE_FILE') tripwireConst.add(e.name.text)
      }
    }
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer) locals.set(d.name.text, d.initializer)
      }
    }
    if (ts.isExportAssignment(st) && !st.isExportEquals) exported = st.expression
  }

  const unwrap = (e: ts.Expression): ts.Expression => {
    let x = e
    while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isSatisfiesExpression(x)) {
      x = x.expression
    }
    return x
  }
  const resolve = (e: ts.Expression, depth = 0): ts.Expression | undefined => {
    const x = unwrap(e)
    if (ts.isIdentifier(x) && depth < 5) {
      const v = locals.get(x.text)
      return v ? resolve(v, depth + 1) : undefined
    }
    return x
  }
  const mentionsTripwirePath = (n: ts.Node): boolean =>
    (ts.isStringLiteralLike(n) && TRIPWIRE_PATH.test(n.text)) ||
    ts.forEachChild(n, (c) => (mentionsTripwirePath(c) ? true : undefined)) === true
  const namesTripwireFirst = (e: ts.Expression): boolean => {
    const x = resolve(e)
    if (!x) return false
    if (ts.isConditionalExpression(x)) {
      return namesTripwireFirst(x.whenTrue) && namesTripwireFirst(x.whenFalse)
    }
    if (!ts.isArrayLiteralExpression(x) || x.elements.length === 0) return false
    const first = x.elements[0]
    return (ts.isIdentifier(first) && tripwireConst.has(first.text)) || mentionsTripwirePath(first)
  }

  /** What the members of a `test` object leave `setupFiles` as, in order. */
  const setupOf = (e: ts.Expression): Setup => {
    const x = resolve(e)
    if (!x) return 'bad'
    if (ts.isConditionalExpression(x)) {
      const [t, f] = [setupOf(x.whenTrue), setupOf(x.whenFalse)]
      return (t === 'preset' || t === 'ok') && (f === 'preset' || f === 'ok') ? 'ok' : 'bad'
    }
    if (!ts.isObjectLiteralExpression(x)) return 'bad'
    let state: Setup = 'none'
    for (const m of x.properties) {
      if (ts.isSpreadAssignment(m)) {
        const inner = unwrap(m.expression)
        state = ts.isIdentifier(inner) && shared.has(inner.text) ? 'preset' : 'bad'
      } else if (ts.isPropertyAssignment(m)) {
        if (ts.isComputedPropertyName(m.name)) state = 'bad'
        else if (m.name.getText(sf).replace(/['"]/g, '') === 'setupFiles') {
          state = namesTripwireFirst(m.initializer) ? 'ok' : 'bad'
        }
      } else if (ts.isShorthandPropertyAssignment(m) && m.name.text === 'setupFiles') {
        state = 'bad'
      }
    }
    return state
  }

  if (!exported) return false
  let cfg = resolve(exported)
  // Only a call of the binding imported as `defineConfig` from 'vitest/config' (aliases included)
  // is unwrapped; any other call (`discard({ ... })`) may return anything, so it is rejected.
  if (cfg && ts.isCallExpression(cfg)) {
    const callee = unwrap(cfg.expression)
    if (
      !ts.isIdentifier(callee) ||
      !defineConfigLocals.has(callee.text) ||
      cfg.arguments.length === 0
    ) {
      return false
    }
    cfg = resolve(cfg.arguments[0])
  }
  if (!cfg || !ts.isObjectLiteralExpression(cfg)) return false
  let test: ts.Expression | undefined
  for (const m of cfg.properties) {
    if (ts.isSpreadAssignment(m))
      test = undefined // an unknown spread may replace `test`
    else if (ts.isPropertyAssignment(m) && !ts.isComputedPropertyName(m.name)) {
      if (m.name.getText(sf).replace(/['"]/g, '') === 'test') test = m.initializer
    }
  }
  if (!test) return false
  const state = setupOf(test)
  return state === 'preset' || state === 'ok'
}

describe('every vitest config installs the encrypted-read tripwire', () => {
  const found = configs()

  it('CONTROL: the config list is the real set, and the predicate rejects a config with neither', () => {
    expect(found).toContain('vitest.config.ts')
    expect(found).toContain('vitest.config.root-tests.ts')
    expect(found).toContain('packages/mcp-server/vitest.config.integration.ts')
    expect(found).toContain('packages/mcp-server/tests/unit/__fixtures__/vitest.capture.config.ts')
    expect(found.length).toBeGreaterThanOrEqual(14)
    expect(
      installsTripwire(
        "import { defineConfig } from 'vitest/config'\nexport default defineConfig({})"
      )
    ).toBe(false)
  })

  const HEAD = "import { defineConfig } from 'vitest/config'\n"
  const IMPORT =
    "import { sharedTestConfig, ENCRYPTED_READ_TRIPWIRE_FILE } from './vitest.preset'\n"
  it('CONTROL: an aliased defineConfig import from vitest/config is unwrapped', () => {
    expect(
      installsTripwire(
        "import { defineConfig as dc } from 'vitest/config'\n" +
          IMPORT +
          'export default dc({ test: { ...sharedTestConfig } })'
      )
    ).toBe(true)
  })

  it('CONTROL: the positives are accepted, including resolved local identifiers', () => {
    expect(
      installsTripwire(
        HEAD +
          IMPORT +
          'const t = { ...sharedTestConfig }\nexport default defineConfig({ test: t })'
      )
    ).toBe(true)
    expect(
      installsTripwire(
        HEAD +
          IMPORT +
          'const cfg = { test: { ...sharedTestConfig } }\nexport default defineConfig(cfg)'
      )
    ).toBe(true)
    expect(
      installsTripwire(
        HEAD +
          IMPORT +
          'export default defineConfig({ test: process.env.X ? { ...sharedTestConfig } : { ...sharedTestConfig, retry: 0 } })'
      )
    ).toBe(true)
    expect(
      installsTripwire(
        HEAD + IMPORT + 'export default defineConfig({ test: { ...sharedTestConfig } })'
      )
    ).toBe(true)
    expect(
      installsTripwire(
        HEAD +
          IMPORT +
          'export default defineConfig({ test: { setupFiles: [ENCRYPTED_READ_TRIPWIRE_FILE] } })'
      )
    ).toBe(true)
    expect(
      installsTripwire(
        HEAD +
          IMPORT +
          'export default defineConfig({ test: { ...sharedTestConfig, setupFiles: [ENCRYPTED_READ_TRIPWIRE_FILE, "x"] } })'
      )
    ).toBe(true)
    expect(
      installsTripwire(
        HEAD +
          "export default defineConfig({ test: { setupFiles: [fileURLToPath(new URL('../vitest.encrypted-read-tripwire.ts', import.meta.url))] } })"
      )
    ).toBe(true)
  })

  it.each([
    [
      'an import of sharedTestConfig that is never used',
      HEAD + IMPORT + 'export default defineConfig({ test: {} })',
    ],
    [
      'a setupFiles override after the spread',
      HEAD +
        IMPORT +
        "export default defineConfig({ test: { ...sharedTestConfig, setupFiles: ['./other.ts'] } })",
    ],
    [
      'only a comment that mentions the tripwire',
      HEAD +
        '// uses sharedTestConfig and vitest.encrypted-read-tripwire.ts\nexport default defineConfig({})',
    ],
    [
      'a setupFiles list naming the tripwire second',
      HEAD +
        IMPORT +
        'export default defineConfig({ test: { setupFiles: ["./a.ts", ENCRYPTED_READ_TRIPWIRE_FILE] } })',
    ],
    [
      'an object passed through a call that is not defineConfig',
      HEAD + IMPORT + 'export default discard({ test: { ...sharedTestConfig } })',
    ],
    [
      'defineConfig from somewhere other than vitest/config',
      "import { defineConfig } from './mine'\n" +
        IMPORT +
        'export default defineConfig({ test: { ...sharedTestConfig } })',
    ],
    [
      'an unused spread of sharedTestConfig in another object',
      HEAD +
        IMPORT +
        'const unrelated = { ...sharedTestConfig }\nexport default defineConfig({ test: {} })',
    ],
    [
      'setupFiles naming the tripwire in an object that is not the exported test',
      HEAD +
        IMPORT +
        'const other = { setupFiles: [ENCRYPTED_READ_TRIPWIRE_FILE] }\nexport default defineConfig({ test: {} })',
    ],
    [
      'a spread of the preset in a sibling of test, not in test',
      HEAD + IMPORT + 'export default defineConfig({ ...sharedTestConfig, test: {} })',
    ],
    [
      'an unknown spread after the preset spread',
      HEAD + IMPORT + 'export default defineConfig({ test: { ...sharedTestConfig, ...other } })',
    ],
    [
      'a computed setupFiles key',
      HEAD +
        IMPORT +
        "export default defineConfig({ test: { ...sharedTestConfig, ['setupFiles']: [] } })",
    ],
    [
      'a conditional test whose one branch lacks the preset',
      HEAD +
        IMPORT +
        'export default defineConfig({ test: process.env.X ? { ...sharedTestConfig } : {} })',
    ],
    [
      'a conditional setupFiles that names the tripwire in one branch only',
      HEAD +
        IMPORT +
        "export default defineConfig({ test: { setupFiles: process.env.X ? [ENCRYPTED_READ_TRIPWIRE_FILE] : ['./a.ts'] } })",
    ],
    [
      'no default export at all',
      HEAD + IMPORT + 'export const config = defineConfig({ test: { ...sharedTestConfig } })',
    ],
    [
      'a spread of a local object that merely shares the name',
      HEAD +
        'const sharedTestConfig = {}\nexport default defineConfig({ test: { ...sharedTestConfig } })',
    ],
  ])('NEGATIVE: %s is rejected', (_name, text) => {
    expect(installsTripwire(text)).toBe(false)
  })

  it.each(found)('%s', (file) => {
    expect(installsTripwire(readFileSync(join(ROOT, file), 'utf8'))).toBe(true)
  })

  it('the shared preset lists the tripwire first', () => {
    expect((sharedTestConfig.setupFiles as string[])[0]).toBe(ENCRYPTED_READ_TRIPWIRE_FILE)
  })
})
