import { openSync } from 'node:fs'
import { expect, it } from 'vitest'
import { TARGET } from './lib/target'

it('a descriptor opened raw is refused at the open, so there is nothing to read afterwards', () => {
  let fd: number | undefined
  let thrown: Error | undefined
  try {
    fd = openSync(TARGET, 'r')
  } catch (e) {
    thrown = e as Error
  }
  expect(fd).toBeUndefined()
  expect(thrown?.message).toMatch(/encrypted-read-tripwire/)
})
