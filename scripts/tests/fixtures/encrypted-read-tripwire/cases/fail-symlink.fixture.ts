import { readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { TARGET, scratchDir } from './lib/target'
import { it, expect } from 'vitest'
it('reads through a symlink', () => {
  const dir = scratchDir()
  const link = join(dir, 'link.sql')
  symlinkSync(TARGET, link)
  expect(readFileSync(link, 'utf8').length).toBeGreaterThan(0)
})
