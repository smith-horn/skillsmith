/**
 * SMI-7298 Wave 3 (ADR-186 section 5): proves the runtime tripwire in REAL vitest. Every fixture in
 * scripts/tests/fixtures/encrypted-read-tripwire/cases runs in a spawned vitest using the real shared
 * preset (so the production setup-file install path is the thing tested), under three
 * execution shapes. The expected verdict of each fixture is DECLARED below, before any run, and the
 * actual verdict is compared to it.
 *
 * Verdict kinds:
 *   test      the test itself fails, with the tripwire message naming the path
 *   afterAll  every test passes (the violation was caught or swallowed) but the FILE fails in afterAll
 *   pass      the file passes (a guarded read, an unprotected read, a listing, or a KNOWN MISS that the
 *             fixture asserts is not seen)
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { describeDecrypted } from '../lib/git-crypt-lock.ts'

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const FIXTURE_DIR = 'scripts/tests/fixtures/encrypted-read-tripwire'
const MIGRATIONS = join(ROOT, 'supabase/migrations')

type Verdict = 'test' | 'afterAll' | 'pass'

/**
 * Declared expectations, written BEFORE any run. `api` is the fs function the tripwire must name,
 * `file` which target it must name (A is the first migration, B the second); both are checked in
 * the message, together with the fixture's own file as the caller, so an unrelated violation cannot
 * satisfy a must-fail fixture.
 */
interface Declared {
  v: Verdict
  api?: string
  file?: 'A' | 'B'
}
const t = (api: string, file: 'A' | 'B' = 'A'): Declared => ({ v: 'test', api, file })
const a = (api: string, file: 'A' | 'B' = 'A'): Declared => ({ v: 'afterAll', api, file })
const P: Declared = { v: 'pass' }
export const DECLARED: Record<string, Declared> = {
  // must fail: the read is uncaught, so the test itself fails with the tripwire message
  'fail-env-computed': t('readFileSync'),
  'fail-two-module-path': t('readFileSync'),
  'fail-guard-imported-unused': t('readFileSync'),
  'fail-negative-content-assertion': t('readFileSync'),
  'fail-generic-slurp': t('readFileSync'),
  'fail-stream': t('createReadStream'),
  'fail-async-callback': t('readFile'),
  'fail-promise': t('readFile'),
  'fail-dir-walk-then-read': t('readFileSync'),
  'fail-symlink': t('readFileSync'),
  'fail-url-path': t('readFileSync'),
  'fail-buffer-path': t('readFileSync'),
  'fail-openSync': t('openSync'),
  'fail-open-callback': t('open'),
  'fail-promises-open': t('open'),
  'fail-openAsBlob': t('openAsBlob'),
  'fail-copyFileSync': t('copyFileSync'),
  'fail-cpSync': t('cpSync'),
  'fail-different-path-in-allowance': t('readFileSync', 'B'),
  'fail-vimock-delegating': t('readFileSync'),
  'fail-vi-importactual': t('readFileSync'),
  // a descriptor or handle opened under an allowance does not outlive it
  'fail-descriptor-readSync-after-allowance': t('readSync'),
  'fail-descriptor-readFileSync-after-allowance': t('readFileSync'),
  'fail-filehandle-read-after-allowance': t('FileHandle.read'),
  'fail-filehandle-readFile-after-allowance': t('FileHandle.readFile'),
  // must fail via afterAll only: the violation is caught or swallowed, only the record fails the file
  'fail-try-catch-swallowed': a('readFileSync'),
  'fail-detached-after-settle': a('readFileSync'),
  'fail-concurrent-raw-read': a('readFileSync'),
  'fail-stream-after-close': a('readFileSync'),
  'fail-later-caught-violation': a('readFileSync'),
  'fail-throwing-thenable': a('readFileSync'),
  // must pass
  'pass-guarded-readDecrypted': P,
  'pass-guarded-state-and-skip': P,
  'pass-guarded-describe': P,
  'pass-guarded-importDecrypted': P,
  'pass-guarded-promise-allowance': P,
  'pass-guarded-stream-allowance': P,
  'pass-descriptor-within-allowance': P,
  'pass-plaintext-file': P,
  'pass-json-file': P,
  'pass-listing-only': P,
  'pass-selfcheck-consumed': P,
  // known misses, each asserting the read was NOT seen
  'miss-child-process': P,
  'miss-worker-thread': P,
  'miss-hard-link': P,
  'miss-captured-before-install': P,
}

interface FileResult {
  status: string
  message: string
  assertionStatuses: string[]
  failures: string
}

function listing(): string[] {
  return readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith('.sql'))
    .sort()
}

