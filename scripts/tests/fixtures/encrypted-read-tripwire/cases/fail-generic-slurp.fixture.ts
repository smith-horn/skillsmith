import { readFileSync } from 'node:fs'
import { TARGET } from './lib/target'
import { it, expect } from 'vitest'
function slurp(p: string): string {
  return readFileSync(p, 'utf8')
}
it('reads through a generic helper', () => {
  expect(slurp(TARGET).length).toBeGreaterThan(0)
})
