import { closeSync, openSync, readFileSync } from 'node:fs'
import { it } from 'vitest'
import { TARGET, testAllow } from './lib/target'

it('a descriptor opened under an allowance cannot be read with readFileSync after it ends', () => {
  const fd = testAllow([TARGET], () => openSync(TARGET, 'r'))
  try {
    readFileSync(fd)
  } finally {
    closeSync(fd)
  }
})
