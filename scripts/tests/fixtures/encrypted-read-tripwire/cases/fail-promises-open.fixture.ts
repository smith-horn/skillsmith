import { open as pOpen } from 'node:fs/promises'
import { TARGET } from './lib/target'
import { it } from 'vitest'
it('opens through fs/promises', async () => {
  const h = await pOpen(TARGET, 'r')
  await h.close()
})
