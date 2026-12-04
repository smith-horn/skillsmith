import { readFile as pReadFile } from 'node:fs/promises'
import { TARGET, testAllow } from './lib/target'
import { it, expect } from 'vitest'
it('an async allowance covers its own read', async () => {
  const text = await testAllow([TARGET], async () => pReadFile(TARGET, 'utf8'))
  expect(text.length).toBeGreaterThan(0)
})
