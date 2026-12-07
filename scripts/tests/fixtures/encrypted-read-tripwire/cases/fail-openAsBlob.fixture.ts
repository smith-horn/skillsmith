import { openAsBlob } from 'node:fs'
import { TARGET } from './lib/target'
import { it, expect } from 'vitest'
it('opens as a blob', async () => {
  expect((await openAsBlob(TARGET)).size).toBeGreaterThan(0)
})
