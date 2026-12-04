import { linkSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { TARGET, TARGET_DIR, records } from './lib/target'

it('KNOWN MISS: a hard link to a protected file has its own path and is not seen', () => {
  // Same filesystem as the target (a hard link cannot cross one): a directory in the repo root.
  const dir = mkdtempSync(join(TARGET_DIR, '..', '..', '.tw-hardlink-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const link = join(dir, 'link.sql')
  linkSync(TARGET, link)
  expect(readFileSync(link, 'utf8').length).toBeGreaterThan(0)
  expect(readFileSync(link).length).toBeGreaterThan(0)
  expect(records()).toHaveLength(0)
})
