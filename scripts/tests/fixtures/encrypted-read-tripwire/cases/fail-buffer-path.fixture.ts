import { readFileSync } from 'node:fs'
import { TARGET } from './lib/target'
import { it, expect } from 'vitest'
it('reads through a Buffer path', () => {
  expect(readFileSync(Buffer.from(TARGET)).length).toBeGreaterThan(0)
})
