import { readFileSync } from 'node:fs'
import { computedPath as viaHelper } from './lib/target'
import { it, expect } from 'vitest'
it('reads a path built in another module', () => {
  expect(readFileSync(viaHelper()).length).toBeGreaterThan(0)
})
