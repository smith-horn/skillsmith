import { openSync, closeSync } from 'node:fs'
import { TARGET } from './lib/target'
import { it } from 'vitest'
it('opens raw', () => {
  closeSync(openSync(TARGET, 'r'))
})
