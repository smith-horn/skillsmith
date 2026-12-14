/**
 * SMI-7345: a trusted run that cannot fetch the private submodules fails, and
 * names the fault. Real temporary git repos throughout; the only stand-in is a
 * `git` shim on PATH that simulates a remote rejecting the credential (a real
 * rejecting remote needs GitHub). Expectations are literals, not derived from
 * the implementation.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { makeFixtureEnv, makeFixtureTempDir } from '../_lib/git-fixture-env.js'
import {
  DOCS,
  FETCH_SCRIPT,
  LANE_SCRIPT,
  SKILLS,
  TOKEN,
  buildFixture,
  credentialSurfaces,
  makeShim,
  mountHead,
  preClone,
  runFetch,
  treeContains,
} from './fetch-private-submodules.helpers'

const bare = () => buildFixture()
const scratchDir = makeFixtureTempDir('fps-decide')

function decide(cls: string, touched: string, token: boolean) {
  const outFile = join(scratchDir, `out-${Math.random().toString(36).slice(2)}`)
  writeFileSync(outFile, '')
  const r = spawnSync('bash', [FETCH_SCRIPT, 'decide'], {
    cwd: scratchDir,
    env: makeFixtureEnv({
      GITHUB_OUTPUT: outFile,
      LANE_CLASS: cls,
      TOUCHED: touched,
      TOKEN: token ? TOKEN : '',
    }),
    encoding: 'utf8',
  })
  return { status: r.status, text: r.stdout + r.stderr, out: readOut(outFile) }
}
function readOut(f: string): string {
  return spawnSync('cat', [f], { encoding: 'utf8' }).stdout
}

type Decision = 'run' | 'ack' | 'none' | 'fail'
// [lane_class, touched, token present, expected] -- plan section 1.1, written out.
const TABLE: Array<[string, string, boolean, Decision]> = [
  ...['trusted-main', 'trusted-pr', 'trusted-manual'].flatMap(
    (c): Array<[string, string, boolean, Decision]> => [
      [c, '', true, 'none'],
      [c, '', false, 'none'],
      [c, DOCS, true, 'run'],
      [c, DOCS, false, 'fail'],
    ]
  ),
  ['exempt-fork', '', true, 'none'],
  ['exempt-fork', '', false, 'none'],
  ['exempt-fork', DOCS, true, 'ack'],
  ['exempt-fork', DOCS, false, 'ack'],
  ['exempt-dependabot', '', true, 'none'],
  ['exempt-dependabot', '', false, 'none'],
  ['exempt-dependabot', DOCS, true, 'fail'],
  ['exempt-dependabot', DOCS, false, 'fail'],
  ['unclassified', '', false, 'none'],
  ['unclassified', DOCS, true, 'fail'],
  ['unclassified', DOCS, false, 'fail'],
  // Closed-set refusals, only when something is touched.
  ['bogus', DOCS, true, 'fail'],
  ['Trusted-PR', DOCS, true, 'fail'],
  ['', DOCS, true, 'fail'],
  ['', '', true, 'none'],
]

describe('fetch-private-submodules.sh decide', () => {
  it.each(TABLE)('%s touched=[%s] token=%s -> %s', (cls, touched, token, expected) => {
    const r = decide(cls, touched, token)
    if (expected === 'fail') {
      expect(r.status).toBe(1)
      expect(r.out).not.toMatch(/decision=/)
    } else {
      expect(r.status).toBe(0)
      expect(r.out).toBe(`decision=${expected}\n`)
    }
    expect(r.text).not.toContain(TOKEN)
  })

  it('a missing secret on a trusted lane names the secret, not a fork', () => {
    const r = decide('trusted-pr', DOCS, false)
    expect(r.text).toContain('STRATEGY_SUBMODULE_PAT is not available')
    expect(r.text).not.toContain('rejected')
  })

  it('exempt-fork never fetches, even with a token (intentional departure from ADR-186 section 2)', () => {
    const withToken = decide('exempt-fork', DOCS, true)
    const control = decide('trusted-pr', DOCS, true)
    expect(withToken.out).toBe('decision=ack\n')
    expect(control.out).toBe('decision=run\n')
  })
})

describe('classifier contract', () => {
  const EVENTS: Array<Record<string, string>> = [
    { EVENT_NAME: 'push', REF: 'refs/heads/main' },
    { EVENT_NAME: 'push', REF: 'refs/heads/other' },
    { EVENT_NAME: 'pull_request', HEAD_REPO: 'o/r', THIS_REPO: 'o/r', PR_AUTHOR: 'dev' },
    { EVENT_NAME: 'pull_request', HEAD_REPO: 'x/r', THIS_REPO: 'o/r', PR_AUTHOR: 'dev' },
    {
      EVENT_NAME: 'pull_request',
      HEAD_REPO: 'o/r',
      THIS_REPO: 'o/r',
      PR_AUTHOR: 'dependabot[bot]',
    },
    { EVENT_NAME: 'pull_request', HEAD_REPO: '', THIS_REPO: 'o/r', PR_AUTHOR: 'dev' },
    { EVENT_NAME: 'workflow_dispatch' },
    { EVENT_NAME: 'release' },
    { EVENT_NAME: 'schedule' },
  ]

  function emitted(): string[] {
    const set = new Set<string>()
    for (const ev of EVENTS) {
      const r = spawnSync('bash', [LANE_SCRIPT, 'classify'], {
        cwd: scratchDir,
        env: makeFixtureEnv(ev),
        encoding: 'utf8',
      })
      const m = /lane_class=(\S+)/.exec(r.stdout)
      if (m) set.add(m[1])
    }
    return [...set].sort()
  }

  it('the classes classify can emit equal the classes decide accepts', () => {
    const accepted = spawnSync('bash', [FETCH_SCRIPT, 'classes'], { encoding: 'utf8' })
      .stdout.split('\n')
      .filter(Boolean)
      .sort()
    const out = emitted()
    // Presence: the probe found real classes, so equality is not two empty sets.
    expect(out).toContain('trusted-main')
    expect(out).toContain('unclassified')
    expect(out.length).toBe(6)
    expect(accepted).toEqual(out)
  })

  it('decide handles every emitted class without a closed-set refusal', () => {
    for (const cls of emitted()) {
      const r = decide(cls, DOCS, true)
      expect(r.text, cls).not.toContain('outside the closed set')
    }
    expect(decide('not-a-class', DOCS, true).text).toContain('outside the closed set')
  })
})

describe('resolve (gitlink present, touched)', () => {
  const resolve = (fx = bare(), vars: Record<string, string | undefined> = {}) =>
    runFetch(fx, 'resolve', {
      PATHS: `${DOCS} ${SKILLS}`,
      TOUCHED_MODE: 'diff',
      BASE_SHA: fx.baseSha,
      ...vars,
    })

  it('diff mode: only the moved gitlink is touched; an unchanged one is not', () => {
    const r = resolve()
    expect(r.status).toBe(0)
    expect(r.out).toBe(`touched=${DOCS}\n`)
  })

  it('an unchanged gitlink alone gives decision=none, with no token anywhere in the env', () => {
    const fx = bare()
    const none = resolve(fx, { PATHS: SKILLS, TOKEN: undefined })
    expect(none.status).toBe(0)
    expect(none.out).toBe('touched=\ndecision=none\n')
    // Presence control: the same call over the moved path touches it.
    const moved = resolve(fx, { PATHS: DOCS, TOKEN: undefined })
    expect(moved.out).toBe(`touched=${DOCS}\n`)
  })

  it('always mode: every path with a gitlink is touched', () => {
    const r = resolve(bare(), { TOUCHED_MODE: 'always', BASE_SHA: undefined })
    expect(r.out).toBe(`touched=${DOCS} ${SKILLS}\n`)
  })

  // PR #3366 gate round 1: a PR deleting a requested mount used to resolve to
  // decision=none and go green with nothing checked. It now fails, in both modes.
  it.each(['always', 'diff'])(
    'a requested mount with no gitlink at HEAD fails, never skips (%s mode)',
    (mode) => {
      const fx = bare()
      spawnSync('git', ['rm', '--cached', '-q', DOCS], { cwd: fx.parent, env: fx.env })
      spawnSync('git', ['commit', '-q', '-m', 'C2 remove docs gitlink'], {
        cwd: fx.parent,
        env: fx.env,
      })
      const r = resolve(fx, { TOUCHED_MODE: mode, BASE_SHA: fx.baseSha })
      expect(r.status).toBe(1)
      expect(r.stderr).toContain(
        `requested mount ${DOCS} has no gitlink at HEAD. If this PR removes it, remove it from this workflow's paths too.`
      )
      expect(r.out).not.toContain('decision=none')
      // Presence control: before the removal the same path resolves as touched.
      expect(resolve(bare(), { TOUCHED_MODE: 'always', BASE_SHA: undefined }).out).toContain(DOCS)
    }
  )

  // Gate round 2 (PR-16): replaced by an ordinary directory, a mount is gone
  // just as surely as when deleted.
  it('a requested mount replaced by a plain directory (no 160000 entry) fails', () => {
    const fx = bare()
    spawnSync('git', ['rm', '--cached', '-q', DOCS], { cwd: fx.parent, env: fx.env })
    mkdirSync(join(fx.parent, DOCS), { recursive: true })
    writeFileSync(join(fx.parent, DOCS, 'README.md'), 'not a submodule\n')
    spawnSync('git', ['add', `${DOCS}/README.md`], { cwd: fx.parent, env: fx.env })
    spawnSync('git', ['commit', '-q', '-m', 'C2 docs as a tree'], { cwd: fx.parent, env: fx.env })
    // Control: the path exists at HEAD, as a tree, not a gitlink.
    const ls = spawnSync('git', ['ls-tree', 'HEAD', '--', DOCS], {
      cwd: fx.parent,
      env: fx.env,
      encoding: 'utf8',
    }).stdout
    expect(ls).toMatch(/^040000 tree /)
    const r = resolve(fx, { TOUCHED_MODE: 'always', BASE_SHA: undefined })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`requested mount ${DOCS} has no gitlink at HEAD`)
  })

  it('refuses an unknown mode, an empty path list, and diff without a base', () => {
    expect(resolve(bare(), { TOUCHED_MODE: 'sometimes' }).status).toBe(1)
    expect(resolve(bare(), { PATHS: '' }).status).toBe(1)
    const noBase = resolve(bare(), { BASE_SHA: '' })
    expect(noBase.status).toBe(1)
    expect(noBase.stderr).toContain('needs base-sha')
    const missing = resolve(bare(), { BASE_SHA: 'a'.repeat(40) })
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain('not in the clone')
  })
})

describe('fetch: auth versus content', () => {
  const env = (extra: Record<string, string | undefined> = {}) => ({
    TOUCHED: DOCS,
    TOKEN,
    VERIFY: 'checkout',
    PERSIST: 'false',
    ...extra,
  })

  it('good remote and pushed gitlink: verified, HEAD equals the gitlink', () => {
    const fx = bare()
    const r = runFetch(fx, 'fetch', env())
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(`verified ${DOCS} (checkout)`)
    expect(mountHead(fx, DOCS)).toBe(fx.docsSha)
    expect(r.stdout + r.stderr).not.toContain(TOKEN)
  })

  it('unpushed gitlink on a good remote: the content message, never the token message', () => {
    const fx = buildFixture({ unpushedDocs: true })
    const r = runFetch(fx, 'fetch', env())
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(
      `${DOCS} points at ${fx.docsSha}, which owner/docs does not have. Push that commit, or fix the pointer.`
    )
    expect(r.stderr).not.toContain('was rejected')
    expect(r.stderr).not.toContain('could not reach')
  })

  it.each([
    ['remote: Invalid username or token. Password authentication is not supported.'],
    ["fatal: Authentication failed for 'https://github.com/owner/docs.git/'"],
    ['remote: Repository not found.'],
  ])('a credential-rejecting remote (%s) -> the token message', (stderr) => {
    const fx = bare()
    const shim = makeShim(fx, { lsRemoteStderr: stderr })
    const r = runFetch(fx, 'fetch', env(), { pathPrefix: shim })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(
      'STRATEGY_SUBMODULE_PAT was rejected by owner/docs (expired, revoked, or missing access). Rotate it; see SMI-7345.'
    )
    expect(r.stderr).not.toContain('could not reach')
    expect(r.stderr).toContain(stderr) // git's own stderr is printed
    // The probe failed first: nothing was cloned.
    expect(r.stdout).not.toContain('verified')
  })

  it('an unreachable remote -> "could not reach", retried once, token not blamed', () => {
    const fx = bare()
    const r = runFetch(fx, 'fetch', env({ FETCH_REWRITE_TO: join(fx.root, 'nowhere') + '/' }))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(
      'could not reach owner/docs (network or GitHub error; the token was not judged). Re-run the job.'
    )
    expect(r.stderr).toContain('retrying once')
    expect(r.stderr).not.toContain('was rejected')
  })

  it('a transport error from the remote (not a credential message) is also "could not reach"', () => {
    const fx = bare()
    const shim = makeShim(fx, {
      lsRemoteStderr:
        "fatal: unable to access 'https://github.com/owner/docs.git/': Could not resolve host: github.com",
    })
    const r = runFetch(fx, 'fetch', env(), { pathPrefix: shim })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('could not reach owner/docs')
    expect(r.stderr).not.toContain('was rejected')
  })

  it('an update failure after an accepted credential that is not a missing commit is not blamed on the pointer', () => {
    const fx = bare()
    const shim = makeShim(fx, {
      submoduleStderr:
        "fatal: unable to access 'https://github.com/owner/docs.git/': The requested URL returned error: 502",
    })
    const r = runFetch(fx, 'fetch', env(), { pathPrefix: shim })
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('probe ok: owner/docs') // the credential was accepted first
    expect(r.stderr).toContain('git did not report a missing commit (network or GitHub error?)')
    expect(r.stderr).not.toContain('does not have')
    expect(r.stderr).not.toContain('was rejected')
    // Control: git's own missing-commit wording still earns the content message.
    const unpushed = runFetch(buildFixture({ unpushedDocs: true }), 'fetch', env())
    expect(unpushed.stderr).toContain('does not have. Push that commit')
    expect(unpushed.stderr).not.toContain('did not report a missing commit')
  })

  // Gate round 2 (PR-16): near-miss spellings of an approved URL are not approved.
  it.each([
    ['trailing slash', 'https://example.invalid/owner/docs.git/'],
    ['no .git suffix', 'https://example.invalid/owner/docs'],
    ['extra path', 'https://example.invalid/owner/docs.git/x'],
    ['case change', 'https://example.invalid/Owner/docs.git'],
  ])('an approved-looking URL (%s) is refused before any probe', (_label, url) => {
    const fx = bare()
    spawnSync('git', ['config', '-f', '.gitmodules', `submodule.${DOCS}.url`, url], {
      cwd: fx.parent,
      env: fx.env,
    })
    const rec = join(fx.root, 'git-calls')
    const r = runFetch(fx, 'fetch', env(), { pathPrefix: makeShim(fx, { recordTo: rec }) })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`${DOCS} points at ${url}, which is not an approved private remote`)
    const calls = existsSync(rec) ? readFileSync(rec, 'utf8') : ''
    expect(calls).not.toContain('ls-remote')
  })

  it('appends to an existing GIT_CONFIG_COUNT instead of overwriting it', () => {
    const fx = bare()
    const rec = join(fx.root, 'git-calls')
    const r = runFetch(
      fx,
      'fetch',
      env({
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.smi7345marker',
        GIT_CONFIG_VALUE_0: 'kept',
      }),
      { pathPrefix: makeShim(fx, { recordTo: rec }) }
    )
    expect(r.status).toBe(0)
    // Only the probe's own env block: plain git calls (not through gitc) also
    // carry the job's KEY_0, so a whole-file check would pass whatever gitc did.
    const lines = readFileSync(rec, 'utf8').split('\n')
    const at = lines.findIndex((l) => l.startsWith('ARGV ') && l.includes(' ls-remote '))
    expect(at).toBeGreaterThanOrEqual(0)
    const next = lines.findIndex((l, i) => i > at && l.startsWith('ARGV '))
    const probeEnv = lines.slice(at + 1, next === -1 ? undefined : next).join('\n')
    // The job's own entry survives at index 0, and ours is appended after it.
    expect(probeEnv).toContain('ENV GIT_CONFIG_KEY_0=core.smi7345marker')
    expect(probeEnv).toContain('ENV GIT_CONFIG_COUNT=2')
    expect(probeEnv).toMatch(/ENV GIT_CONFIG_KEY_1=url\..*\.insteadOf/)
  })

  it('a mount pointed at an unapproved GitHub repo fails before any credential is used', () => {
    const fx = bare()
    // Same host prefix the rewrite matches, different repository.
    spawnSync(
      'git',
      [
        'config',
        '-f',
        '.gitmodules',
        `submodule.${DOCS}.url`,
        'https://example.invalid/attacker/docs.git',
      ],
      { cwd: fx.parent, env: fx.env }
    )
    const rec = join(fx.root, 'git-calls')
    const shim = makeShim(fx, { recordTo: rec })
    const r = runFetch(fx, 'fetch', env(), { pathPrefix: shim })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(
      `${DOCS} points at https://example.invalid/attacker/docs.git, which is not an approved private remote`
    )
    // Ordering: refused before any probe or fetch ran, so nothing carried the token.
    const calls = existsSync(rec) ? readFileSync(rec, 'utf8') : ''
    expect(calls).not.toContain('ls-remote')
    expect(calls).not.toContain(TOKEN)
    expect(r.stdout + r.stderr).not.toContain('probe')
    // Presence control: the approved URL on the same fixture gets as far as the probe.
    expect(runFetch(bare(), 'fetch', env()).stdout).toContain('probe ok: owner/docs')
  })

  it('the token is in git env config, never in any git argv', () => {
    const fx = bare()
    const rec = join(fx.root, 'git-calls')
    const r = runFetch(fx, 'fetch', env(), { pathPrefix: makeShim(fx, { recordTo: rec }) })
    expect(r.status).toBe(0)
    const calls = readFileSync(rec, 'utf8').split('\n')
    const argv = calls.filter((l) => l.startsWith('ARGV ')).join('\n')
    const envLines = calls.filter((l) => l.startsWith('ENV ')).join('\n')
    // Presence: the probe and the submodule update both ran.
    expect(argv).toContain('ls-remote https://example.invalid/owner/docs.git HEAD')
    expect(argv).toContain('submodule update --init')
    // The property: no git invocation carried the token in argv.
    expect(argv).not.toContain(TOKEN)
    // Presence, same run: the credential was there, in git's env config.
    expect(envLines).toContain(TOKEN)
  })

  it('the token is scrubbed from printed git stderr', () => {
    const fx = bare()
    const shim = makeShim(fx, {
      lsRemoteStderr: `fatal: Authentication failed for 'https://x-access-token:${TOKEN}@github.com/owner/docs.git/'`,
    })
    const r = runFetch(fx, 'fetch', env(), { pathPrefix: shim })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('Authentication failed for')
    expect(r.stderr).toContain('x-access-token:***@github.com')
    expect(r.stdout + r.stderr).not.toContain(TOKEN)
  })

  it('refuses a closed-set violation and a missing token', () => {
    const fx = bare()
    expect(runFetch(fx, 'fetch', env({ VERIFY: 'present' })).status).toBe(1)
    expect(runFetch(fx, 'fetch', env({ PERSIST: 'yes' })).status).toBe(1)
    expect(runFetch(fx, 'fetch', env({ TOKEN: '' })).stderr).toContain('without a token')
    expect(runFetch(fx, 'fetch', env({ TOUCHED: '' })).stderr).toContain('nothing touched')
  })
})

describe('fetch: verify modes', () => {
  const env = (verify: string) => ({ TOUCHED: DOCS, TOKEN, VERIFY: verify, PERSIST: 'false' })

  it('checkout: passes when HEAD equals the gitlink, fails when HEAD is moved off it', () => {
    const noop = (fx: ReturnType<typeof bare>) => makeShim(fx, { submoduleNoop: true })
    const ok = bare()
    preClone(ok, DOCS, 'docs', ok.docsSha)
    const pass = runFetch(ok, 'fetch', env('checkout'), { pathPrefix: noop(ok) })
    expect(pass.status).toBe(0)
    expect(pass.stdout).toContain(`verified ${DOCS} (checkout)`)

    const moved = bare()
    preClone(moved, DOCS, 'docs', moved.docsOtherSha)
    expect(mountHead(moved, DOCS)).not.toBe(moved.docsSha)
    const bad = runFetch(moved, 'fetch', env('checkout'), { pathPrefix: noop(moved) })
    expect(bad.status).toBe(1)
    expect(bad.stderr).toContain(
      `${DOCS} points at ${moved.docsSha}, which owner/docs does not have.`
    )
  })

  it('remote: passes with an unpushed gitlink so the pointer script can report it', () => {
    const fx = buildFixture({ unpushedDocs: true })
    const r = runFetch(fx, 'fetch', env('remote'))
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('tolerated in verify=remote')
    expect(r.stdout).toContain(`verified ${DOCS} (remote)`)
    // Control: the same fixture fails under verify=checkout.
    expect(runFetch(buildFixture({ unpushedDocs: true }), 'fetch', env('checkout')).status).toBe(1)
  })

  it('remote: fails when .git is absent after a good probe', () => {
    const fx = bare()
    const r = runFetch(fx, 'fetch', env('remote'), {
      pathPrefix: makeShim(fx, { submoduleNoop: true }),
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`${DOCS} was not checked out after the fetch`)
  })
})

describe('credential scope', () => {
  const env = (persist: string) => ({ TOUCHED: DOCS, TOKEN, VERIFY: 'checkout', PERSIST: persist })

  it('CONTROL: the surface scanner finds a planted token', () => {
    const fx = bare()
    writeFileSync(
      join(fx.parent, '.git', 'config'),
      `[url "https://x:${TOKEN}@h/"]\n\tinsteadOf = a\n`
    )
    expect(credentialSurfaces(fx)).toContain(TOKEN)
    mkdirSync(join(fx.home, 'd'))
    writeFileSync(join(fx.home, 'd', 'f'), TOKEN)
    expect(treeContains(fx.home, TOKEN)).toBe(true)
  })

  it('fetch-only: the fetch worked, and the token is in no config, credential store or env', () => {
    const fx = bare()
    const r = runFetch(fx, 'fetch', env('false'))
    // Presence half: the fetch used the credential and succeeded.
    expect(r.status).toBe(0)
    expect(mountHead(fx, DOCS)).toBe(fx.docsSha)
    const surfaces = credentialSurfaces(fx)
    expect(surfaces).toContain('docs/internal') // the scanner read real config
    expect(surfaces).not.toContain(TOKEN)
    expect(treeContains(fx.home, TOKEN)).toBe(false)
  })

  it('persisted: the token is in global config only, before cleanup; in none of them after', () => {
    const fx = bare()
    const r = runFetch(fx, 'fetch', env('true'))
    expect(r.status).toBe(0)
    expect(mountHead(fx, DOCS)).toBe(fx.docsSha)
    const global = spawnSync('git', ['config', '--global', '--list'], {
      cwd: fx.home,
      env: fx.env,
      encoding: 'utf8',
    })
    // Presence half: it IS there, so the absence checks below cannot pass by nothing having run.
    expect(global.stdout).toContain(TOKEN)
    const local = spawnSync('git', ['config', '--local', '--list'], {
      cwd: fx.parent,
      env: fx.env,
      encoding: 'utf8',
    })
    expect(local.stdout).not.toContain(TOKEN)
    const sub = spawnSync('git', ['config', '--local', '--list'], {
      cwd: join(fx.parent, DOCS),
      env: fx.env,
      encoding: 'utf8',
    })
    expect(sub.stdout).not.toContain(TOKEN)

    const clean = runFetch(fx, 'cleanup', { TOKEN })
    expect(clean.status).toBe(0)
    expect(credentialSurfaces(fx)).not.toContain(TOKEN)
    expect(treeContains(fx.home, TOKEN)).toBe(false)
  })

  it('persisted: the rewrite applies to the private remote URL only, not the whole host prefix', () => {
    const fx = bare()
    expect(runFetch(fx, 'fetch', env('true')).status).toBe(0)
    // `ls-remote --get-url` prints a URL after insteadOf rewriting, without contacting it.
    const resolved = (u: string) =>
      spawnSync('git', ['ls-remote', '--get-url', u], {
        cwd: fx.home,
        env: fx.env,
        encoding: 'utf8',
      }).stdout.trim()
    // Presence: the private remote IS rewritten to carry the credential.
    expect(resolved('https://example.invalid/owner/docs.git')).toContain(TOKEN)
    // Absence: a sibling repo under the same host prefix is left alone.
    expect(resolved('https://example.invalid/owner/other.git')).toBe(
      'https://example.invalid/owner/other.git'
    )
    expect(runFetch(fx, 'cleanup', { TOKEN }).status).toBe(0)
  })

  it('cleanup is a no-op when nothing was persisted', () => {
    const r = runFetch(bare(), 'cleanup', { TOKEN })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('no persisted credential rewrite remains')
  })
})
