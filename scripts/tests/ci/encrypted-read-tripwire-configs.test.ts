/**
 * SMI-7298 (ADR-186 section 5): every committed vitest config installs the encrypted-read tripwire.
 *
 * A config that neither spreads the shared preset nor names the tripwire would run its tests with no
 * guard at all, and nothing else would say so. The preset itself must list the tripwire first, so it
 * is installed before any other setup file can read.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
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

/** True when the config text installs the tripwire: via the shared preset, or by naming its file. */
export function installsTripwire(text: string): boolean {
  return (
    /\bsharedTestConfig\b/.test(text) ||
    /from\s+['"][./]*vitest\.preset(?:\.ts)?['"]/.test(text) ||
    /vitest\.encrypted-read-tripwire\.ts/.test(text)
  )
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

  it.each(found)('%s', (file) => {
    expect(installsTripwire(readFileSync(join(ROOT, file), 'utf8'))).toBe(true)
  })

  it('the shared preset lists the tripwire first', () => {
    expect((sharedTestConfig.setupFiles as string[])[0]).toBe(ENCRYPTED_READ_TRIPWIRE_FILE)
  })
})
