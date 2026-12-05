/**
 * SMI-7298 (Change 3): a sealed PATH directory for "tool X is unavailable"
 * tests. Deleting a stub is not enough on a host that really has the tool
 * (ubuntu-latest ships procps, so `/usr/bin/pgrep` stays reachable). Instead the
 * test's PATH ends in a directory of symlinks to exactly the tools it needs.
 *
 * Both directions fail loudly instead of quietly changing what the test proves:
 * - an included tool that does not resolve throws, naming it;
 * - an omitted tool that still resolves under the sealed PATH throws, naming
 *   it, because the test would then exercise the tool, not its absence.
 */
import { spawnSync } from 'child_process'
import { mkdirSync, rmSync, symlinkSync } from 'fs'
import { join } from 'path'

/** The tools the repo's bash scripts and their shims rely on (from pathWithoutDocker). */
export const BASE_TOOLS: readonly string[] = Object.freeze([
  'bash',
  'sh',
  'env',
  'git',
  'perl',
  'node',
  'sed',
  'tr',
  'grep',
  'awk',
  'cat',
  'head',
  'tail',
  'wc',
  'cut',
  'sort',
  'uniq',
  'paste',
  'basename',
  'dirname',
  'mkdir',
  'rm',
  'mv',
  'cp',
  'ln',
  'ls',
  'date',
  'uname',
  'df',
  'mount',
  'readlink',
  'stat',
  'id',
  'sleep',
  'tput',
  'touch',
  'chmod',
  'find',
  'xargs',
  'diff',
  'mktemp',
  'realpath',
  'true',
  'false',
])

/** The executable file `tool` resolves to on `path`, or null. Builtins do not count. */
export function resolveOnPath(tool: string, path: string | undefined): string | null {
  // `type -P` searches PATH only; `command -v true` would answer "true", the builtin.
  const r = spawnSync('/bin/bash', ['-c', 'type -P -- "$1"', 'bash', tool], {
    encoding: 'utf8',
    env: { PATH: path ?? '' },
  })
  const p = (r.stdout ?? '').trim()
  return r.status === 0 && p.startsWith('/') ? p : null
}

/**
 * Create `<root>/<name>` holding a symlink for each of `tools`, resolved on the
 * current PATH, and return it. Throws when a tool does not resolve, when a tool
 * is both included and omitted, or when an omitted tool still resolves under a
 * PATH of only the sealed directory.
 */
export function sealedToolDir(
  root: string,
  tools: readonly string[],
  { omit = [], name = 'sealed-bin' }: { omit?: readonly string[]; name?: string } = {}
): string {
  const clash = tools.filter((t) => omit.includes(t))
  if (clash.length > 0) {
    throw new Error(`sealedToolDir: ${clash.join(', ')} both included and omitted`)
  }
  const dir = join(root, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  for (const t of tools) {
    const p = resolveOnPath(t, process.env.PATH)
    if (p === null) {
      throw new Error(
        `sealedToolDir: ${t} does not resolve on PATH, so the sealed dir cannot hold it`
      )
    }
    symlinkSync(p, join(dir, t))
  }
  for (const t of omit) {
    const leak = resolveOnPath(t, dir)
    if (leak !== null) {
      throw new Error(`sealedToolDir: ${t} resolves under the sealed PATH (${leak})`)
    }
  }
  return dir
}
