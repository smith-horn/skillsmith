import { createReadStream } from 'node:fs'
import { TARGET } from './lib/target'
import { it, expect } from 'vitest'
it('reads through a stream', async () => {
  const chunks: Buffer[] = []
  await new Promise<void>((res, rej) => {
    createReadStream(TARGET)
      .on('data', (d) => chunks.push(d as Buffer))
      .on('end', () => res())
      .on('error', rej)
  })
  expect(chunks.length).toBeGreaterThan(0)
})
