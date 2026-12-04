import { TARGET } from './lib/target'
import { it, expect, vi } from 'vitest'
it('reads through vi.importActual', async () => {
  const real = await vi.importActual<typeof import('node:fs')>('node:fs')
  expect(real.readFileSync(TARGET).length).toBeGreaterThan(0)
})
