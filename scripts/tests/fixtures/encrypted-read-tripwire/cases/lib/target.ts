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
interface TripwireState {
  records: unknown[]
  allow<T>(paths: readonly string[], fn: () => T): T
  allowStream<S extends NodeJS.EventEmitter>(path: string, make: () => S): S
}
const state = (): TripwireState =>
  (globalThis as unknown as Record<symbol, TripwireState>)[STATE_KEY]
export const records = (): unknown[] => state()?.records ?? []

// TEST-ONLY route to the allowance mechanism: the tripwire's own process global, the same state the
// guard reaches privately. The guard module exports no generic allowance (a raw read inside one
// would never check the lock), so the allowance-mechanics fixtures come here instead.
export const testAllow = <T>(paths: readonly string[], fn: () => T): T => state().allow(paths, fn)
export const testAllowStream = <S extends NodeJS.EventEmitter>(path: string, make: () => S): S =>
  state().allowStream(path, make)

/** A scratch directory that is removed when the calling test finishes (call it from inside a test), so fixture runs leave nothing behind. */
export function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tw-fixture-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
