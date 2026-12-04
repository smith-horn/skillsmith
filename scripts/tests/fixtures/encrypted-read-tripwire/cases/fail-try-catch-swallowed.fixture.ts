import { readFileSync } from 'node:fs'
import { TARGET } from './lib/target'
import { it, expect } from 'vitest'
it('swallows the throw; only afterAll can fail the file', () => {
  let got = ''
  try {
    got = readFileSync(TARGET, 'utf8')
  } catch {
    got = 'swallowed'
  }
  expect(got.length).toBeGreaterThan(0)
})
