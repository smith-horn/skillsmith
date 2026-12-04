import { readFile } from 'node:fs'
import { TARGET } from './lib/target'
import { it, expect } from 'vitest'
it('reads through a callback', async () => {
  const text = await new Promise<string>((res, rej) => {
    readFile(TARGET, 'utf8', (e, d) => (e ? rej(e) : res(d)))
  })
  expect(text.length).toBeGreaterThan(0)
})
