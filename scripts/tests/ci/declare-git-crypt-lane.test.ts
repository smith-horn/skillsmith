/**
 * SMI-7298 (ADR-186): the lane decision table, the sentinel assertion, and the
 * event-data classification, executed against the real scripts.
 *
 * Expectations are written out as literals, never derived from a formula that
 * mirrors the implementation, so a change to the implementation cannot move them.
 */
import { describe, it, expect } from 'vitest'
import {
  DECLARED,
  KEY_VALUE,
  LANE_SCRIPT,
  SENTINEL,
  makeTree,
  runScript,
  type SentinelState,
} from './git-crypt-lane.helpers'

const SCRATCH = process.env.SMI7298_SCRATCH

type Decision = 'run' | 'ack' | 'fail'
// [lane_class, encrypted_touched, key present, expected decision] -- ADR-186 section 2.
const TABLE: Array<[string, string, boolean, Decision]> = [
  ['trusted-main', 'true', true, 'run'],
  ['trusted-main', 'false', true, 'run'],
  ['trusted-main', 'true', false, 'fail'],
  ['trusted-main', 'false', false, 'fail'],
  ['trusted-pr', 'true', true, 'run'],
  ['trusted-pr', 'false', true, 'run'],
  ['trusted-pr', 'true', false, 'fail'],
  ['trusted-pr', 'false', false, 'fail'],
  // SMI-7306: workflow_dispatch and release (write access only).
  ['trusted-manual', 'true', true, 'run'],
  ['trusted-manual', 'false', true, 'run'],
  ['trusted-manual', 'true', false, 'fail'],
  ['trusted-manual', 'false', false, 'fail'],
  ['exempt-fork', 'true', true, 'run'],
  ['exempt-fork', 'false', true, 'run'],
  ['exempt-fork', 'false', false, 'ack'],
  ['exempt-fork', 'true', false, 'ack'],
  ['exempt-dependabot', 'true', true, 'run'],
  ['exempt-dependabot', 'false', true, 'run'],
  ['exempt-dependabot', 'false', false, 'ack'],
  ['exempt-dependabot', 'true', false, 'fail'],
]

// Anything outside the closed sets, or empty, fails -- whatever the key.
const INVALID: Array<[string, string]> = [
  ['', 'false'],
  ['unclassified', 'false'],
  ['Trusted-PR', 'false'],
  ['Trusted-Manual', 'false'],
  ['exempt-dependabot ', 'false'],
  ['exempt-fork', ''],
  ['exempt-fork', 'TRUE'],
  ['trusted-pr', 'maybe'],
  ['', ''],
]

function decide(cls: string, touched: string, key: boolean) {
  const tree = makeTree('CIPHERTEXT', SCRATCH)
  return runScript(LANE_SCRIPT, ['decide'], tree, {
    LANE_CLASS: cls,
    ENCRYPTED_TOUCHED: touched,
    GIT_CRYPT_KEY: key ? KEY_VALUE : '',
  })
}

describe('declare-git-crypt-lane.sh decide', () => {
  it.each(TABLE)('%s touched=%s key=%s -> %s', (cls, touched, key, expected) => {
    const r = decide(cls, touched, key)
    if (expected === 'fail') {
      expect(r.status).toBe(1)
      expect(r.out).not.toMatch(/decision=/)
    } else {
      expect(r.status).toBe(0)
      expect(r.out).toBe(`decision=${expected}\n`)
    }
    expect(r.stdout + r.stderr).not.toContain(KEY_VALUE)
    expect(r.stdout + r.stderr).toContain(`key_present=${key}`)
  })

  it.each(INVALID)('lane_class=%j touched=%j fails with and without a key', (cls, touched) => {
    for (const key of [true, false]) {
      const r = decide(cls, touched, key)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('closed set')
      expect(r.out).toBe('')
    }
  })

  it('names the measured remediation for the Dependabot touched-path failure', () => {
    const r = decide('exempt-dependabot', 'true', false)
    expect(r.stderr).toContain(
      'Dependabot changed encrypted paths and this run has no key. Review the dependency change first, then recreate it on a maintainer-owned branch. A re-run does not supply the key.'
    )
    expect(r.stderr).not.toMatch(/push (to|a fix to) (the )?(Dependabot|its) branch/i)
  })

  it('names an infrastructure fault for a trusted lane with no key', () => {
    expect(decide('trusted-pr', 'false', false).stderr).toContain('infrastructure fault')
    expect(decide('trusted-manual', 'false', false).stderr).toContain('infrastructure fault')
  })
})

