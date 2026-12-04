import { createReadStream } from 'node:fs'
import { TARGET, testAllowStream } from './lib/target'
import { it, expect } from 'vitest'
it('a stream allowance covers its own read', async () => {
  const s = testAllowStream(TARGET, () => createReadStream(TARGET))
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
