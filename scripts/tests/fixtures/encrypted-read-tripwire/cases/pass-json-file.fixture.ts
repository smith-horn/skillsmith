import { readFileSync } from 'node:fs'
import { it, expect } from 'vitest'
it('reads package.json', () => {
  expect(JSON.parse(readFileSync('package.json', 'utf8')).name).toBeTruthy()
})
