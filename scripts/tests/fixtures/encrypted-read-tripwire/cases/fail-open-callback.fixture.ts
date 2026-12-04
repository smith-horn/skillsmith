import { open } from 'node:fs'
import { TARGET } from './lib/target'
import { it } from 'vitest'
it('opens through a callback', async () => {
  await new Promise<void>((res, rej) => {
    open(TARGET, 'r', (e) => (e ? rej(e) : res()))
  })
})
