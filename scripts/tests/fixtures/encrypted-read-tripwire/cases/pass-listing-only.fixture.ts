import { readdirSync, existsSync, statSync } from 'node:fs'
import { TARGET, TARGET_DIR } from './lib/target'
import { it, expect } from 'vitest'
it('lists and stats but never opens', () => {
  expect(readdirSync(TARGET_DIR).length).toBeGreaterThan(0)
  expect(statSync(TARGET).isFile()).toBe(true)
  expect(existsSync(TARGET)).toBe(true)
})
