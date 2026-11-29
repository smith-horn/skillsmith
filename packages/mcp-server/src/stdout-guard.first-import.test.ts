/**
 * SMI-7282: the stdout guard only protects modules that load after it. ES
 * modules evaluate imports in order, so it must be index.ts's first import.
 * The spawn test exercises the guard inside main(), where any import position
 * would pass; this pins the ordering that main() can't observe.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const INDEX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.ts')

function importLines(source: string): string[] {
  return source.split('\n').filter((line) => /^import\s/.test(line))
}

describe('SMI-7282 stdout guard import order', () => {
  it('index.ts imports the stdout guard before anything else', () => {
    const imports = importLines(readFileSync(INDEX, 'utf8'))
    // Presence control: the scan found the file's imports at all.
    expect(imports.length).toBeGreaterThan(10)
    expect(imports[0]).toBe("import '@skillsmith/core/stdio/install'")
  })
})