describe('declare-git-crypt-lane.sh verify', () => {
  const verify = (decision: string, state: SentinelState, githubEnv = true) => {
    const tree = makeTree(state, SCRATCH)
    return runScript(LANE_SCRIPT, ['verify'], tree, { DECISION: decision }, { githubEnv })
  }

  it('run + plaintext passes and declares nothing', () => {
    const r = verify('run', 'PLAINTEXT')
    expect(r.status).toBe(0)
    expect(r.env).toBe('PRE_EXISTING=1\n')
  })

  it.each<SentinelState>(['CIPHERTEXT', 'MISSING', 'UNREADABLE'])(
    'run + %s fails (the unlock did not take effect)',
    (state) => {
      const r = verify('run', state)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`is ${state}, expected PLAINTEXT`)
      expect(r.env).toBe('PRE_EXISTING=1\n')
    }
  )

  it('ack + ciphertext declares the lock, and only that', () => {
    const r = verify('ack', 'CIPHERTEXT')
    expect(r.status).toBe(0)
    expect(r.env).toBe(`PRE_EXISTING=1\n${DECLARED}\n`)
  })

  it.each<SentinelState>(['PLAINTEXT', 'MISSING', 'UNREADABLE'])(
    'ack + %s fails and GITHUB_ENV is unchanged',
    (state) => {
      const r = verify('ack', state)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(`is ${state}, expected CIPHERTEXT`)
      expect(r.env).toBe('PRE_EXISTING=1\n')
    }
  )

  it('ack with GITHUB_ENV unset fails instead of declaring nowhere', () => {
    const r = verify('ack', 'CIPHERTEXT', false)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('GITHUB_ENV')
  })

  it('ack with GITHUB_ENV set to the empty string fails (a bare redirect would not)', () => {
    const tree = makeTree('CIPHERTEXT', SCRATCH)
    const r = runScript(LANE_SCRIPT, ['verify'], tree, { DECISION: 'ack', GITHUB_ENV: '' })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('GITHUB_ENV')
    expect(r.env).toBe('PRE_EXISTING=1\n')
  })

  it.each(['', 'RUN', 'skip', 'run ack'])('decision %j is rejected', (d) => {
    const r = verify(d, 'CIPHERTEXT')
    expect(r.status).toBe(1)
    expect(r.env).toBe('PRE_EXISTING=1\n')
  })

  it('detects the header BYTES: a text file saying GITCRYPT is plaintext', () => {
    const tree = makeTree('PLAINTEXT', SCRATCH)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('node:fs').writeFileSync(`${tree.cwd}/${SENTINEL}`, 'GITCRYPT is only a word here\n')
    const r = runScript(LANE_SCRIPT, ['verify'], tree, { DECISION: 'ack' })
    expect(r.status).toBe(1)
    expect(r.env).toBe('PRE_EXISTING=1\n')
  })
})

describe('declare-git-crypt-lane.sh classify', () => {
  const PR = 'smith-horn/skillsmith'
  const classify = (v: Record<string, string>) => {
    const tree = makeTree('PLAINTEXT', SCRATCH)
    // GITHUB_ACTOR is supplied on every case: the class must come from the PR
    // author, so it must be able to differ from the actor and not move.
    return runScript(LANE_SCRIPT, ['classify'], tree, { THIS_REPO: PR, ...v })
  }
  const cases: Array<[string, Record<string, string>, string]> = [
    ['push to main', { EVENT_NAME: 'push', REF: 'refs/heads/main' }, 'trusted-main'],
    ['push elsewhere', { EVENT_NAME: 'push', REF: 'refs/heads/other' }, 'unclassified'],
    ['schedule', { EVENT_NAME: 'schedule' }, 'unclassified'],
    // SMI-7306: manual and release runs are trusted on any ref.
    [
      'dispatch on main',
      { EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/main' },
      'trusted-manual',
    ],
    [
      'dispatch on a branch',
      { EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/x' },
      'trusted-manual',
    ],
    ['release', { EVENT_NAME: 'release', REF: 'refs/tags/v1.0.0' }, 'trusted-manual'],
    ['Release (wrong case)', { EVENT_NAME: 'Release' }, 'unclassified'],
    ['empty event', { EVENT_NAME: '' }, 'unclassified'],
    [
      'fork PR',
      { EVENT_NAME: 'pull_request', HEAD_REPO: 'someone/skillsmith', PR_AUTHOR: 'someone' },
      'exempt-fork',
    ],
    [
      'fork PR by a user named dependabot[bot]',
      { EVENT_NAME: 'pull_request', HEAD_REPO: 'someone/skillsmith', PR_AUTHOR: 'dependabot[bot]' },
      'exempt-fork',
    ],
    [
      'same-repo Dependabot PR, actor is a maintainer (re-run)',
      {
        EVENT_NAME: 'pull_request',
        HEAD_REPO: PR,
        PR_AUTHOR: 'dependabot[bot]',
        GITHUB_ACTOR: 'a-maintainer',
      },
      'exempt-dependabot',
    ],
    [
      'same-repo maintainer PR, actor is dependabot[bot]',
      {
        EVENT_NAME: 'pull_request',
        HEAD_REPO: PR,
        PR_AUTHOR: 'a-maintainer',
        GITHUB_ACTOR: 'dependabot[bot]',
      },
      'trusted-pr',
    ],
    [
      'same-repo PR, repo name differs only by case',
      { EVENT_NAME: 'pull_request', HEAD_REPO: 'Smith-Horn/Skillsmith', PR_AUTHOR: 'x' },
      'trusted-pr',
    ],
    [
      'PR with no head repository (deleted fork)',
      { EVENT_NAME: 'pull_request', HEAD_REPO: '', PR_AUTHOR: 'x' },
      'unclassified',
    ],
  ]
  it.each(cases)('%s -> %s', (_name, vars, expected) => {
    const r = classify(vars)
    expect(r.status).toBe(0)
    expect(r.out).toBe(`lane_class=${expected}\n`)
  })

  it('unclassified is rejected by decide, whatever the key', () => {
    for (const key of [true, false]) expect(decide('unclassified', 'false', key).status).toBe(1)
  })
})
