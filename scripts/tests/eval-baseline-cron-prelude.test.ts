/**
 * SMI-7159: the eval cron's build step must keep @skillsmith/website out of the
 * turbo build. The eval never uses the website, and building it in the cron
 * container hits the SMI-6426 EXDEV failure, which kills the run before the
 * eval starts.
 *
 * The original skip (`npm run build -- --filter=!@skillsmith/website`) never
 * reached turbo: the root "build" script is compound (`turbo run build && bash
 * ...`), and npm appends `--` arguments to the end of the whole script string.
 *
 * Approximate shell parsing proved unreliable in review (quoted `sh -c`,
 * redirections and pipes each let the filter text sit beside turbo without
 * reaching it). So the prelude is restricted to an alphabet in which splitting
 * on `;` and `&&` IS the shell's own command split, and the one build command
 * must be exactly BUILD_CMD.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(__dirname, '..', '..')
const CRON_SCRIPT = resolve(REPO_ROOT, 'scripts', 'eval-baseline-cron.sh')
const ROOT_PKG = resolve(REPO_ROOT, 'package.json')
const BUILD_CMD = 'npx --no-install turbo run build --filter=!@skillsmith/website'

function readPrelude(): string {
  const src = readFileSync(CRON_SCRIPT, 'utf8')
  const match = src.match(/^EVAL_PRELUDE='([^']*)'$/m)
  if (!match) throw new Error('EVAL_PRELUDE assignment not found in eval-baseline-cron.sh')
  return match[1]
}

/** Split on `;` and `&&`. Exact only for preludes that pass the alphabet check. */
function simpleCommands(prelude: string): string[] {
  return prelude
    .split(/;|&&/)
    .map((c) => c.trim())
    .filter((c) => c.length > 0)
}

const rootScripts: Record<string, string> = JSON.parse(readFileSync(ROOT_PKG, 'utf8')).scripts

describe('eval-baseline-cron.sh EVAL_PRELUDE (SMI-7159)', () => {
  const prelude = readPrelude()
  const commands = simpleCommands(prelude)

  it('parses into commands, including the npm ci step (instrument check)', () => {
    // Presence control: if extraction broke, the assertions below would pass on
    // an empty list and prove nothing.
    expect(commands).toContain('npm ci')
  })

  it('uses only an alphabet with no quoting, redirection, pipes or expansion', () => {
    // ASCII words plus the separators `;` and `&&`. No quotes, `\`, `$`, `` ` ``,
    // `<`, `>`, `|`, `(`, `)`, `{`, `}`, `*`, `?`, newline or non-ASCII
    // lookalikes, so the split above matches how the shell reads it.
    expect(prelude).toMatch(/^[A-Za-z0-9 _./=@!;&-]+$/)
    // `&` only as `&&`: a lone `&` backgrounds a command.
    expect(prelude.replace(/&&/g, '')).not.toContain('&')
  })

  it('never passes `--` arguments to a compound root npm script', () => {
    for (const cmd of commands) {
      const m = cmd.match(/^npm run (\S+) -- /)
      if (!m) continue
      const body = rootScripts[m[1]]
      expect(body, `root script "${m[1]}" is missing`).toBeDefined()
      // Arguments after `--` land on the LAST command of a compound script.
      expect(
        body,
        `"${cmd}" targets a compound script; its args would miss the first command`
      ).not.toMatch(/&&|\|\||;/)
    }
  })

  it('is exactly the expected command sequence', () => {
    // Pinned in full (owner decision, final review round): any extra command can
    // change what BUILD_CMD does without touching it, e.g.
    // `TURBO_BINARY_PATH=/bin/true`, a PATH or cd change, or npm config. Editing
    // the prelude means updating this list; the assertions below say why a
    // given edit is dangerous.
    expect(commands).toEqual([
      'set -e',
      'cd /app',
      'npm ci',
      'npm rebuild better-sqlite3 onnxruntime-node esbuild hnswlib-node --ignore-scripts=false',
      BUILD_CMD,
      'bash scripts/lib/check-dist-fresh.sh --write-sentinel',
    ])
  })

  it('builds through exactly one turbo command, with the website excluded', () => {
    const turbo = commands.filter((c) => /turbo/.test(c))
    expect(turbo).toEqual([BUILD_CMD])
  })

  it('has no other command that builds, or that touches the website', () => {
    for (const cmd of commands) {
      if (cmd === BUILD_CMD) continue
      // `npm rebuild` (native modules) is a different word and stays allowed.
      expect(cmd.split(' '), `"${cmd}" runs a build outside BUILD_CMD`).not.toContain('build')
      expect(cmd, `"${cmd}" touches the website`).not.toMatch(/website|astro/i)
      // Any npm script invocation of the root build, however spelled.
      expect(cmd, `"${cmd}" runs an npm build script`).not.toMatch(
        /^npm\b.*\brun(-script)?\b.*\bbuild\b/
      )
    }
  })
})
