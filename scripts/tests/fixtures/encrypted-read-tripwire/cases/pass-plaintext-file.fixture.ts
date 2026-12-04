import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { scratchDir } from './lib/target'
it('reads an unprotected file', () => {
  const p = join(scratchDir(), 'a.txt')
  writeFileSync(p, 'hello')
  expect(readFileSync(p, 'utf8')).toBe('hello')
})
