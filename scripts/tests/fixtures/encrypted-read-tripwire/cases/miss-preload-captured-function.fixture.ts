import { expect, it } from 'vitest'
import { TARGET, records } from './lib/target'

// capture-preload.cjs runs via NODE_OPTIONS=--require BEFORE any setup file, so it holds the pristine
// readFileSync that the tripwire later replaces on the fs object.
const captured = (
  globalThis as unknown as Record<
    string,
    { readFileSync: (p: string, e: string) => string } | undefined
  >
).__twCapturedFs

it('KNOWN MISS: a function captured before install is not seen', () => {
  expect(captured, 'the --require preload did not run in this process').toBeDefined()
  expect(
    (captured as NonNullable<typeof captured>).readFileSync(TARGET, 'utf8').length
  ).toBeGreaterThan(0)
  expect(records()).toHaveLength(0)
})
