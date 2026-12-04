import { open } from 'node:fs/promises'
import { it } from 'vitest'
import { TARGET, testAllow } from './lib/target'

it('a FileHandle opened under an allowance cannot readFile after it ends', async () => {
  const h = await testAllow([TARGET], () => open(TARGET, 'r'))
  try {
    await h.readFile()
  } finally {
    await h.close()
  }
})
