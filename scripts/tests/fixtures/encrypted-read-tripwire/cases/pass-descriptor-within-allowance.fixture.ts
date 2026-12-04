import { closeSync, openSync, readSync } from 'node:fs'
import { expect, it } from 'vitest'
import { TARGET, testAllow } from './lib/target'

it('a descriptor may be read while its allowance is still active', () => {
  const n = testAllow([TARGET], () => {
    const fd = openSync(TARGET, 'r')
    try {
      return readSync(fd, Buffer.alloc(16), 0, 16, 0)
    } finally {
      closeSync(fd)
    }
  })
  expect(n).toBeGreaterThan(0)
})
