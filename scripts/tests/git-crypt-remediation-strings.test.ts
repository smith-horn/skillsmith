/**
 * SMI-5702 T11 (required by the plan's review): assert that no remediation
 * string anywhere in the codebase still says `--unset` near
 * `filter.git-crypt` — this is the executable twin of `audit:standards`
 * Check 61 (scripts/audit-standards.mjs, via the same
 * findGitCryptUnsetRemediations() helper), so a green unit suite and a
 * green CI gate can never silently disagree. Also carries the two direct
 * string assertions the plan calls out by name: rebase-worktree.sh's exit-2
 * remediation must point at `worktree-crypt.sh fix`, and .husky/pre-commit's
 * manual-recovery block must not still print the old cat-sentinel /
 * unquoted-smudge sequence.
 *
 * See docs/internal/implementation/smi-5702-worktree-git-crypt-filter-deadlock.md.
 */

import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error - .mjs helper has no typings
import * as remediation from '../audit-git-crypt-remediation-helpers.mjs'
import { readDecrypted } from './lib/git-crypt-lock.ts'

const { findGitCryptUnsetRemediations, isSuppressibleReadError } = remediation as {
  findGitCryptUnsetRemediations: (
    root: string,
    opts?: { readText?: (full: string) => string }
  ) => Array<{ file: string; line: number; text: string }>
  isSuppressibleReadError: (err: unknown) => boolean
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..')

// The scan reads every file in the repo as text, the two git-crypt trees included. Files there go
// through the guard (a declared lock reads as empty: ciphertext holds no remediation text; an
// undeclared lock throws); everything else is a plain read.
const ENCRYPTED_TREES = ['supabase/functions/', 'supabase/migrations/'].map((t) =>
  resolve(REPO_ROOT, t)
)
const readText = (full: string): string =>
  ENCRYPTED_TREES.some((t) => full.startsWith(t))
    ? (readDecrypted(full) ?? '')
    : readFileSync(full, 'utf8')

// A full recursive repo-root walk + readFileSync of every non-excluded file
// legitimately exceeds the 15s vitest.preset.ts default under normal
// multi-worktree-container contention (this repo's default dev workflow,
// CLAUDE.md § Default Execution Model) -- 60s matches the E2E convention
// (vitest.e2e.config.ts) rather than widening the global preset for one
// inherently I/O-heavy test.
const REPO_WALK_TIMEOUT_MS = 60_000

describe('SMI-5702 T11: no `--unset filter.git-crypt` remediation text anywhere', () => {
  it(
    'finds zero occurrences repo-wide outside historical plan docs and self-exempt explanatory comments',
    () => {
      const findings = findGitCryptUnsetRemediations(REPO_ROOT, { readText })
      expect(findings).toEqual([])
    },
    REPO_WALK_TIMEOUT_MS
  )
})

describe('SMI-5702: direct string assertions on the two most operator-visible remediation sites', () => {
  it('rebase-worktree.sh exit-2 remediation calls print_git_crypt_filter_remediation, not --unset', () => {
    const content = readFileSync(resolve(REPO_ROOT, 'scripts', 'rebase-worktree.sh'), 'utf8')

    // Isolate the exit-2 conflict-remediation block (between "REBASE
    // CONFLICT" and the "exit 2" that ends it) rather than the whole file,
    // so this assertion is scoped to the site the plan names explicitly.
    const start = content.indexOf('REBASE CONFLICT')
    const end = content.indexOf('exit 2', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const block = content.slice(start, end)

    // The block calls the shared helper (scripts/_lib.sh) rather than
    // inlining the "./scripts/worktree-crypt.sh fix <path>" text itself —
    // confirmed separately below by actually running the helper.
    expect(block).toContain('print_git_crypt_filter_remediation')
    expect(block).not.toContain('--unset')
  })

  it('print_git_crypt_filter_remediation() (the function rebase-worktree.sh calls) prints the safe one-liner', () => {
    const libScript = resolve(REPO_ROOT, 'scripts', '_lib.sh')
    // Pass libScript via env rather than interpolating it into the -c string:
    // JSON.stringify() only produces JS-string-safe quoting, not shell-safe
    // quoting -- it doesn't escape `$`, so a checkout path containing `$(...)`
    // would be live for bash's double-quote command substitution (CodeQL
    // #113 finding, verified by direct reproduction during SMI-5887).
    const result = execFileSync(
      'bash',
      ['-c', 'source "$LIB_SCRIPT"; print_git_crypt_filter_remediation /some/worktree'],
      { encoding: 'utf8', env: { ...process.env, LIB_SCRIPT: libScript } }
    )
    expect(result).toContain('./scripts/worktree-crypt.sh fix /some/worktree')
    expect(result).not.toContain('--unset')
  })

  it('.husky/pre-commit manual-recovery block has neither a bare cat sentinel nor an unquoted git-crypt smudge restore', () => {
    const content = readFileSync(resolve(REPO_ROOT, '.husky', 'pre-commit'), 'utf8')

    const start = content.indexOf('Auto-restore failed. Manual recovery:')
    const end = content.indexOf('Emergency bypass', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const block = content.slice(start, end)

    expect(block).not.toMatch(/filter\.git-crypt\.(smudge|clean)\s+cat/)
    expect(block).not.toMatch(/'git-crypt smudge'/)
    expect(block).toContain('worktree-crypt.sh fix')
  })
})

describe("SMI-7298: the scan suppresses only the default reader's not-a-readable-file errors", () => {
  const make = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'remediation-scan-'))
    writeFileSync(join(root, 'a.md'), 'filter.git-crypt\n--unset\n')
    return root
  }
  const cleanup: string[] = []
  afterAll(() => cleanup.forEach((d) => rmSync(d, { recursive: true, force: true })))

  it.each(['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES'])('%s is suppressible', (code) => {
    expect(isSuppressibleReadError(Object.assign(new Error('x'), { code }))).toBe(true)
  })

  it.each([
    ['EMFILE', Object.assign(new Error('x'), { code: 'EMFILE' })],
    ['EIO', Object.assign(new Error('x'), { code: 'EIO' })],
    ['EPERM', Object.assign(new Error('x'), { code: 'EPERM' })],
    ['a guard refusal (no code)', new Error('locked')],
    ['a non-error', 'ENOENT'],
    ['null', null],
  ])('%s is NOT suppressible', (_n, err) => {
    expect(isSuppressibleReadError(err)).toBe(false)
  })

  it("an injected reader's error always propagates, even a suppressible code", () => {
    const root = make()
    cleanup.push(root)
    for (const err of [
      Object.assign(new Error('enoent'), { code: 'ENOENT' }),
      new Error('refused'),
    ]) {
      expect(() =>
        findGitCryptUnsetRemediations(root, {
          readText: () => {
            throw err
          },
        })
      ).toThrow(err.message)
    }
  })

  it('CONTROL: the default reader scans, and an injected reader that works is used', () => {
    const root = make()
    cleanup.push(root)
    expect(findGitCryptUnsetRemediations(root).map((f) => f.file)).toEqual(['a.md'])
    expect(findGitCryptUnsetRemediations(root, { readText: () => 'nothing here' })).toEqual([])
  })
})
