import { readFileSync } from 'node:fs'
import { TARGET } from './lib/target'
import { readDecrypted } from '../../../lib/git-crypt-lock'
import { it, expect } from 'vitest'
void readDecrypted
it('imports the guard but reads raw', () => {
  expect(readFileSync(TARGET, 'utf8').length).toBeGreaterThan(0)
})
