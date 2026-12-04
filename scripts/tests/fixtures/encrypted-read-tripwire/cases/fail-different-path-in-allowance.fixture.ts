import { readFileSync } from 'node:fs'
import { TARGET, TARGET_B, testAllow } from './lib/target'
import { it, expect } from 'vitest'
it('an allowance for A does not cover B', () => {
  testAllow([TARGET], () => {
    expect(readFileSync(TARGET_B).length).toBeGreaterThan(0)
  })
})
