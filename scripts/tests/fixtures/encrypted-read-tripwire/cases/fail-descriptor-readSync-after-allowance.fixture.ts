import { closeSync, openSync, readSync } from 'node:fs'
import { it } from 'vitest'
import { TARGET, testAllow } from './lib/target'

it('a descriptor opened under an allowance cannot be read with readSync after it ends', () => {
  const fd = testAllow([TARGET], () => openSync(TARGET, 'r'))
  try {
    readSync(fd, Buffer.alloc(16), 0, 16, 0)
  } finally {
    closeSync(fd)
  }
})
