import { copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { TARGET, scratchDir } from './lib/target'
import { it } from 'vitest'
it('copies out', () => {
  copyFileSync(TARGET, join(scratchDir(), 'x.sql'))
})
