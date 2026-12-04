import { readFile as pReadFile } from 'node:fs/promises'
import { TARGET } from './lib/target'
import { withEncryptedReads } from '../../../lib/git-crypt-lock'
import { it, expect } from 'vitest'
it('an async allowance covers its own read', async () => {
  const text = await withEncryptedReads([TARGET], async () => pReadFile(TARGET, 'utf8'))
  expect(text.length).toBeGreaterThan(0)
})
