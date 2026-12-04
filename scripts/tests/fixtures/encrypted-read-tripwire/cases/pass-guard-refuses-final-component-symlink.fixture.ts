import { symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readDecrypted } from '../../../lib/git-crypt-lock'
import { TARGET, scratchDir } from './lib/target'

it('the guard never follows a symlink as the FINAL path component, even one that points at a protected file', () => {
  const link = join(scratchDir(), 'link.sql')
  symlinkSync(TARGET, link)
  expect(() => readDecrypted(link)).toThrow(/ELOOP|symbolic link/i)
})
