import { expect, it } from 'vitest'
import { TARGET, records } from './lib/target'

// The tripwire installs before any test module loads, so a test cannot capture a pristine
// readFileSync; the internal fs binding is the same thing a function captured earlier would call.
const binding = (
  process as unknown as {
    binding(name: string): { readFileUtf8(path: string, flags: number): string }
  }
).binding('fs')

it('KNOWN MISS: a function captured before install (the internal fs binding) is not seen', () => {
  expect(binding.readFileUtf8(TARGET, 0).length).toBeGreaterThan(0)
  expect(records()).toHaveLength(0)
})
