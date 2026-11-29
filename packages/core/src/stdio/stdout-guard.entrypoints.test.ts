/**
 * SMI-7282: the stdout guard only protects modules that load after it. ES
 * modules evaluate every static module load (import, or export ... from) in
 * source order before the importing module's body, so each stdio MCP server
 * must load `@skillsmith/core/stdio/install` before any other module.
 *
 * The check parses each entry file with the TypeScript compiler rather than
 * matching lines, so formatting (indentation, multi-line imports) can't hide
 * an earlier load. Type-only imports are skipped: they are erased and load
 * nothing. The case table first proves the parser on known inputs.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const GUARD = '@skillsmith/core/stdio/install'
const PACKAGES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** Specifier of the first statement that loads a module at runtime, if any. */
function firstModuleLoad(source: string): string | undefined {
  const file = ts.createSourceFile('entry.ts', source, ts.ScriptTarget.Latest, true)
  for (const st of file.statements) {
    if (ts.isImportDeclaration(st)) {
      if (st.importClause?.isTypeOnly) continue
      return (st.moduleSpecifier as ts.StringLiteral).text
    }
    if (ts.isExportDeclaration(st) && st.moduleSpecifier) {
      if (st.isTypeOnly) continue
      return (st.moduleSpecifier as ts.StringLiteral).text
    }
    if (ts.isImportEqualsDeclaration(st) && !st.isTypeOnly) {
      return st.moduleReference.getText(file)
    }
  }
  return undefined
}

describe('SMI-7282 firstModuleLoad (instrument check)', () => {
  it.each([
    ['guard first', `import '${GUARD}'\nimport { a } from 'sdk'`, GUARD],
    ['indented earlier import', ` import { a } from 'sdk'\nimport '${GUARD}'`, 'sdk'],
    ['multi-line earlier import', `import {\n  a,\n} from 'sdk'\nimport '${GUARD}'`, 'sdk'],
    ['export-from loads first', `export * from 'sdk'\nimport '${GUARD}'`, 'sdk'],
    ['type-only import is skipped', `import type { T } from 'sdk'\nimport '${GUARD}'`, GUARD],
    ['shebang and comments are skipped', `#!/usr/bin/env node\n// note\nimport '${GUARD}'`, GUARD],
  ])('%s', (_name, source, expected) => {
    expect(firstModuleLoad(source)).toBe(expected)
  })
})

describe('SMI-7282 stdio servers load the stdout guard first', () => {
  it.each([
    ['@skillsmith/mcp-server', path.join(PACKAGES, 'mcp-server', 'src', 'index.ts')],
    ['doc-retrieval-mcp', path.join(PACKAGES, 'doc-retrieval-mcp', 'src', 'server.ts')],
  ])('%s', (_name, entry) => {
    expect(firstModuleLoad(readFileSync(entry, 'utf8'))).toBe(GUARD)
  })
})
