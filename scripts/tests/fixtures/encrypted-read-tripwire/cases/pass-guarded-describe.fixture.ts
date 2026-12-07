import { TARGET } from './lib/target'
import { describeDecrypted } from '../../../lib/git-crypt-lock'
import { it, expect } from 'vitest'
let ran = false
describeDecrypted(TARGET, 'guarded describe', () => {
  it('runs', () => {
    ran = true
  })
})
it('the guarded body ran', () => {
  expect(ran).toBe(true)
})
