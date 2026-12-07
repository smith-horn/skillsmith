import { symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readDecrypted } from '../../../lib/git-crypt-lock'
import { TARGET_DIR, TARGET_NAME, records, scratchDir } from './lib/target'

it('KNOWN MISS: a symlink in a PARENT directory is followed by the guard (only the final component is not)', () => {
  const dirLink = join(scratchDir(), 'dir-link')
  symlinkSync(TARGET_DIR, dirLink)
  expect((readDecrypted(join(dirLink, TARGET_NAME)) ?? '').length).toBeGreaterThan(0)
  expect(records()).toHaveLength(0)
})
