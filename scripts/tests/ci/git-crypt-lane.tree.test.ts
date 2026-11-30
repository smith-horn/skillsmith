/**
 * SMI-7298: one unlocked (or locked) file does not stand for the tree. Every
 * case here leaves the sentinel file in the state the decision wants and puts
 * the disagreement somewhere else.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CIPHER_BODY,
  DECLARED,
  LANE_SCRIPT,
  LOCKED_SCRIPT,
  MIGRATION,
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
      rmSync(join(empty.cwd, MIGRATION))
      for (const t of [gone, empty]) {
        const r = verify(t, decision)
        expect(r.stderr).toContain('is MISSING, expected')
        expect(r.status).toBe(1)
      }
    }
  })

  it('CONTROL: uniform trees pass, empty files and the word GITCRYPT are ignored', () => {
    const plain = verify(
      tree('PLAINTEXT', [
        [OTHER_FN, 'const word = "GITCRYPT"\n'],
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
