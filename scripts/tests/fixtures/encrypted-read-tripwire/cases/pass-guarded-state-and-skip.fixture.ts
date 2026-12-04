import { TARGET, TARGET_B } from './lib/target'
import { encryptedState, lockedSkipReason } from '../../../lib/git-crypt-lock'
import { it, expect } from 'vitest'
it('classifies through the guard', () => {
  expect(encryptedState(TARGET)).toBe('plain')
  expect(lockedSkipReason([TARGET, TARGET_B])).toBeNull()
})
