import { readFileSync } from 'node:fs'
import { computedPath } from './lib/target'
import { it, expect } from 'vitest'
it('reads an env-computed path raw', () => {
  expect(readFileSync(computedPath(), 'utf8').length).toBeGreaterThan(0)
})
