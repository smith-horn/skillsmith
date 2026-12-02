/**
 * SMI-7298 test helpers: build a throwaway checkout whose git-crypt sentinel is
 * in a chosen state, and run the lane scripts with an explicit, minimal env so
 * nothing from the host (GITHUB_*, a real key) leaks into the case.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
export const LANE_SCRIPT = join(REPO_ROOT, 'scripts', 'ci', 'declare-git-crypt-lane.sh')
export const LOCKED_SCRIPT = join(
  REPO_ROOT,
  'scripts',
  'ci',
  'declare-git-crypt-locked-by-design.sh'
)
export const SENTINEL = 'supabase/functions/_shared/cors.ts'
export const KEY_VALUE = 'SECRET-KEY-VALUE-MUST-NEVER-APPEAR'

export type SentinelState = 'CIPHERTEXT' | 'PLAINTEXT' | 'MISSING' | 'UNREADABLE'

/** git-crypt's real header: NUL "GITCRYPT" NUL, then ciphertext. */
export const CRYPT_HEADER = Buffer.concat([
  Buffer.from([0]),
  Buffer.from('GITCRYPT'),
  Buffer.from([0]),
])

export const CIPHER_BODY = Buffer.concat([CRYPT_HEADER, Buffer.from('opaque-bytes-0123456789')])
export const MIGRATION = 'supabase/migrations/20260101000000_x.sql'

export interface Tree {
  cwd: string
  envFile: string
  outFile: string
}

/** Stage everything; nothing is committed. GIT_* from a hook must not leak in. */
export function gitAdd(cwd: string): void {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' }
  for (const args of [
    ['init', '-q'],
    ['add', '-f', 'supabase'],
  ]) {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`fixture git ${args[0]} failed: ${r.stderr}`)
  }
}

export function makeTree(state: SentinelState, scratch?: string): Tree {
  const cwd = mkdtempSync(join(scratch ?? tmpdir(), 'lane-'))
  const body = state === 'CIPHERTEXT' ? CIPHER_BODY : '// plain\nselect 1;\n'
  for (const rel of [SENTINEL, MIGRATION]) {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true })
    writeFileSync(join(cwd, rel), body)
  }
  gitAdd(cwd)
  const path = join(cwd, SENTINEL)
  if (state === 'MISSING' || state === 'UNREADABLE') rmSync(path)
  // A directory where a tracked file belongs: exists, is not a regular file.
  // (chmod 000 would not stop root, which is what the container runs as.)
  if (state === 'UNREADABLE') mkdirSync(path)
  const envFile = join(cwd, 'github_env')
  const outFile = join(cwd, 'github_output')
  writeFileSync(envFile, 'PRE_EXISTING=1\n')
  writeFileSync(outFile, '')
  return { cwd, envFile, outFile }
}

export interface Run {
  status: number | null
  stdout: string
  stderr: string
  env: string
  out: string
}

export function runScript(
  script: string,
  args: string[],
  tree: Tree,
  vars: Record<string, string | undefined> = {},
  opts: { githubEnv?: boolean } = {}
): Run {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' }
  if (opts.githubEnv !== false) env.GITHUB_ENV = tree.envFile
  env.GITHUB_OUTPUT = tree.outFile
  for (const [k, v] of Object.entries(vars)) if (v !== undefined) env[k] = v
  const r = spawnSync('bash', [script, ...args], { cwd: tree.cwd, env, encoding: 'utf8' })
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    env: readFileSync(tree.envFile, 'utf8'),
    out: readFileSync(tree.outFile, 'utf8'),
  }
}

export const DECLARED = 'SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=1'
