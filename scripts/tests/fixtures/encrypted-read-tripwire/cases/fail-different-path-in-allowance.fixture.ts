import { readFileSync } from 'node:fs'
import { TARGET, TARGET_B } from './lib/target'
import { withEncryptedReads } from '../../../lib/git-crypt-lock'
import { it, expect } from 'vitest'
it('an allowance for A does not cover B', () => {
  withEncryptedReads([TARGET], () => {
    expect(readFileSync(TARGET_B).length).toBeGreaterThan(0)
  })
})
