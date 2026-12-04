/**
 * @fileoverview SMI-7298 — the shared git-crypt guard resolves every lock state and never treats an
 * unreadable file as either locked or plaintext.
 */

import { describe, it, expect, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as guard from './git-crypt-lock.ts'
import {
  describeDecrypted,
  encryptedState,
  importDecrypted,
  lockedSkipReason,
  readDecrypted,
  readUnlocked,
  readUnlockedAsync,
} from './git-crypt-lock.ts'

const ENV_VAR = 'SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED'
const MAGIC = Buffer.from([0x00, 0x47, 0x49, 0x54, 0x43, 0x52, 0x59, 0x50, 0x54])
const dir = mkdtempSync(join(tmpdir(), 'smi7298-lock-'))
const cipher = join(dir, 'cipher.ts')
const plain = join(dir, 'plain.ts')
const empty = join(dir, 'empty.ts')
const link = join(dir, 'link.ts')
const sub = join(dir, 'a-directory')
writeFileSync(cipher, Buffer.concat([MAGIC, Buffer.from('ciphertext')]))
writeFileSync(plain, 'export const x = 1\n')
writeFileSync(empty, '')
symlinkSync(plain, link)
mkdirSync(sub)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function withDeclared<T>(declared: string | undefined, fn: () => T): T {
  const prior = process.env[ENV_VAR]
  if (declared === undefined) delete process.env[ENV_VAR]
  else process.env[ENV_VAR] = declared
  try {
    return fn()
  } finally {
    if (prior === undefined) delete process.env[ENV_VAR]
    else process.env[ENV_VAR] = prior
  }
}

// importDecrypted and describeDecrypted register suites, which is only legal at collection time,
// so the declared-lock outcomes are produced here and asserted below.
const declaredImport = await withDeclared('1', async () =>
  importDecrypted(cipher, 'declared import', async () => ({ loaded: true }))
)
const unlockedImport = await withDeclared(undefined, async () =>
  importDecrypted(plain, 'unlocked import', async () => ({ loaded: true }))
)
let describeRan = false
withDeclared('1', () =>
  describeDecrypted(cipher, 'declared describe body must not run', () => {
    describeRan = true
  })
)
withDeclared(undefined, () =>
  describeDecrypted(plain, 'unlocked describe body runs', () => {
    it('runs', () => expect(true).toBe(true))
  })
)

describe('SMI-7298 git-crypt-lock: three-way outcome', () => {
  it('encryptedState classifies cipher, plain and empty', () => {
    expect(encryptedState(cipher)).toBe('cipher')
    expect(encryptedState(plain)).toBe('plain')
    expect(encryptedState(empty)).toBe('empty')
  })

  it('unlocked: returns the text verbatim and no skip reason', () => {
    expect(withDeclared(undefined, () => readDecrypted(plain))).toBe('export const x = 1\n')
    expect(withDeclared(undefined, () => lockedSkipReason(plain))).toBeNull()
    expect(withDeclared('1', () => readDecrypted(plain))).toBe('export const x = 1\n')
  })

  it('locked AND declared: null / a reason naming the variable', () => {
    expect(withDeclared('1', () => readDecrypted(cipher))).toBeNull()
    expect(withDeclared('1', () => lockedSkipReason(cipher))).toContain(ENV_VAR)
  })

  it('locked but UNDECLARED throws with remediation, for every entry point', () => {
    expect(() => withDeclared(undefined, () => readDecrypted(cipher))).toThrow(/git-crypt-locked/)
    expect(() => withDeclared(undefined, () => lockedSkipReason(cipher))).toThrow(
      /declare-git-crypt-locked-by-design/
    )
    expect(() => withDeclared(undefined, () => describeDecrypted(cipher, 't', () => {}))).toThrow(
      /git-crypt-locked/
    )
  })

  it('only the exact value 1 declares a lock', () => {
    for (const v of ['', '0', 'true', 'yes', ' 1'])
      expect(() => withDeclared(v, () => readDecrypted(cipher))).toThrow(/git-crypt-locked/)
  })

  it('a missing file throws ENOENT: never locked, never plaintext', () => {
    const missing = join(dir, 'nope.ts')
    for (const decl of [undefined, '1'])
      for (const fn of [readDecrypted, lockedSkipReason, encryptedState])
        expect(() => withDeclared(decl, () => fn(missing))).toThrow(/ENOENT/)
  })

  it('a symlink and a directory are refused, never followed or read', () => {
    for (const bad of [link, sub])
      for (const fn of [readDecrypted, lockedSkipReason, encryptedState])
        expect(() => withDeclared('1', () => fn(bad))).toThrow()
  })

  it('a NUL-prefixed file that is not git-crypt is read, not reported as locked', () => {
    const f = join(dir, 'nul.sql')
    writeFileSync(f, Buffer.concat([Buffer.from([0]), Buffer.from('not git-crypt\n')]))
    expect(withDeclared('1', () => readDecrypted(f))).toContain('not git-crypt')
  })

  it('multiple paths: one ciphertext among decrypted files decides the outcome', () => {
    expect(withDeclared('1', () => lockedSkipReason([plain, cipher]))).toContain(ENV_VAR)
    expect(() => withDeclared(undefined, () => lockedSkipReason([plain, cipher]))).toThrow()
    expect(withDeclared(undefined, () => lockedSkipReason([plain, empty]))).toBeNull()
  })

  it('importDecrypted: null on a declared lock, the module otherwise', () => {
    expect(declaredImport).toBeNull()
    expect(unlockedImport).toEqual({ loaded: true })
  })

  it('describeDecrypted: a declared lock never runs the body', () => {
    expect(describeRan).toBe(false)
  })

  it('importDecrypted rejects (does not resolve null) on an undeclared lock', async () => {
    await expect(
      withDeclared(undefined, () => importDecrypted(cipher, 't', async () => 1))
    ).rejects.toThrow(/git-crypt-locked/)
  })
})

// SMI-7298 review round 1: the outcome of a multi-path check must not depend on argument order,
// and a loader failure must never become the null that means "declared lock".
describe('multi-path and loader failures', () => {
  const missing = join(dir, 'does-not-exist.sql')
  it.each([
    ['cipher then missing', [cipher, missing]],
    ['missing then cipher', [missing, cipher]],
    ['cipher then symlink', [cipher, link]],
    ['symlink then cipher', [link, cipher]],
    ['cipher then directory', [cipher, sub]],
  ])('declared lock, %s: throws instead of skipping', (_l, paths) => {
    expect(() => withDeclared('1', () => lockedSkipReason(paths))).toThrow()
  })

  it('undeclared lock, cipher then missing: the missing path is reported, not the lock', () => {
    expect(() => withDeclared(undefined, () => lockedSkipReason([cipher, missing]))).toThrow(
      /ENOENT/
    )
  })

  it('CONTROL: declared lock over two ciphertext paths skips, in either order', () => {
    expect(withDeclared('1', () => lockedSkipReason([cipher, cipher]))).toMatch(/git-crypt locked/)
  })

  it('a plaintext loader that rejects propagates its own error', async () => {
    const boom = new Error('SMI-7298 loader rejection')
    await expect(
      withDeclared(undefined, () =>
        importDecrypted(plain, 'loader rejection must not register a skip', async () => {
          throw boom
        })
      )
    ).rejects.toBe(boom)
  })
})

describe('readUnlocked / readUnlockedAsync: the conversion target for a raw utf8 read', () => {
  it('returns the text verbatim, sync and async', async () => {
    expect(withDeclared(undefined, () => readUnlocked(plain))).toBe('export const x = 1\n')
    expect(await withDeclared(undefined, () => readUnlockedAsync(plain))).toBe(
      'export const x = 1\n'
    )
  })

  it('ciphertext throws whether or not the lock was declared: a read ran that a skip should have prevented', () => {
    expect(() => withDeclared(undefined, () => readUnlocked(cipher))).toThrow(/not set/)
    expect(() => withDeclared('1', () => readUnlocked(cipher))).toThrow(/skip the suite first/)
  })

  it('the async form rejects rather than returning null', async () => {
    await expect(withDeclared('1', () => readUnlockedAsync(cipher))).rejects.toThrow(
      /skip the suite first/
    )
    await expect(readUnlockedAsync(join(dir, 'missing.ts'))).rejects.toThrow(/ENOENT/)
  })
})

describe('the guard exports no generic way to read an encrypted path', () => {
  it('its runtime exports are exactly the lock-checking entry points', () => {
    // A generic `withEncryptedReads(paths, fn)` would let any test wrap a raw read that never checks
    // the lock (ciphertext would come back as source on a locked tree). The read channel stays private.
    expect(Object.keys(guard).sort()).toEqual([
      'describeDecrypted',
      'encryptedState',
      'importDecrypted',
      'lockDeclared',
      'lockedSkipReason',
      'lockedTitle',
      'readDecrypted',
      'readUnlocked',
      'readUnlockedAsync',
      'registerLockedSkip',
    ])
  })
})
