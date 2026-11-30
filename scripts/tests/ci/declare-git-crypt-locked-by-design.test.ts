/**
 * SMI-7298 (ADR-186 section 3): the locked-by-design script declares the lock
 * only over a verified ciphertext sentinel, and writes nothing otherwise.
 */
import { describe, it, expect } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DECLARED,
  LOCKED_SCRIPT,
  SENTINEL,
  makeTree,
  runScript,
  type SentinelState,
} from './git-crypt-lane.helpers'

const SCRATCH = process.env.SMI7298_SCRATCH

describe('declare-git-crypt-locked-by-design.sh', () => {
  it('ciphertext sentinel: exits 0 and declares the lock', () => {
    const r = runScript(LOCKED_SCRIPT, [], makeTree('CIPHERTEXT', SCRATCH))
    expect(r.status).toBe(0)
    expect(r.env).toBe(`PRE_EXISTING=1\n${DECLARED}\n`)
  })

  it.each<SentinelState>(['PLAINTEXT', 'MISSING', 'UNREADABLE'])(
    '%s sentinel: exits 1 and leaves $GITHUB_ENV unchanged',
    (state) => {
      const r = runScript(LOCKED_SCRIPT, [], makeTree(state, SCRATCH))
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`is ${state}, expected CIPHERTEXT`)
      expect(r.env).toBe('PRE_EXISTING=1\n')
    }
  )

  it('a text file that merely says GITCRYPT is plaintext, so nothing is declared', () => {
    const tree = makeTree('PLAINTEXT', SCRATCH)
    writeFileSync(join(tree.cwd, SENTINEL), 'GITCRYPT\n')
    const r = runScript(LOCKED_SCRIPT, [], tree)
    expect(r.status).toBe(1)
    expect(r.env).toBe('PRE_EXISTING=1\n')
  })

  it('GITHUB_ENV set to the empty string: exits 1 rather than a failed bare redirect', () => {
    const tree = makeTree('CIPHERTEXT', SCRATCH)
    const r = runScript(LOCKED_SCRIPT, [], tree, { GITHUB_ENV: '' })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('GITHUB_ENV')
  })

  it('GITHUB_ENV unset: exits 1 rather than declaring nowhere', () => {
    const r = runScript(
      LOCKED_SCRIPT,
      [],
      makeTree('CIPHERTEXT', SCRATCH),
      {},
      { githubEnv: false }
    )
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('GITHUB_ENV')
  })
})
