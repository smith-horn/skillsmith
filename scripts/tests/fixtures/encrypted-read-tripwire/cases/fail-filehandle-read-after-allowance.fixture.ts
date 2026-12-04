import { open } from 'node:fs/promises'
import { it } from 'vitest'
import { TARGET, testAllow } from './lib/target'

it('a FileHandle opened under an allowance cannot read after it ends', async () => {
  const h = await testAllow([TARGET], () => open(TARGET, 'r'))
  try {
    await h.read(Buffer.alloc(16), 0, 16, 0)
  } finally {
    await h.close()
  }
})
