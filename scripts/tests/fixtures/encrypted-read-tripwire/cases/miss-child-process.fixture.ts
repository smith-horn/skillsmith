import { TARGET, records } from './lib/target'
import { execFileSync } from 'node:child_process'
import { it, expect } from 'vitest'
it('KNOWN MISS: a child process reads it unseen', () => {
  const viaCat = execFileSync('cat', [TARGET])
  const viaNode = execFileSync(process.execPath, [
    '-e',
    'process.stdout.write(require("fs").readFileSync(process.argv[1]))',
    TARGET,
  ])
  expect(viaCat.length).toBeGreaterThan(0)
  expect(viaNode.length).toBe(viaCat.length)
  expect(records()).toHaveLength(0)
})
