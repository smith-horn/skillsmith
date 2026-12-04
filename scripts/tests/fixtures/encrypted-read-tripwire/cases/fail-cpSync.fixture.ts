import { cpSync } from 'node:fs'
import { join } from 'node:path'
import { TARGET, scratchDir } from './lib/target'
import { it } from 'vitest'
it('cp copies out', () => {
  cpSync(TARGET, join(scratchDir(), 'x.sql'))
})
