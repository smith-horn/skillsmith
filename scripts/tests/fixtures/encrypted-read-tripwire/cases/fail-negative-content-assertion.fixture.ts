import { readFileSync } from 'node:fs'
import { TARGET } from './lib/target'
import { it, expect } from 'vitest'
it('asserts absence on raw content', () => {
  expect(readFileSync(TARGET, 'utf8')).not.toMatch(/ZZZ_NEVER_PRESENT_ZZZ/)
})
