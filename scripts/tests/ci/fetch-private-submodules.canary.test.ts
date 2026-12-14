/**
 * SMI-7345 Wave 2: the daily token canary (`fetch-private-submodules.sh canary`).
 * The auth probe runs against real local git remotes (the fixture's rewrite
 * seam). GitHub's API is the only stand-in: a `curl` shim on PATH that records
 * its argv and stdin and prints the headers a test chooses.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { makeFixtureEnv } from '../_lib/git-fixture-env.js'
import {
  TOKEN,
  buildFixture,
  makeShim,
  runFetch,
  type Fixture,
} from './fetch-private-submodules.helpers'

// 2027-03-13 22:05:10 UTC, and "now" values relative to it.
const EXPIRY = '2027-03-13 22:05:10 UTC'
const EXPIRY_EPOCH = 1804975510
const DAY = 86400

interface CurlShim {
  dir: string
  argvFile: string
  stdinFile: string
}

/** A curl shim printing `headers` on stdout (as `-D -` would) and exiting `rc`. */
function makeCurl(fx: Fixture, headers: string, rc = 0): CurlShim {
  const dir = join(fx.root, `curl-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir)
  const argvFile = join(dir, 'argv')
  const stdinFile = join(dir, 'stdin')
  writeFileSync(join(dir, 'headers'), headers)
  writeFileSync(
    join(dir, 'curl'),
    [
      '#!/usr/bin/env bash',
      `printf '%s\\n' "$@" > ${JSON.stringify(argvFile)}`,
      `cat > ${JSON.stringify(stdinFile)}`,
      `cat ${JSON.stringify(join(dir, 'headers'))}`,
      `exit ${rc}`,
      '',
    ].join('\n')
  )
  chmodSync(join(dir, 'curl'), 0o755)
  return { dir, argvFile, stdinFile }
}

/** Git env for this file's own spawns: the fixture's env, re-sanitised (SMI-4693). */
const gitEnv = (fx: Fixture) => makeFixtureEnv(fx.env as Record<string, string>)

const header = (v: string) => `HTTP/2 200\r\ngithub-authentication-token-expiration: ${v}\r\n\r\n`

function canary(fx: Fixture, curl: CurlShim, vars: Record<string, string> = {}, extraPath = '') {
  const path = extraPath ? `${extraPath}:${curl.dir}` : curl.dir
  return runFetch(
    fx,
    'canary',
    { TOKEN, FETCH_EXPIRY_API: 'https://api.example.invalid/rate_limit', ...vars },
    { pathPrefix: path }
  )
}

describe('canary: expiry', () => {
  it('far from expiry: probes every private remote, reports the days left, passes', () => {
    const fx = buildFixture()
    const curl = makeCurl(fx, header(EXPIRY))
    const r = canary(fx, curl, { FETCH_NOW: String(EXPIRY_EPOCH - 60 * DAY) })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('probe ok: owner/docs')
    expect(r.stdout).toContain('probe ok: owner/strategy')
    expect(r.stdout).toContain(`expiry: ${EXPIRY} (60 days left)`)
    expect(r.out).toContain(`expiry=${EXPIRY}`)
  })

  it('inside the warning window: fails, naming the date and the days left', () => {
    const fx = buildFixture()
    const r = canary(fx, makeCurl(fx, header(EXPIRY)), {
      FETCH_NOW: String(EXPIRY_EPOCH - 13 * DAY),
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(
      `STRATEGY_SUBMODULE_PAT expires on ${EXPIRY} (13 days left, under 14). Rotate it before then; see SMI-7345.`
    )
  })

  it('the boundary: exactly 14 days left passes', () => {
    const fx = buildFixture()
    const r = canary(fx, makeCurl(fx, header(EXPIRY)), {
      FETCH_NOW: String(EXPIRY_EPOCH - 14 * DAY),
    })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('(14 days left)')
  })

  it('no expiry header: reported, not failed (some token types never send it)', () => {
    const fx = buildFixture()
    const r = canary(fx, makeCurl(fx, 'HTTP/2 200\r\nx-ratelimit-limit: 5000\r\n\r\n'))
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('sent no github-authentication-token-expiration header')
    expect(r.out).toContain('expiry=none')
  })

  it('an unparseable expiry header fails: the instrument is broken, not the token', () => {
    const fx = buildFixture()
    const r = canary(fx, makeCurl(fx, header('soon-ish')))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain("the token expiry header ('soon-ish') could not be parsed")
  })

  it('curl itself failing is "could not read", not a token verdict', () => {
    const fx = buildFixture()
    const r = canary(fx, makeCurl(fx, '', 6))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain("could not read the token's expiry")
    expect(r.stderr).not.toContain('was rejected')
    expect(r.stderr).not.toContain('expires on')
  })
})

describe('canary: token handling', () => {
  it('the token reaches curl on stdin and never in its argv', () => {
    const fx = buildFixture()
    const curl = makeCurl(fx, header(EXPIRY))
    const r = canary(fx, curl, { FETCH_NOW: String(EXPIRY_EPOCH - 60 * DAY) })
    expect(r.status).toBe(0)
    // Presence: the Authorization header was sent, on stdin.
    expect(readFileSync(curl.stdinFile, 'utf8')).toBe(`Authorization: Bearer ${TOKEN}\n`)
    // Absence, from the same run: argv carries the stdin marker, not the token.
    const argv = readFileSync(curl.argvFile, 'utf8')
    expect(argv).toContain('@-')
    expect(argv).not.toContain(TOKEN)
    expect(r.stdout + r.stderr).not.toContain(TOKEN)
  })

  it('a rejected credential fails on the probe with the token message, before any expiry check', () => {
    const fx = buildFixture()
    const curl = makeCurl(fx, header(EXPIRY))
    const git = makeShim(fx, { lsRemoteStderr: 'remote: Invalid username or token.' })
    const r = canary(fx, curl, {}, git)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('STRATEGY_SUBMODULE_PAT was rejected by owner/docs')
    expect(existsSync(curl.argvFile)).toBe(false) // curl never ran
  })

  /**
   * PR #3366's first live canary run: actions/checkout stores the job's own
   * GITHUB_TOKEN as an http extraheader in the PARENT repo's local config. A
   * probe run inside the parent sent that header too, so GitHub saw the job
   * token, not STRATEGY_SUBMODULE_PAT, and answered "Repository not found".
   * A file:// fixture cannot carry HTTP headers, so this stands in with a parent
   * local setting that breaks any transport run from inside the parent. The
   * property is the same: the probe must not read the parent repo's config.
   */
  it('the auth probe ignores the parent repo config (checkout extraheader regression)', () => {
    const fx = buildFixture()
    const poison = (on: boolean) =>
      spawnSync(
        'git',
        on
          ? ['config', '--local', 'protocol.file.allow', 'never']
          : ['config', '--local', '--unset', 'protocol.file.allow'],
        { cwd: fx.parent, env: gitEnv(fx) }
      )
    // Control: the poison is real -- ls-remote run from inside the parent fails.
    expect(poison(true).status).toBe(0)
    const inParent = spawnSync('git', ['ls-remote', join(fx.authDir, 'owner', 'docs.git')], {
      cwd: fx.parent,
      env: gitEnv(fx),
      encoding: 'utf8',
    })
    expect(inParent.status).not.toBe(0)

    const curl = makeCurl(fx, header(EXPIRY))
    const r = canary(fx, curl, { FETCH_NOW: String(EXPIRY_EPOCH - 60 * DAY) })
    expect(r.stdout).toContain('probe ok: owner/docs')
    expect(r.stdout).toContain('probe ok: owner/strategy')
    expect(r.status).toBe(0)

    // The fetch action's probe takes the same path.
    const f = runFetch(fx, 'fetch', {
      TOUCHED: 'docs/internal',
      TOKEN,
      VERIFY: 'checkout',
      PERSIST: 'false',
    })
    expect(f.stdout).toContain('probe ok: owner/docs')
    expect(poison(false).status).toBe(0)
  })

  it('probes only the approved remotes, never another GitHub URL in .gitmodules', () => {
    const fx = buildFixture()
    // A third mount under the same host prefix, as a PR could add.
    spawnSync(
      'git',
      [
        'config',
        '-f',
        '.gitmodules',
        'submodule.extra.url',
        'https://example.invalid/attacker/extra.git',
      ],
      { cwd: fx.parent, env: gitEnv(fx) }
    )
    spawnSync('git', ['config', '-f', '.gitmodules', 'submodule.extra.path', 'extra'], {
      cwd: fx.parent,
      env: gitEnv(fx),
    })
    const rec = join(fx.root, 'git-calls')
    const r = canary(
      fx,
      makeCurl(fx, header(EXPIRY)),
      { FETCH_NOW: String(EXPIRY_EPOCH - 60 * DAY) },
      makeShim(fx, { recordTo: rec })
    )
    expect(r.status).toBe(0)
    const calls = readFileSync(rec, 'utf8')
    // Presence: both approved remotes were probed.
    expect(calls).toContain('ls-remote https://example.invalid/owner/docs.git')
    expect(calls).toContain('ls-remote https://example.invalid/owner/strategy.git')
    // Absence, same run: the extra remote never was.
    expect(calls).not.toContain('attacker/extra')
    // Exactly one probe per approved remote (gate round 2: substring checks alone
    // would pass if one approved URL were duplicated in place of the other).
    const probes = calls
      .split('\n')
      .filter((l) => l.startsWith('ARGV ') && l.includes(' ls-remote '))
      .map((l) => l.slice(l.indexOf('ls-remote ')))
      .sort()
    expect(probes).toEqual([
      'ls-remote https://example.invalid/owner/docs.git HEAD',
      'ls-remote https://example.invalid/owner/strategy.git HEAD',
    ])
  })

  it('an empty token fails at once', () => {
    const fx = buildFixture()
    const curl = makeCurl(fx, header(EXPIRY))
    const r = canary(fx, curl, { TOKEN: '' })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('the canary needs STRATEGY_SUBMODULE_PAT')
    expect(existsSync(curl.argvFile)).toBe(false)
  })
})
