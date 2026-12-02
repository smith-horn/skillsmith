/**
 * SMI-7298 (ADR-186 D-2, config throw): the lock decision both root vitest configs share.
 *
 * Two things are pinned. (1) The git-free walk the configs use agrees with the lane scripts'
 * `git ls-files` classifier (scripts/ci/git-crypt-tree-state.mjs) on every state both can see. (2) The
 * decision table: a locked tree that the lane did not declare throws at config load under
 * GITHUB_ACTIONS, and only there; a declared lock excludes quietly.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { encryptedTestExcludes, encryptedTreeState } from '../../../vitest.git-crypt-excludes'
import { CIPHER_BODY, REPO_ROOT, gitAdd } from './git-crypt-lane.helpers'

const STATE_SCRIPT = join(REPO_ROOT, 'scripts', 'ci', 'git-crypt-tree-state.mjs')
const FN = 'supabase/functions/_shared/cors.ts'
const MIG = 'supabase/migrations/20260101000000_x.sql'
const PLAIN = '// plain\nselect 1;\n'
const scratch: string[] = []
afterAll(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })))

type Files = Array<[string, Buffer | string]>
function fixture(files: Files, links: Array<[string, string]> = []): string {
  const root = mkdtempSync(join(tmpdir(), 'smi7298-cfg-'))
  scratch.push(root)
  for (const [rel, body] of files) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), body)
  }
  for (const [rel, target] of links) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    symlinkSync(target, join(root, rel))
  }
  gitAdd(root)
  return root
}
const scriptState = (root: string): string =>
  spawnSync('node', [STATE_SCRIPT], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
  }).stdout.trim()

const CASES: Array<[string, Files, Array<[string, string]>, string]> = [
  [
    'PLAINTEXT',
    [
      [FN, PLAIN],
      [MIG, PLAIN],
    ],
    [],
    'PLAINTEXT',
  ],
  [
    'CIPHERTEXT',
    [
      [FN, CIPHER_BODY],
      [MIG, CIPHER_BODY],
    ],
    [],
    'CIPHERTEXT',
  ],
  [
    'MIXED (migration still ciphertext)',
    [
      [FN, PLAIN],
      [MIG, CIPHER_BODY],
    ],
    [],
    'MIXED',
  ],
  [
    'MIXED (a second function is plaintext)',
    [
      [FN, CIPHER_BODY],
      [MIG, CIPHER_BODY],
      ['supabase/functions/b/index.ts', PLAIN],
    ],
    [],
    'MIXED',
  ],
  ['MISSING (no migrations at all)', [[FN, CIPHER_BODY]], [], 'MISSING'],
  [
    'UNREADABLE (a tracked symlink)',
    [
      [FN, CIPHER_BODY],
      [MIG, CIPHER_BODY],
    ],
    [['supabase/functions/link.ts', FN]],
    'UNREADABLE',
  ],
]

describe('the config walk agrees with the lane scripts', () => {
  it.each(CASES)('%s', (_label, files, links, expected) => {
    const root = fixture(files, links)
    expect(scriptState(root)).toBe(expected)
    expect(encryptedTreeState(root)).toBe(expected)
  })

  it('an empty file says nothing about encryption (git-crypt leaves it empty)', () => {
    const root = fixture([
      [FN, CIPHER_BODY],
      [MIG, CIPHER_BODY],
      ['supabase/functions/e/.gitkeep', ''],
    ])
    expect(scriptState(root)).toBe('CIPHERTEXT')
    expect(encryptedTreeState(root)).toBe('CIPHERTEXT')
  })

  it('a text file that merely says GITCRYPT is plaintext', () => {
    const root = fixture([
      [FN, 'GITCRYPT\n'],
      [MIG, 'GITCRYPT\n'],
    ])
    expect(encryptedTreeState(root)).toBe('PLAINTEXT')
  })
})

describe('untracked files: where the config walk and the lane reader differ on purpose', () => {
  it('an untracked plaintext file in a ciphertext tree is MIXED to the config and throws on CI', () => {
    const root = fixture([
      [FN, CIPHER_BODY],
      [MIG, CIPHER_BODY],
    ])
    writeFileSync(join(root, 'supabase/functions/untracked.ts'), PLAIN)
    expect(scriptState(root)).toBe('CIPHERTEXT')
    expect(encryptedTreeState(root)).toBe('MIXED')
    expect(() =>
      encryptedTestExcludes({
        root,
        env: { GITHUB_ACTIONS: 'true', SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED: '1' },
        log: () => undefined,
      })
    ).toThrow(/MIXED/)
  })
})

describe('encryptedTestExcludes decision table', () => {
  const run = (
    files: Files,
    env: Record<string, string | undefined>
  ): { excludes?: string[]; error?: string; logged: string[] } => {
    const logged: string[] = []
    try {
      return {
        excludes: encryptedTestExcludes({ root: fixture(files), env, log: (l) => logged.push(l) }),
        logged,
      }
    } catch (e) {
      return { error: (e as Error).message, logged }
    }
  }
  const LOCKED: Files = [
    [FN, CIPHER_BODY],
    [MIG, CIPHER_BODY],
  ]
  const UNLOCKED: Files = [
    [FN, PLAIN],
    [MIG, PLAIN],
  ]
  const MIXED: Files = [
    [FN, PLAIN],
    [MIG, CIPHER_BODY],
  ]
  const GHA = { GITHUB_ACTIONS: 'true' }
  const DECLARED = { SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED: '1' }

  it('unlocked: nothing excluded, with or without CI, declared or not', () => {
    for (const env of [{}, GHA, DECLARED, { ...GHA, ...DECLARED }])
      expect(run(UNLOCKED, env)).toEqual({ excludes: [], logged: [] })
  })

  it('locked and declared: excluded quietly, in CI and out of it', () => {
    for (const env of [DECLARED, { ...GHA, ...DECLARED }])
      expect(run(LOCKED, env)).toEqual({ excludes: ['supabase/functions/**'], logged: [] })
  })

  it('locked, NOT declared, GITHUB_ACTIONS=true: config load throws, naming the remedy', () => {
    const r = run(LOCKED, GHA)
    expect(r.excludes).toBeUndefined()
    expect(r.error).toContain('declare-git-crypt-locked-by-design.sh')
  })

  it('CONTROL: locked, NOT declared, no GITHUB_ACTIONS: keeps excluding and prints a line', () => {
    const r = run(LOCKED, {})
    expect(r.error).toBeUndefined()
    expect(r.excludes).toEqual(['supabase/functions/**'])
    expect(r.logged).toHaveLength(1)
    expect(r.logged[0]).toContain('CIPHERTEXT')
  })

  it('only the exact declaration value 1 counts, and only the exact CI value true arms the throw', () => {
    for (const v of ['0', 'true', '', ' 1']) {
      expect(run(LOCKED, { ...GHA, SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED: v }).error).toBeDefined()
    }
    for (const v of ['1', 'True', '', 'false']) {
      expect(run(LOCKED, { GITHUB_ACTIONS: v }).error).toBeUndefined()
    }
  })

  it('a MIXED tree throws in CI even when declared, and only prints locally', () => {
    expect(run(MIXED, { ...GHA, ...DECLARED }).error).toContain('MIXED')
    const local = run(MIXED, DECLARED)
    expect(local.error).toBeUndefined()
    expect(local.logged[0]).toContain('MIXED')
  })

  it('a tree with no encrypted files at all (MISSING) is not excluded and does not throw', () => {
    expect(run([[FN, CIPHER_BODY]], GHA)).toEqual({ excludes: [], logged: [] })
  })
})
