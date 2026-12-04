import { expect, it } from 'vitest'
import { TARGET, records } from './lib/target'

// process.binding('fs') is the internal binding that readFileSync calls underneath; the tripwire
// patches fs functions, never the binding, so reads through it are not seen.
const binding = (
  process as unknown as {
    binding(name: string): { readFileUtf8(path: string, flags: number): string }
  }
).binding('fs')

it('KNOWN MISS: process.binding fs (the internal fs binding, never patched) is not seen', () => {
  expect(binding.readFileUtf8(TARGET, 0).length).toBeGreaterThan(0)
  expect(records()).toHaveLength(0)
})
