import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { TARGET, testAllow } from './lib/target'

// A detached same-path read started inside the allowance runs after the thenable blew up: it must
// trip, which it only does if the allowance was cleared on that exit path.
async function afterThrowingThenable(thenable: unknown): Promise<void> {
  let late: Error | undefined
  let thrown: Error | undefined
  try {
    await testAllow([TARGET], () => {
      setTimeout(() => {
        try {
          readFileSync(TARGET)
        } catch (e) {
          late = e as Error
        }
      }, 30)
      return thenable
    })
  } catch (e) {
    thrown = e as Error
  }
  await new Promise((r) => setTimeout(r, 100))
  expect(thrown?.message).toBe('boom')
  expect(late?.message).toMatch(/encrypted-read-tripwire/)
}

it('a thenable whose then() throws synchronously leaves no allowance active', async () => {
  await afterThrowingThenable({
    then() {
      throw new Error('boom')
    },
  })
})

it('a thenable whose then getter throws leaves no allowance active', async () => {
  await afterThrowingThenable({
    get then(): never {
      throw new Error('boom')
    },
  })
})
