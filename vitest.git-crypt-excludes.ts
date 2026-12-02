// SMI-7298 (ADR-186): the ONE place the root vitest configs decide whether the git-crypt trees are
// readable. Both vitest.config.ts and vitest.config.root-tests.ts call encryptedTestExcludes();
// before this, each carried its own copy of a single-file sentinel check (SMI-4221, SMI-5617).
//
// Lock state is the whole of both encrypted trees, not one sentinel file, decided with the same
// rules as scripts/ci/git-crypt-tree-state.mjs (the lane scripts): every file in
// supabase/functions and supabase/migrations is opened once, never through a symlink, and read
// to the end; an empty file says nothing. It walks the directories instead of asking
// `git ls-files`, because a worktree's container has no usable `.git`, and a config that cannot
// load there would take every test run with it. tests/ci/vitest-git-crypt-excludes.test.ts pins
// that the two agree on every state.
//
// On a locked tree the supabase/functions test files are excluded, as before. What changed:
//   - GITHUB_ACTIONS=true, tree is ciphertext and the lock was NOT declared
//     (SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=1, written only by the lane scripts): config load
//     THROWS. A trusted lane that failed to unlock must not turn into a smaller green run.
//   - GITHUB_ACTIONS=true and the tree is MIXED or UNREADABLE: throws, declared or not.
//   - Anywhere else (a developer machine) it keeps excluding and prints one line saying why.
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type EncryptedTreeState = 'PLAINTEXT' | 'CIPHERTEXT' | 'MIXED' | 'MISSING' | 'UNREADABLE'

const TREES = ['supabase/functions', 'supabase/migrations'] as const
const HEADER = Buffer.from('\0GITCRYPT\0', 'latin1')
const FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
// Never tracked, so never part of what the lane scripts classify.
const IGNORED = new Set(['node_modules', '.git', '.DS_Store'])
const DECLARATION = 'SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED'

const REPO_ROOT = fileURLToPath(new URL('.', import.meta.url))

class Unreadable extends Error {}

function classify(path: string): 'cipher' | 'plain' | 'empty' {
  const fd = openSync(path, FLAGS)
  try {
    if (!fstatSync(fd).isFile()) throw new Unreadable(`not a regular file: ${path}`)
    const body = readFileSync(fd)
    if (body.length === 0) return 'empty'
    return body.subarray(0, HEADER.length).equals(HEADER) ? 'cipher' : 'plain'
  } finally {
    closeSync(fd)
  }
}

function walk(dir: string, tally: { cipher: number; plain: number; inTree: number }): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED.has(entry.name)) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(path, tally)
      continue
    }
    const kind = classify(path) // a symlink or other non-file fails the open or the type check
    if (kind === 'cipher') tally.cipher++
    if (kind === 'plain') tally.plain++
    if (kind !== 'empty') tally.inTree++
  }
}

/** The state of both encrypted trees under `root`, by the lane scripts' rules. Never throws. */
export function encryptedTreeState(root: string = REPO_ROOT): EncryptedTreeState {
  let cipher = 0
  let plain = 0
  try {
    for (const tree of TREES) {
      const tally = { cipher: 0, plain: 0, inTree: 0 }
      walk(join(root, tree), tally)
      if (tally.inTree === 0) return 'MISSING'
      cipher += tally.cipher
      plain += tally.plain
    }
  } catch (err) {
    const e = err as NodeJS.ErrnoException
    return e.code === 'ENOENT' && e.syscall === 'scandir' ? 'MISSING' : 'UNREADABLE'
  }
  if (cipher === 0) return 'PLAINTEXT'
  return plain === 0 ? 'CIPHERTEXT' : 'MIXED'
}

export interface ExcludeOptions {
  root?: string
  env?: Record<string, string | undefined>
  log?: (line: string) => void
}

/** The vitest `exclude` globs for the encrypted tests, or a throw on a lane that must be unlocked. */
export function encryptedTestExcludes(opts: ExcludeOptions = {}): string[] {
  const env = opts.env ?? process.env
  const log = opts.log ?? ((line: string) => console.warn(line))
  const state = encryptedTreeState(opts.root)
  const inCi = env.GITHUB_ACTIONS === 'true'
  const declared = env[DECLARATION] === '1'

  if (state === 'PLAINTEXT' || state === 'MISSING') return []

  if (state === 'CIPHERTEXT' && declared) return ['supabase/functions/**']

  if (inCi) {
    throw new Error(
      state === 'CIPHERTEXT'
        ? `[vitest] the git-crypt trees are ciphertext on a CI run that did not declare a lock ` +
            `(${DECLARATION} is not 1). Unlock git-crypt, or, for a lane that is locked by design, ` +
            'call scripts/ci/declare-git-crypt-locked-by-design.sh before vitest. Refusing to run ' +
            'a smaller suite and report it green.'
        : `[vitest] the git-crypt trees are ${state}, which no lane declares. Refusing to run.`
    )
  }
  log(
    `[vitest] supabase/functions test paths excluded: the git-crypt trees are ${state}` +
      (state === 'CIPHERTEXT' ? ' (locked; run `git-crypt unlock` to include them)' : '')
  )
  return ['supabase/functions/**']
}
