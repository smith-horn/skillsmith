import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { lockedSkipReason, readDecrypted } from '../../../lib/git-crypt-lock'
import { scratchDir } from './lib/target'

// The lock check lives in the GUARD, on the bytes the tripwire's closed read channel returns: the
// channel itself checks nothing. A ciphertext file reads as null when the lock was declared and
// throws when it was not.
const MAGIC = Buffer.from([0x00, 0x47, 0x49, 0x54, 0x43, 0x52, 0x59, 0x50, 0x54])
const VAR = 'SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED'

function withDeclared<T>(value: string | undefined, fn: () => T): T {
  const prior = process.env[VAR]
  if (value === undefined) delete process.env[VAR]
  else process.env[VAR] = value
  try {
    return fn()
  } finally {
    if (prior === undefined) delete process.env[VAR]
    else process.env[VAR] = prior
  }
}

it('readDecrypted: a declared lock returns null, an undeclared lock throws, plaintext reads', () => {
  const dir = scratchDir()
  const cipher = join(dir, 'cipher.sql')
  const plain = join(dir, 'plain.sql')
  writeFileSync(cipher, Buffer.concat([MAGIC, Buffer.from('xxxx')]))
  writeFileSync(plain, 'select 1;\n')
  expect(withDeclared('1', () => readDecrypted(cipher))).toBeNull()
  expect(() => withDeclared(undefined, () => readDecrypted(cipher))).toThrow(/not set/)
  expect(withDeclared(undefined, () => readDecrypted(plain))).toBe('select 1;\n')
  expect(withDeclared('1', () => lockedSkipReason(cipher))).toMatch(/locked/)
  expect(() => withDeclared(undefined, () => lockedSkipReason(cipher))).toThrow(/not set/)
})
