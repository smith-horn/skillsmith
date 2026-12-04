import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { TARGET_DIR } from './lib/target'
import { it, expect } from 'vitest'
it('lists (passes) then reads the first file (trips)', () => {
  const names = readdirSync(TARGET_DIR).sort()
  expect(names.length).toBeGreaterThan(0)
  expect(
    readFileSync(join(TARGET_DIR, names.find((n) => n.endsWith('.sql')) as string), 'utf8').length
  ).toBeGreaterThan(0)
})
