/**
 * SMI-7298 (ADR-186 section 5, plan D-2): the ONLY TypeScript place that knows the git-crypt header
 * bytes and the SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED declaration.
 *
 * A suite that asserts on `supabase/functions/**` or `supabase/migrations/**` content gets one of
 * three outcomes, never a guess:
 *   - decrypted                  -> run
 *   - ciphertext and declared    -> skip, with the reason in the test title
 *   - ciphertext and undeclared  -> THROW with remediation (a failed unlock must never read green)
 *
 * A file that is missing, unreadable, or not a regular file is none of those: it throws. "Could not
 * read" is never an answer about encryption (same rule as `scripts/ci/git-crypt-tree-state.mjs`,
 * whose open/read discipline this mirrors: one open, no symlink following, read to end of file).
 *
 * Do not re-implement any of this in a test. Read through `readDecrypted`, wrap suites in
 * `describeDecrypted`, and import encrypted modules through `importDecrypted` (a static import of
 * ciphertext fails at transform time, before any skip can run).
 *
 * @module scripts/tests/lib/git-crypt-lock
 */

import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { describe, it } from 'vitest'

// Module-private on purpose: a caller that needs these is re-implementing the guard. Nine bytes
// (NUL + GITCRYPT), the width every TypeScript reader has always checked; git-crypt-tree-state.mjs
// also checks the trailing NUL, which only differs for a synthetic fixture.
const HEADER = Buffer.from([0x00, 0x47, 0x49, 0x54, 0x43, 0x52, 0x59, 0x50, 0x54])
const EXPECT_LOCKED_ENV_VAR = 'SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED'
// No symlink following (ELOOP), never blocking on a FIFO.
const FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

export type EncryptedState = 'cipher' | 'plain' | 'empty'

// SMI-7298 Wave 3: the runtime tripwire (vitest.encrypted-read-tripwire.ts) publishes its allowance
// API on this global. Absent (a script outside vitest, a config without the setup file), every read
// below runs exactly as before.
interface Tripwire {
  allow<T>(paths: readonly string[], fn: () => T): T
  allowStream<S extends NodeJS.EventEmitter>(path: string, make: () => S): S
}
function tripwire(): Tripwire | undefined {
  return (globalThis as unknown as Record<symbol, Tripwire | undefined>)[
    Symbol.for('skillsmith.encryptedReadTripwire')
  ]
}

/**
 * Runs `fn` with the tripwire told that exactly `paths` may be read raw. The allowance is revoked as
 * soon as `fn` (or the promise it returns) settles; work it leaves running afterwards is not covered.
 */
export function withEncryptedReads<T>(paths: readonly string[], fn: () => T): T {
  const t = tripwire()
  return t ? t.allow(paths, fn) : fn()
}

/** As `withEncryptedReads`, for a stream: the allowance ends when the stream closes. */
export function withEncryptedReadStream<S extends NodeJS.EventEmitter>(
  path: string,
  make: () => S
): S {
  const t = tripwire()
  return t ? t.allowStream(path, make) : make()
}

function readWhole(path: string): Buffer {
  return withEncryptedReads([path], () => {
    const fd = openSync(path, FLAGS)
    try {
      if (!fstatSync(fd).isFile()) throw new Error(`not a regular file: ${path}`)
      return readFileSync(fd)
    } finally {
      closeSync(fd)
    }
  })
}

function stateOf(body: Buffer): EncryptedState {
  if (body.length === 0) return 'empty' // git-crypt leaves an empty file empty
  return body.subarray(0, HEADER.length).equals(HEADER) ? 'cipher' : 'plain'
}

/** Header-only state of one file. Throws on a missing, unreadable or non-regular file. */
export function encryptedState(path: string): EncryptedState {
  return stateOf(readWhole(path))
}

/** True only for the exact value `1`, the one the lane scripts write. */
export function lockDeclared(): boolean {
  return process.env[EXPECT_LOCKED_ENV_VAR] === '1'
}

