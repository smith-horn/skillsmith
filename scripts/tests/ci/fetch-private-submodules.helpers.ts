/**
 * SMI-7345 test helpers: real git fixtures (never mocked git) for
 * scripts/ci/fetch-private-submodules.sh.
 *
 * The production credential rewrite is `https://github.com/` ->
 * `https://x-access-token:<token>@github.com/`. A test cannot reach GitHub, so
 * the script's FETCH_REWRITE_FROM/TO seams point the same insteadOf mechanism at
 * a local directory whose NAME contains the token. That keeps the rewrite target
 * (the thing that would leak) token-bearing, so an absence check on it is not
 * vacuous, while `.gitmodules` keeps a fake https URL that only the rewrite
 * resolves (the shape measured in the plan's Wave 1 step 1).
 */
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  existsSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeFixtureEnv, makeFixtureTempDir } from '../_lib/git-fixture-env.js'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
export const FETCH_SCRIPT = join(REPO_ROOT, 'scripts', 'ci', 'fetch-private-submodules.sh')
export const LANE_SCRIPT = join(REPO_ROOT, 'scripts', 'ci', 'declare-git-crypt-lane.sh')
export const TOKEN = 'ghp_FIXTURE_TOKEN_SMI7345_abcdef'
export const DOCS = 'docs/internal'
export const SKILLS = '.claude/skills'

export interface Fixture {
  root: string
  parent: string
  home: string
  outFile: string
  authDir: string
  /** gitlinks at HEAD (C1) */
  docsSha: string
  skillsSha: string
  /** parent commit before the docs bump */
  baseSha: string
  /** a docs commit that exists on the remote but is not the gitlink */
  docsOtherSha: string
  env: NodeJS.ProcessEnv
}

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
}

function commitIn(dir: string, env: NodeJS.ProcessEnv, name: string): string {
  writeFileSync(join(dir, `${name}.txt`), `${name}\n`)
  git(dir, env, 'add', '-A')
  git(dir, env, 'commit', '-q', '-m', name)
  return git(dir, env, 'rev-parse', 'HEAD')
}

/** A bare remote at <authDir>/owner/<repo>.git seeded with two pushed commits. */
function seedRemote(fx: { root: string; authDir: string }, env: NodeJS.ProcessEnv, repo: string) {
  const bare = join(fx.authDir, 'owner', `${repo}.git`)
  mkdirSync(dirname(bare), { recursive: true })
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { env })
  const seed = join(fx.root, `seed-${repo}`)
  mkdirSync(seed)
  git(seed, env, 'init', '-q', '-b', 'main')
  git(seed, env, 'remote', 'add', 'origin', bare)
  const first = commitIn(seed, env, `${repo}-0`)
  const second = commitIn(seed, env, `${repo}-1`)
  git(seed, env, 'push', '-q', 'origin', 'main')
  return { seed, first, second }
}

/**
 * Parent repo with two uninitialized submodule mounts. C0 registers docs at its
 * first commit; C1 bumps docs to `docsBump` (pushed, or unpushed when
 * `unpushedDocs`). Skills stays unchanged between C0 and C1.
 */
export function buildFixture(opts: { unpushedDocs?: boolean } = {}): Fixture {
  const root = makeFixtureTempDir('fps')
  const home = join(root, 'home')
  mkdirSync(home)
  const authDir = join(root, `auth-${TOKEN}`)
  const sysCfg = join(root, 'system.gitconfig')
  // Newer git blocks the file transport inside a submodule clone by default.
  writeFileSync(sysCfg, '[protocol "file"]\n\tallow = always\n')
  const env = makeFixtureEnv({
    HOME: home,
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_CONFIG_SYSTEM: sysCfg,
    FETCH_REWRITE_FROM: 'https://example.invalid/',
    // The rewrite target carries the token (the directory name) so it is a
    // meaningful leak canary.
    FETCH_REWRITE_TO: `${root}/auth-{token}/`,
    FETCH_RETRY_WAIT: '0',
    // The approved remotes for this fixture (production: the two GitHub repos).
    FETCH_ALLOWED_REMOTES:
      'https://example.invalid/owner/docs.git https://example.invalid/owner/strategy.git',
  })
  const base = { root, authDir }
  const docs = seedRemote(base, env, 'docs')
  const skills = seedRemote(base, env, 'strategy')

  const parent = join(root, 'parent')
  mkdirSync(parent)
  git(parent, env, 'init', '-q', '-b', 'main')
  writeFileSync(
    join(parent, '.gitmodules'),
    [
      `[submodule "${DOCS}"]\n\tpath = ${DOCS}\n\turl = https://example.invalid/owner/docs.git\n\tbranch = main\n`,
      `[submodule "${SKILLS}"]\n\tpath = ${SKILLS}\n\turl = https://example.invalid/owner/strategy.git\n\tbranch = main\n`,
    ].join('\n')
  )
  git(parent, env, 'add', '.gitmodules')
  const link = (path: string, sha: string) =>
    git(parent, env, 'update-index', '--add', '--cacheinfo', `160000,${sha},${path}`)
  link(DOCS, docs.first)
  link(SKILLS, skills.first)
  git(parent, env, 'commit', '-q', '-m', 'C0')
  const baseSha = git(parent, env, 'rev-parse', 'HEAD')

  let docsSha = docs.second
  if (opts.unpushedDocs) {
    // A commit that exists only in a local clone: the remote has never seen it.
    const local = join(root, 'docs-local')
    execFileSync('git', ['clone', '-q', join(authDir, 'owner', 'docs.git'), local], { env })
    docsSha = commitIn(local, env, 'docs-unpushed')
  }
  link(DOCS, docsSha)
  link(SKILLS, skills.first)
  git(parent, env, 'commit', '-q', '-m', 'C1')

  const outFile = join(root, 'github_output')
  writeFileSync(outFile, '')
  return {
    root,
    parent,
    home,
    outFile,
    authDir,
    docsSha,
    skillsSha: skills.first,
    baseSha,
    docsOtherSha: docs.first,
    env,
  }
}

