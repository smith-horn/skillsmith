import { createReadStream } from 'node:fs'
import { TARGET } from './lib/target'
import { withEncryptedReadStream } from '../../../lib/git-crypt-lock'
import { it, expect } from 'vitest'
it('a stream allowance covers its own read', async () => {
  const s = withEncryptedReadStream(TARGET, () => createReadStream(TARGET))
  let n = 0
  await new Promise<void>((res, rej) => {
    s.on('data', (d) => {
      n += (d as Buffer).length
    })
      .on('close', () => res())
      .on('error', rej)
  })
  expect(n).toBeGreaterThan(0)
})
