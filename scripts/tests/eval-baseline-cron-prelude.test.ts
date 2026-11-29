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

  it('contains only plain words, so splitting on whitespace yields the real argv', () => {
    // Quotes, escapes, expansions and command substitution would let text that
    // looks like an argument belong to a different command (e.g.
    // `sh -c "turbo run build" --filter=...`). Ban them so the checks below see
    // exactly what the shell passes.
    expect(readPrelude()).not.toMatch(/["\\`$]/)
  })

  it('every turbo build is a direct turbo call carrying only the website exclusion', () => {
    const turboMentions = commands.filter((c) => /\bturbo\b/.test(c))
    const builds: string[][] = []
    for (const cmd of turboMentions) {
      const argv = turboArgv(cmd)
      // `sh -c`, `eval`, `echo` and friends: turbo named, but not what runs.
      expect(argv, `"${cmd}" mentions turbo but does not invoke it directly`).not.toBeNull()
      if (argv && isBuild(argv)) builds.push(argv)
    }
    expect(builds.length).toBeGreaterThan(0)
    for (const argv of builds) {
      // Exactly one filter, the exclusion: an extra include filter could bring
      // the website back into scope.
      expect(turboFilters(argv), `turbo ${argv.join(' ')} would build @skillsmith/website`).toEqual(
        [WEBSITE_FILTER]
      )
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

/** Turbo's own arguments when `cmd` runs turbo directly (`turbo …` or `npx [flags] turbo …`), else null. */
function turboArgv(cmd: string): string[] | null {
  const tokens = cmd.split(/\s+/)
  if (tokens[0] === 'turbo') return tokens.slice(1)
  if (tokens[0] !== 'npx') return null
  const at = tokens.findIndex((t, i) => i > 0 && !t.startsWith('-'))
  return at > 0 && tokens[at] === 'turbo' ? tokens.slice(at + 1) : null
}

/** True when turbo's arguments run the build task (`build`, or `run … build …`). */
function isBuild(argv: string[]): boolean {
  // Drop flags, and the value after a space-separated `--filter`/`-F`.
  const positional = argv.filter(
    (t, i) => !t.startsWith('-') && argv[i - 1] !== '--filter' && argv[i - 1] !== '-F'
  )
  return positional[0] === 'build' || (positional[0] === 'run' && positional.includes('build'))
}

/** Every filter turbo receives, normalised to `--filter=<value>`. */
function turboFilters(argv: string[]): string[] {
  const out: string[] = []
  argv.forEach((t, i) => {
    if (t.startsWith('--filter=')) out.push(t)
    else if (t === '--filter' || t === '-F') out.push(`--filter=${argv[i + 1] ?? ''}`)
    else if (t.startsWith('-F')) out.push(`--filter=${t.slice(2)}`)
  })
  return out
}

/** The script name an `npm run`/`npm run-script` command runs, or null. */
function npmRunScriptName(cmd: string): string | null {
  const tokens = cmd.split(/\s+/)
  if (tokens[0] !== 'npm') return null
  const runAt = tokens.findIndex((t) => t === 'run' || t === 'run-script')
  if (runAt < 0) return null
  return tokens.slice(runAt + 1).find((t) => !t.startsWith('-')) ?? null
}