export interface Run {
  status: number | null
  stdout: string
  stderr: string
  out: string
}

export function runFetch(
  fx: Fixture,
  sub: string,
  vars: Record<string, string | undefined> = {},
  opts: { pathPrefix?: string; cwd?: string } = {}
): Run {
  const env: NodeJS.ProcessEnv = { ...fx.env, GITHUB_OUTPUT: fx.outFile }
  if (opts.pathPrefix) env.PATH = `${opts.pathPrefix}:${env.PATH ?? ''}`
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  writeFileSync(fx.outFile, '')
  const r = spawnSync('bash', [FETCH_SCRIPT, sub], {
    cwd: opts.cwd ?? fx.parent,
    env,
    encoding: 'utf8',
  })
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    out: readFileSync(fx.outFile, 'utf8'),
  }
}

/** Real git, resolved once, so a shim can exec it. */
const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()

/**
 * A `git` shim on PATH. Rejects (or fails) only the commands named, then execs
 * the real git for everything else. `ls-remote` shims simulate a remote that
 * answers a credential-bearing request with `stderr`; `submodule` shims make
 * `git submodule update` a silent no-op (exit 0, nothing cloned).
 */
export function makeShim(
  fx: Fixture,
  rules: {
    lsRemoteStderr?: string
    submoduleNoop?: boolean
    submoduleStderr?: string
    /** Append each invocation's argv, then its GIT_CONFIG_* env, to this file. */
    recordTo?: string
  }
): string {
  const dir = join(fx.root, `shim-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir)
  const lines = ['#!/usr/bin/env bash']
  if (rules.recordTo !== undefined) {
    const f = JSON.stringify(rules.recordTo)
    lines.push(
      `printf 'ARGV %s\\n' "$*" >> ${f}`,
      `env | grep '^GIT_CONFIG_' | sed 's/^/ENV /' >> ${f}`
    )
  }
  // `:` keeps the loop body non-empty: with only recordTo set, `do` followed by
  // `done` is a bash syntax error and the shim would die before running git.
  lines.push('for a in "$@"; do', '  :')
  if (rules.lsRemoteStderr !== undefined) {
    lines.push(
      '  if [ "$a" = ls-remote ]; then',
      `    printf '%s\\n' ${JSON.stringify(rules.lsRemoteStderr)} >&2`,
      '    exit 128',
      '  fi'
    )
  }
  if (rules.submoduleNoop) lines.push('  if [ "$a" = submodule ]; then exit 0; fi')
  if (rules.submoduleStderr !== undefined) {
    lines.push(
      '  if [ "$a" = submodule ]; then',
      `    printf '%s\\n' ${JSON.stringify(rules.submoduleStderr)} >&2`,
      '    exit 1',
      '  fi'
    )
  }
  lines.push('done', `exec ${REAL_GIT} "$@"`)
  writeFileSync(join(dir, 'git'), lines.join('\n') + '\n')
  chmodSync(join(dir, 'git'), 0o755)
  return dir
}

/** Clone a docs remote straight into the mount, at `sha`, so `.git` exists there. */
export function preClone(fx: Fixture, mount: string, repo: string, sha: string): void {
  const dest = join(fx.parent, mount)
  mkdirSync(dirname(dest), { recursive: true })
  execFileSync('git', ['clone', '-q', join(fx.authDir, 'owner', `${repo}.git`), dest], {
    env: fx.env,
  })
  execFileSync('git', ['checkout', '-q', sha], { cwd: dest, env: fx.env })
}

export function mountHead(fx: Fixture, mount: string): string {
  return git(join(fx.parent, mount), fx.env, 'rev-parse', 'HEAD')
}

/** Recursively read every regular file under dir; true if any contains needle. */
export function treeContains(dir: string, needle: string): boolean {
  if (!existsSync(dir)) return false
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) {
      if (treeContains(p, needle)) return true
    } else if (st.isFile() && readFileSync(p).includes(needle)) {
      return true
    }
  }
  return false
}

/** Every place git could keep the credential, rendered as one string. */
export function credentialSurfaces(fx: Fixture): string {
  const parts: string[] = []
  const show = (cwd: string) =>
    spawnSync('git', ['config', '--show-origin', '--get-regexp', '.*'], {
      cwd,
      env: fx.env,
      encoding: 'utf8',
    }).stdout
  parts.push(show(fx.parent))
  for (const m of [DOCS, SKILLS]) {
    const d = join(fx.parent, m)
    if (existsSync(join(d, '.git'))) parts.push(show(d))
  }
  parts.push(
    spawnSync(
      'git',
      ['submodule', 'foreach', '--quiet', 'git config --show-origin --get-regexp ".*"'],
      { cwd: fx.parent, env: fx.env, encoding: 'utf8' }
    ).stdout
  )
  // The raw files behind those views, plus the credential store.
  for (const f of [
    join(fx.parent, '.git', 'config'),
    join(fx.home, '.gitconfig'),
    join(fx.home, '.git-credentials'),
  ]) {
    if (existsSync(f)) parts.push(readFileSync(f, 'utf8'))
  }
  const modules = join(fx.parent, '.git', 'modules')
  if (existsSync(modules) && treeContains(modules, TOKEN)) parts.push('TOKEN-IN-.git/modules')
  parts.push(
    Object.keys(fx.env)
      .filter((k) => /^GIT_CONFIG_(COUNT|PARAMETERS|KEY|VALUE)/.test(k))
      .join(',')
  )
  return parts.join('\n')
}
