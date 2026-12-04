import { readFileSync } from 'node:fs'
import { TARGET } from './lib/target'
import { withEncryptedReads } from '../../../lib/git-crypt-lock'
import { it, expect } from 'vitest'
it('a detached same-path read started inside an allowance trips after it settles', async () => {
  let detached: Error | undefined
  const inside = withEncryptedReads([TARGET], () => {
    setTimeout(() => {
      try {
        readFileSync(TARGET)
      } catch (e) {
        detached = e as Error
      }
    }, 40)
    return readFileSync(TARGET, 'utf8') // the covered read passes
  })
  expect(inside.length).toBeGreaterThan(0)
  await new Promise((r) => setTimeout(r, 120))
  expect(detached?.message).toMatch(/encrypted-read-tripwire/)
})
