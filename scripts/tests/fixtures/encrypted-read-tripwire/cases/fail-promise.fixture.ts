import { readFile as pReadFile } from 'node:fs/promises'
import { TARGET } from './lib/target'
import { it, expect } from 'vitest'
it('reads through fs/promises', async () => {
  expect((await pReadFile(TARGET, 'utf8')).length).toBeGreaterThan(0)
})
