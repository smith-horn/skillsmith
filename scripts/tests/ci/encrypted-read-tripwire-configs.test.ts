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

/**
 * True when the config really installs the tripwire. Either it SPREADS `sharedTestConfig` (imported
 * from the preset) and never sets `setupFiles` itself, or every `setupFiles` value it sets is an
 * array whose first entry is the tripwire (`ENCRYPTED_READ_TRIPWIRE_FILE` imported from the preset,
 * or the tripwire file's own path). Read from the syntax tree, so an unused import, a comment, or a
 * `setupFiles` written after the spread (which replaces the preset's list) cannot satisfy it.
 */
export function installsTripwire(text: string): boolean {
  const sf = ts.createSourceFile('config.ts', text, ts.ScriptTarget.Latest, true)
  const shared = new Set<string>()
  const tripwireConst = new Set<string>()
  let spreads = false
  const setupFiles: ts.Expression[] = []
  const visit = (n: ts.Node): void => {
    if (
      ts.isImportDeclaration(n) &&
      ts.isStringLiteral(n.moduleSpecifier) &&
      PRESET_SPEC.test(n.moduleSpecifier.text) &&
      n.importClause?.namedBindings &&
      ts.isNamedImports(n.importClause.namedBindings)
    ) {
      for (const e of n.importClause.namedBindings.elements) {
        const imported = (e.propertyName ?? e.name).text
        if (imported === 'sharedTestConfig') shared.add(e.name.text)
        if (imported === 'ENCRYPTED_READ_TRIPWIRE_FILE') tripwireConst.add(e.name.text)
      }
    }
    if (
      ts.isSpreadAssignment(n) &&
      ts.isIdentifier(n.expression) &&
      shared.has(n.expression.text)
    ) {
      spreads = true
    }
    if (
      ts.isPropertyAssignment(n) &&
      (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) &&
      n.name.text === 'setupFiles'
    ) {
      setupFiles.push(n.initializer)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  // The first entry names the tripwire: the preset's constant, or a path string for the tripwire file
  // anywhere inside it (a plain literal, or fileURLToPath(new URL('../vitest.encrypted-read-tripwire.ts', ...))).
  const mentionsTripwirePath = (n: ts.Node): boolean =>
    (ts.isStringLiteralLike(n) && /(?:^|\/)vitest\.encrypted-read-tripwire\.ts$/.test(n.text)) ||
    ts.forEachChild(n, (c) => (mentionsTripwirePath(c) ? true : undefined)) === true
  const namesTripwireFirst = (e: ts.Expression): boolean => {
    if (!ts.isArrayLiteralExpression(e) || e.elements.length === 0) return false
    const first = e.elements[0]
    return (ts.isIdentifier(first) && tripwireConst.has(first.text)) || mentionsTripwirePath(first)
  }
  if (setupFiles.length > 0) return setupFiles.every(namesTripwireFirst)
  return spreads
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
  it('CONTROL: the positives are accepted', () => {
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
