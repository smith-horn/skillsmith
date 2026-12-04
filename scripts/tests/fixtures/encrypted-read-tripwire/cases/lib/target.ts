// Targets for the tripwire fixtures: real files under this checkout's protected trees, chosen by the
// spawning test (listing a directory is not a read the tripwire cares about).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'

function need(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`fixture env ${name} not set (run via encrypted-read-tripwire.test.ts)`)
  return v
}
export const TARGET = need('TRIPWIRE_TARGET')
export const TARGET_B = need('TRIPWIRE_TARGET_B')
export const TARGET_DIR = need('TRIPWIRE_TARGET_DIR')
export const TARGET_NAME = need('TRIPWIRE_TARGET_NAME')
export const computedPath = (): string => join(TARGET_DIR, TARGET_NAME)
export const STATE_KEY = Symbol.for('skillsmith.encryptedReadTripwire')
const state = (): { records: unknown[] } | undefined =>
  (globalThis as unknown as Record<symbol, { records: unknown[] } | undefined>)[STATE_KEY]
export const records = (): unknown[] => state()?.records ?? []

/** A scratch directory that is removed when the calling test finishes (call it from inside a test), so fixture runs leave nothing behind. */
export function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tw-fixture-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