function runFixtures(args: string[]): Map<string, FileResult> {
  const names = listing()
  const outDir = mkdtempSync(join(tmpdir(), 'tripwire-fixtures-'))
  const outFile = join(outDir, 'result.json')
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (
      !k.startsWith('VITEST') &&
      !k.startsWith('SKILLSMITH_ENCRYPTED_READ_TRIPWIRE') &&
      k !== 'GITHUB_ACTIONS'
    ) {
      env[k] = v
    }
  }
  Object.assign(env, {
    TRIPWIRE_TARGET: join(MIGRATIONS, names[0]),
    TRIPWIRE_TARGET_B: join(MIGRATIONS, names[1]),
    TRIPWIRE_TARGET_DIR: MIGRATIONS,
    TRIPWIRE_TARGET_NAME: names[0],
  })
  const run = spawnSync(
    process.execPath,
    [
      join(ROOT, 'node_modules/vitest/vitest.mjs'),
      'run',
      '--config',
      join(ROOT, FIXTURE_DIR, 'vitest.fixture.config.ts'),
      '--reporter=json',
      `--outputFile=${outFile}`,
      ...args,
    ],
    { cwd: ROOT, env, encoding: 'utf8', timeout: 240_000 }
  )
  if (!existsSync(outFile)) {
    throw new Error(`fixture run produced no report (status ${run.status}): ${run.stderr}`)
  }
  const report = JSON.parse(readFileSync(outFile, 'utf8')) as {
    testResults: {
      name: string
      status: string
      message: string
      assertionResults: { status: string; failureMessages: string[] }[]
    }[]
  }
  rmSync(outDir, { recursive: true, force: true })
  const out = new Map<string, FileResult>()
  for (const f of report.testResults) {
    const base = f.name.split('/').pop()!.replace('.fixture.ts', '')
    out.set(base, {
      status: f.status,
      message: f.message ?? '',
      assertionStatuses: f.assertionResults.map((a) => a.status),
      failures: f.assertionResults.flatMap((a) => a.failureMessages).join('\n'),
    })
  }
  return out
}

function verdictOf(r: FileResult): Verdict | 'other' {
  if (r.status === 'passed') return 'pass'
  if (r.status !== 'failed') return 'other'
  if (r.assertionStatuses.length > 0 && r.assertionStatuses.every((s) => s === 'passed')) {
    return 'afterAll'
  }
  return 'test'
}

const MODES: [string, string[]][] = [
  ['isolated, forks', ['--pool=forks']],
  [
    '--no-isolate, forks, one file at a time (a shared process)',
    ['--pool=forks', '--no-isolate', '--no-file-parallelism'],
  ],
  ['isolated, threads', ['--pool=threads']],
]

const TITLE = 'encrypted-read tripwire fixtures (spawned vitest, real preset)'
// The fixtures read real migrations, so on a locked lane (post-merge-verify, Dependabot) they can
// only see ciphertext. The shared guard decides: a declared lock skips with the reason in the
// title, an undeclared one throws. A checkout without the tree skips as before.
const READ_BY_FIXTURES = existsSync(MIGRATIONS)
  ? listing()
      .slice(0, 2)
      .map((n) => join(MIGRATIONS, n))
  : []
const fixtures = (fn: () => void): void =>
  READ_BY_FIXTURES.length < 2
    ? describe.skip(TITLE, fn)
    : describeDecrypted(READ_BY_FIXTURES, TITLE, fn)

fixtures(() => {
  for (const [label, args] of MODES) {
    it(`every fixture gets its declared verdict: ${label}`, () => {
      const actual = runFixtures(args)
      const mismatches: string[] = []
      const names = listing()
      const esc = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      for (const [name, want] of Object.entries(DECLARED)) {
        const r = actual.get(name)
        if (!r) {
          mismatches.push(`${name}: no result (declared ${want.v})`)
          continue
        }
        const got = verdictOf(r)
        if (got !== want.v) {
          mismatches.push(
            `${name}: declared ${want.v}, got ${got} (${r.message || r.failures})`.slice(0, 400)
          )
          continue
        }
        if (want.v === 'pass') continue
        const file = esc(`supabase/migrations/${names[want.file === 'B' ? 1 : 0]}`)
        const api = esc(want.api as string)
        const text = `${r.failures}\n${r.message}`
        const named =
          want.v === 'test'
            ? new RegExp(
                `\\[encrypted-read-tripwire\\] ${api}\\(${file}\\) read from \\S*${esc(name)}\\.fixture\\.ts`
              )
            : new RegExp(
                `raw read\\(s\\) of encrypted paths[\\s\\S]*${api}\\(${file}\\) from \\S*${esc(name)}\\.fixture\\.ts`
              )
        if (!named.test(text)) {
          mismatches.push(
            `${name}: failed (${want.v}), but not naming ${want.api}(${file}) from ${name}.fixture.ts: ${text.slice(0, 300)}`
          )
        }
      }
      for (const name of actual.keys()) {
        if (!(name in DECLARED)) mismatches.push(`${name}: a fixture with no declared verdict`)
      }
      expect(mismatches).toEqual([])
    }, 280_000)
  }
})
