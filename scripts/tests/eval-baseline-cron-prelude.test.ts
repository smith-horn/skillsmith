/**
 * SMI-7159: the eval cron's build step must keep @skillsmith/website out of the
 * turbo build. The eval never uses the website, and building it in the cron
 * container hits the SMI-6426 EXDEV failure, which kills the run before the
 * eval starts.
 *
 * The original skip (`npm run build -- --filter=!@skillsmith/website`) was
 * silently dead: the root "build" script is compound
 * (`turbo run build && bash ...`), and npm appends `--` arguments to the end of
 * the whole script string, so the filter reached the trailing command instead
 * of turbo. These tests pin the property that matters — every build invocation
 * in the prelude actually hands the filter to turbo — not the exact command text.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(__dirname, '..', '..')
const CRON_SCRIPT = resolve(REPO_ROOT, 'scripts', 'eval-baseline-cron.sh')
const ROOT_PKG = resolve(REPO_ROOT, 'package.json')
const WEBSITE_FILTER = '--filter=!@skillsmith/website'

function readPrelude(): string {
  const src = readFileSync(CRON_SCRIPT, 'utf8')
  const match = src.match(/^EVAL_PRELUDE='([^']*)'$/m)
  if (!match) throw new Error('EVAL_PRELUDE assignment not found in eval-baseline-cron.sh')
  return match[1]
}

/** Split a prelude into simple commands on top-level `;`, `&&` and `||`. */
function simpleCommands(prelude: string): string[] {
  return prelude
    .split(/;|&&|\|\|/)
    .map((c) => c.trim())
    .filter((c) => c.length > 0)
}

const rootScripts: Record<string, string> = JSON.parse(readFileSync(ROOT_PKG, 'utf8')).scripts

describe('eval-baseline-cron.sh EVAL_PRELUDE (SMI-7159)', () => {
  const commands = simpleCommands(readPrelude())

  it('parses into commands, including the npm ci step (instrument check)', () => {
    // Presence control: if extraction broke, the assertions below would pass on
    // an empty list and prove nothing.
    expect(commands).toContain('npm ci')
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

  it('builds through turbo, and every turbo build excludes the website', () => {
    // Turbo 2 accepts both `turbo run build` and the `turbo build` shorthand.
    const turboBuilds = commands.filter((c) => /\bturbo\s+(run\s+)?build\b/.test(c))
    expect(turboBuilds.length).toBeGreaterThan(0)
    for (const cmd of turboBuilds) {
      expect(cmd.split(/\s+/), `"${cmd}" would build @skillsmith/website`).toContain(WEBSITE_FILTER)
    }
  })

  it('has no other route that builds the whole workspace', () => {
    for (const cmd of commands) {
      // Root "build" runs an unfiltered `turbo run build`, with or without args,
      // however npm is spelled (`run`/`run-script`, flags before the name).
      expect(
        npmRunScriptName(cmd),
        `"${cmd}" runs the root build, which includes the website`
      ).not.toBe('build')
    }
  })
})

/** The script name an `npm run`/`npm run-script` command runs, or null. */
function npmRunScriptName(cmd: string): string | null {
  const tokens = cmd.split(/\s+/)
  if (tokens[0] !== 'npm') return null
  const runAt = tokens.findIndex((t) => t === 'run' || t === 'run-script')
  if (runAt < 0) return null
  return tokens.slice(runAt + 1).find((t) => !t.startsWith('-')) ?? null
}
