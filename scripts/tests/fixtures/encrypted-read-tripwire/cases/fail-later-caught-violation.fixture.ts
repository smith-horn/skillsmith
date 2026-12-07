import { readFileSync } from 'node:fs'
import { TARGET, records } from './lib/target'
import { it, expect } from 'vitest'
it('a caught violation AFTER the install self-check still fails this file', () => {
  expect(records()).toHaveLength(0) // the self-check record was consumed
  try {
    readFileSync(TARGET)
  } catch {
    /* swallowed */
  }
  expect(records()).toHaveLength(1)
})
