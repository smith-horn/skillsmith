/**
 * SMI-7298: one unlocked (or locked) file does not stand for the tree. Every
 * case here leaves the sentinel file in the state the decision wants and puts
 * the disagreement somewhere else.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CIPHER_BODY,
  DECLARED,
  LANE_SCRIPT,
  LOCKED_SCRIPT,
  MIGRATION,
  REPO_ROOT,
  gitAdd,
  makeTree,
  runScript,
  type SentinelState,
} from './git-crypt-lane.helpers'

const OTHER_FN = 'supabase/functions/other fn/index.ts'
type Body = Buffer | string

function tree(base: SentinelState, files: Array<[string, Body]>) {
  const t = makeTree(base)
  for (const [rel, body] of files) {
    mkdirSync(dirname(join(t.cwd, rel)), { recursive: true })
    writeFileSync(join(t.cwd, rel), body)
  }
  gitAdd(t.cwd)
  return t
}
const verify = (t: ReturnType<typeof makeTree>, DECISION: string) =>
  runScript(LANE_SCRIPT, ['verify'], t, { DECISION })

describe('whole-tree verification', () => {
  it.each([
    ['a migration', MIGRATION],
    ['another function', OTHER_FN],
  ])('run: %s still ciphertext fails as MIXED', (_l, rel) => {
    const r = verify(tree('PLAINTEXT', [[rel, CIPHER_BODY]]), 'run')
    expect(r.stderr).toContain('is MIXED, expected PLAINTEXT')
    expect(r.status).toBe(1)
  })

  it.each([
    ['a migration', MIGRATION],
    ['another function', OTHER_FN],
  ])('ack and locked-by-design: %s already plaintext fails, declaring nothing', (_l, rel) => {
    for (const r of [
      verify(tree('CIPHERTEXT', [[rel, 'x']]), 'ack'),
      runScript(LOCKED_SCRIPT, [], tree('CIPHERTEXT', [[rel, 'x']])),
    ]) {
      expect(r.stderr).toContain('is MIXED, expected CIPHERTEXT')
      expect(r.status).toBe(1)
      expect(r.env).toBe('PRE_EXISTING=1\n')
    }
  })

  it('a missing or empty migrations tree fails both decisions', () => {
    for (const [state, decision] of [
      ['PLAINTEXT', 'run'],
      ['CIPHERTEXT', 'ack'],
    ] as const) {
      const gone = makeTree(state)
      rmSync(join(gone.cwd, 'supabase/migrations'), { recursive: true })
      const empty = makeTree(state)
      writeFileSync(join(empty.cwd, MIGRATION), '')
      for (const t of [gone, empty]) {
        const r = verify(t, decision)
        expect(r.stderr).toContain('is MISSING, expected')
        expect(r.status).toBe(1)
      }
    }
  })

  it.each([
    ['PLAINTEXT', 'run'],
    ['CIPHERTEXT', 'ack'],
  ] as const)('a tracked symlink in a %s tree is UNREADABLE for %s', (state, decision) => {
    const t = makeTree(state)
    const real = join(t.cwd, 'elsewhere.sql')
    renameSync(join(t.cwd, MIGRATION), real)
    symlinkSync(real, join(t.cwd, MIGRATION))
    const r = verify(t, decision)
    expect(r.stderr).toContain('is UNREADABLE, expected')
    expect(r.status).toBe(1)
  })

  it.each([
    ['PLAINTEXT', CIPHER_BODY, 'run'],
    ['CIPHERTEXT', 'plain', 'ack'],
  ] as const)('an untracked file does not change a %s tree', (state, body, decision) => {
    const t = makeTree(state)
    writeFileSync(join(t.cwd, 'supabase/functions/untracked.ts'), body)
    expect(verify(t, decision).status).toBe(0)
  })

  it.each([
    ['newline', 'supabase/migrations/a\nb.sql'],
    ['non-ASCII', 'supabase/migrations/\u00e9.sql'],
    ['leading dash', 'supabase/migrations/-n.sql'],
  ])('a tracked name with a %s is read', (_l, rel) => {
    const r = verify(tree('PLAINTEXT', [[rel, CIPHER_BODY]]), 'run')
    expect(r.stderr).toContain('is MIXED, expected PLAINTEXT')
  })

  it.each([
    ['prints PLAINTEXT but exits 1', 'echo PLAINTEXT; exit 1'],
    ['prints nothing', 'exit 0'],
    ['crashes', 'exit 134'],
  ])('run: a state reader that %s is not trusted', (_l, body) => {
    const t = makeTree('PLAINTEXT')
    const bin = join(t.cwd, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'node'), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, 'node'), 0o755)
    const PATH = `${bin}:${process.env.PATH ?? ''}`
    const lane = runScript(LANE_SCRIPT, ['verify'], t, { DECISION: 'run', PATH })
    expect(lane.status).toBe(1)
    expect(lane.stderr).toContain('expected PLAINTEXT')
    // Same reader, claiming CIPHERTEXT, under the locked-by-design script.
    writeFileSync(join(bin, 'node'), `#!/bin/sh\n${body.replace('PLAINTEXT', 'CIPHERTEXT')}\n`)
    const locked = runScript(LOCKED_SCRIPT, [], t, { PATH })
    expect(locked.status).toBe(1)
    expect(locked.env).toBe('PRE_EXISTING=1\n')
  })

  it('a deleted tracked file is MISSING even when its tree has others', () => {
    for (const [state, body, decision] of [
      ['PLAINTEXT', 'x', 'run'],
      ['CIPHERTEXT', CIPHER_BODY, 'ack'],
    ] as const) {
      const t = tree(state, [[OTHER_FN, body]])
      rmSync(join(t.cwd, OTHER_FN))
      const r = verify(t, decision)
      expect(r.stderr).toContain('is MISSING, expected')
      expect(r.status).toBe(1)
    }
  })

  it.each([
    ['PLAINTEXT', tree('PLAINTEXT', []), 0],
    ['CIPHERTEXT', tree('CIPHERTEXT', []), 0],
    ['MIXED', tree('PLAINTEXT', [[MIGRATION, CIPHER_BODY]]), 1],
    ['MISSING', makeTree('MISSING'), 1],
    ['UNREADABLE', makeTree('UNREADABLE'), 1],
  ])('the reader alone: prints exactly %s with its exit code', (word, t, code) => {
    const r = spawnSync('node', [join(REPO_ROOT, 'scripts/ci/git-crypt-tree-state.mjs')], {
      cwd: t.cwd,
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    })
    expect(r.stdout).toBe(`${word}\n`)
    expect(r.status).toBe(code)
  })

  it('a FIFO at a tracked path is UNREADABLE, and is never waited on', () => {
    const t = tree('PLAINTEXT', [[OTHER_FN, 'x']])
    rmSync(join(t.cwd, OTHER_FN))
    expect(spawnSync('mkfifo', [join(t.cwd, OTHER_FN)]).status).toBe(0)
    const r = verify(t, 'run')
    expect(r.stderr).toContain('not a regular file')
    expect(r.stderr).toContain('is UNREADABLE, expected PLAINTEXT')
  })

  it('a failing git is UNREADABLE, not an empty tree', () => {
    const t = makeTree('PLAINTEXT')
    rmSync(join(t.cwd, '.git'), { recursive: true })
    expect(verify(t, 'run').stderr).toContain('is UNREADABLE, expected PLAINTEXT')
  })

  it('a read error after the type check is UNREADABLE', () => {
    const t = makeTree('PLAINTEXT')
    const hook = join(t.cwd, 'hook.cjs')
    writeFileSync(
      hook,
      `const fs = require('node:fs')
const { readFileSync } = fs
fs.readFileSync = (f, ...a) => {
  if (typeof f === 'number' && f > 2) throw Object.assign(new Error('EIO injected'), { code: 'EIO' })
  return readFileSync(f, ...a)
}
require('node:module').syncBuiltinESMExports()\n`
    )
    const r = runScript(LANE_SCRIPT, ['verify'], t, {
      DECISION: 'run',
      NODE_OPTIONS: `--require=${hook}`,
    })
    expect(r.stderr).toContain('EIO injected')
    expect(r.stderr).toContain('is UNREADABLE, expected PLAINTEXT')
    expect(r.status).toBe(1)
  })

  // Each hook must prove it fired, or the case asserts nothing.
  it.each([
    [
      'a short first read',
      `const { readSync } = fs
fs.readSync = (fd, b, o, n, p) => readSync(fd, b, o, Math.min(n, 4), p)
process.stderr.write('HOOK\\n')`,
      'is CIPHERTEXT, expected PLAINTEXT',
    ],
    [
      'a file swapped for a symlink as it is opened',
      `const { openSync } = fs
fs.openSync = (p, ...a) => {
  if (String(p).startsWith('supabase/')) {
    process.stderr.write('HOOK\\n')
    fs.rmSync(p)
    fs.symlinkSync(process.env.PLAIN, p)
  }
  return openSync(p, ...a)
}`,
      'is UNREADABLE, expected PLAINTEXT',
    ],
  ])('run rejects a ciphertext tree despite %s', (_l, body, message) => {
    const t = makeTree('CIPHERTEXT')
    const hook = join(t.cwd, 'hook.cjs')
    const PLAIN = join(t.cwd, 'plain.txt')
    writeFileSync(PLAIN, 'plain')
    writeFileSync(
      hook,
      `const fs = require('node:fs')\n${body}\nrequire('node:module').syncBuiltinESMExports()\n`
    )
    const r = runScript(LANE_SCRIPT, ['verify'], t, {
      DECISION: 'run',
      NODE_OPTIONS: `--require=${hook}`,
      PLAIN,
    })
    expect(r.stderr).toContain('HOOK')
    expect(r.stderr).toContain(message)
    expect(r.status).toBe(1)
  })

  it('CONTROL: uniform trees pass, empty files and the word GITCRYPT are ignored', () => {
    const plain = verify(
      tree('PLAINTEXT', [
        [OTHER_FN, 'GITCRYPT is only a word here\n'],
        ['supabase/functions/empty.ts', ''],
      ]),
      'run'
    )
    expect(plain.status).toBe(0)
    const locked = verify(
      tree('CIPHERTEXT', [
        [OTHER_FN, CIPHER_BODY],
        ['supabase/functions/empty.ts', ''],
      ]),
      'ack'
    )
    expect(locked.env).toContain(DECLARED)
    expect(locked.status).toBe(0)
  })
})
