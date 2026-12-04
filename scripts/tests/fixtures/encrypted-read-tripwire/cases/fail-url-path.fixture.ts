import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { TARGET } from './lib/target'
import { it, expect } from 'vitest'
it('reads through a file URL', () => {
  expect(readFileSync(pathToFileURL(TARGET)).length).toBeGreaterThan(0)
})
