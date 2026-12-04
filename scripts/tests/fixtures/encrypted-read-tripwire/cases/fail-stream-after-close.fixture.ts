import { createReadStream, readFileSync } from 'node:fs'
import { it, expect } from 'vitest'
import { TARGET, testAllowStream } from './lib/target'

it('a same-path read started inside an allowed stream trips once the stream has closed', async () => {
  let late: Error | undefined
  const s = testAllowStream(TARGET, () => {
    const stream = createReadStream(TARGET)
    // Runs in the stream's own async context, after the guard's close handler has revoked the allowance.
    stream.once('close', () =>
      setImmediate(() => {
        try {
          readFileSync(TARGET, 'utf8')
        } catch (e) {
          late = e as Error
        }
      })
    )
    return stream
  })
  await new Promise<void>((res, rej) => {
    s.on('data', () => undefined)
      .on('close', () => res())
      .on('error', rej)
  })
  await new Promise((r) => setTimeout(r, 50))
  expect(late?.message).toMatch(/encrypted-read-tripwire/)
})
