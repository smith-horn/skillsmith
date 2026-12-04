import { TARGET } from './lib/target'
import { importDecrypted } from '../../../lib/git-crypt-lock'
import { it, expect } from 'vitest'
it('imports through the guard', async () => {
  const mod = await importDecrypted(TARGET, 'x', () => import('./lib/target'))
  expect(mod?.TARGET).toBe(TARGET)
})
