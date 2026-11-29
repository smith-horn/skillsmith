/**
 * SMI-7282: the stdout guard only protects modules that load after it. ES
 * modules evaluate imports in order, so it must be server.ts's first import.
 * The guard itself is tested in core (stdout-guard.test.ts) and end to end in
 * mcp-server's spawn test; this pins that doc-retrieval loads it first.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'server.ts')

function importLines(source: string): string[] {
  return source.split('\n').filter((line) => /^import\s/.test(line))
}

describe('SMI-7282 stdout guard import order', () => {
  it('server.ts imports the stdout guard before anything else', () => {
    const imports = importLines(readFileSync(SERVER, 'utf8'))
    // Presence control: the scan found the file's imports at all.
    expect(imports.length).toBeGreaterThan(3)
    expect(imports[0]).toBe("import '@skillsmith/core/stdio/install'")
  })
})