function undeclaredError(path: string): Error {
  return new Error(
    `${path} is git-crypt-locked ciphertext but ${EXPECT_LOCKED_ENV_VAR} is not set. Treat this as an ` +
      'unlock failure, not a lock-state edge case (SMI-5984). Unlock the tree (git-crypt unlock) ' +
      'or, in a lane that is locked by design, declare it through scripts/ci/' +
      'declare-git-crypt-locked-by-design.sh; never export the variable by hand.'
  )
}

/**
 * Why a suite over `paths` must skip, or `null` when every path is decrypted. Throws when any path
 * is ciphertext and the lock was not declared, and on any path that cannot be classified.
 */
export function lockedSkipReason(paths: string | readonly string[]): string | null {
  const list = typeof paths === 'string' ? [paths] : paths
  // Classify every path before deciding: a later missing or unreadable path must throw whatever
  // came before it, so the outcome never depends on argument order.
  const locked = list.filter((p) => encryptedState(p) === 'cipher')
  if (locked.length === 0) return null
  if (!lockDeclared()) throw undeclaredError(locked[0])
  return `git-crypt locked (${EXPECT_LOCKED_ENV_VAR}=1)`
}

/**
 * Whole-file text, or `null` when it is ciphertext AND that was declared. Throws when it is
 * ciphertext and undeclared, or when it cannot be read.
 */
export function readDecrypted(path: string): string | null {
  const body = readWhole(path)
  if (stateOf(body) === 'cipher') {
    if (!lockDeclared()) throw undeclaredError(path)
    return null
  }
  return body.toString('utf8')
}

/**
 * Text of a file that the CALLER has already decided to read: the suite is skipped on a declared
 * lock (`describeDecrypted`, `it.skipIf(lockedSkipReason(...) !== null)`), or it never runs when the
 * tree is locked (supabase/functions tests are excluded by the root configs). Ciphertext throws
 * here even when the lock was declared, because reaching a read of a locked file means a skip is
 * missing; an undeclared lock throws with the unlock remediation. This is the conversion target for
 * a raw `readFileSync(path, 'utf8')` of an encrypted path.
 */
export function readUnlocked(path: string): string {
  const text = readDecrypted(path)
  if (text === null) {
    throw new Error(
      `${path} is git-crypt-locked (declared) but a read of it ran: skip the suite first, with ` +
        'describeDecrypted or it.skipIf(lockedSkipReason(path) !== null).'
    )
  }
  return text
}

/** `readUnlocked` for call sites that were `await readFile(path, 'utf8')`. */
export async function readUnlockedAsync(path: string): Promise<string> {
  return readUnlocked(path)
}

/**
 * A title that says WHY it is skipped, for the `describe.skipIf(locked)(lockedTitle(title, locked), ...)`
 * shape, where the caller already derived `locked` from a `readDecrypted` that returned null.
 */
export function lockedTitle(title: string, skipped: boolean): string {
  return skipped ? `${title} [skipped: git-crypt locked (${EXPECT_LOCKED_ENV_VAR}=1)]` : title
}

/** Registers a skipped suite whose title carries the reason, so a skip is visible in the report. */
export function registerLockedSkip(title: string, reason: string): void {
  describe.skip(`${title} [skipped: ${reason}]`, () => {
    it('skipped while the tree is locked', () => undefined)
  })
}

/**
 * `describe` that runs `fn` only when every path is decrypted. A declared lock registers a skipped
 * suite (the body never runs, so a body that reads at collection time is safe); an undeclared lock
 * throws at collection.
 */
export function describeDecrypted(
  paths: string | readonly string[],
  title: string,
  fn: () => void
): void {
  const reason = lockedSkipReason(paths)
  if (reason === null) describe(title, fn)
  else registerLockedSkip(title, reason)
}

/**
 * Conditional dynamic import of an encrypted module: `null` when the lock is declared (and a skipped
 * suite is registered under `title`), a throw when it is undeclared, otherwise the module. `path`
 * is the file to classify (repo-relative or absolute); `load` is the literal `() => import(...)`.
 */
export async function importDecrypted<T>(
  path: string,
  title: string,
  load: () => Promise<T>
): Promise<T | null> {
  const reason = lockedSkipReason(path)
  if (reason !== null) {
    registerLockedSkip(title, reason)
    return null
  }
  return load()
}
