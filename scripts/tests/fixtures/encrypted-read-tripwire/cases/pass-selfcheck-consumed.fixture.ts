import { records } from './lib/target'
import { it, expect } from 'vitest'
it('a clean file is not failed by the self-check record', () => {
  expect(records()).toHaveLength(0)
})
