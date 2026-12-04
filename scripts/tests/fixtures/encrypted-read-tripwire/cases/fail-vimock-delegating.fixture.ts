import { TARGET } from './lib/target'
import { readFileSync as mockedRead } from 'node:fs'
import { it, expect, vi } from 'vitest'
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
}))
it('reads through a vi.mock(node:fs) that delegates to the real module', () => {
  expect(mockedRead(TARGET).length).toBeGreaterThan(0)
})
