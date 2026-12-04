import { TARGET } from './lib/target'
import { readDecrypted } from '../../../lib/git-crypt-lock'
import { it, expect } from 'vitest'
it('reads through the guard', () => {
  expect((readDecrypted(TARGET) ?? '').length).toBeGreaterThan(0)
})
