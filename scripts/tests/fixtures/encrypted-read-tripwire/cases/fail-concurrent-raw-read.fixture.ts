import { readFileSync } from 'node:fs'
import { TARGET } from './lib/target'
import { withEncryptedReads } from '../../../lib/git-crypt-lock'
import { it, expect } from 'vitest'
it('a raw read of the same path while a guarded async read is open still trips', async () => {
  const guarded = withEncryptedReads([TARGET], async () => {
    await new Promise((r) => setTimeout(r, 60))
    return 1
  })
  let raw: Error | undefined
  try {
    readFileSync(TARGET)
  } catch (e) {
    raw = e as Error
  }
  await guarded
  expect(raw?.message).toMatch(/encrypted-read-tripwire/)
})
