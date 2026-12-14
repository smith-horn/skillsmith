/**
 * SMI-7306 (ADR-186): the workflows without a detection job declare their
 * git-crypt lane through the inline action. Pins the action's shape, every
 * call site, the grant workflow's tail, and the absence of any bare
 * key-presence gate or direct unlock anywhere under .github.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parse as parseYaml } from 'yaml'
import { describe, expect, it } from 'vitest'
import { REPO_ROOT, makeTree } from './git-crypt-lane.helpers'

interface Step {
  id?: string
  name?: string
  if?: string
  uses?: string
  run?: string
  shell?: string
  env?: Record<string, string>
  with?: Record<string, string>
}
interface Job {
  steps: Step[]
}
const read = (p: string) => readFileSync(join(REPO_ROOT, p), 'utf8')
const workflow = (f: string) =>
  parseYaml(read(`.github/workflows/${f}`)) as { jobs: Record<string, Job> }

const INLINE = './.github/actions/declare-git-crypt-lane-inline'
const INLINE_FILE = '.github/actions/declare-git-crypt-lane-inline/action.yml'
const KEY = '${{ secrets.GIT_CRYPT_KEY }}'
const RUN = "${{ steps.lane.outputs.decision == 'run' }}"
const ACK = "${{ steps.lane.outputs.decision == 'ack' }}"

const EXPECTED: Record<string, string[]> = {
  'e2e-tests.yml': [
    'docker-build',
    'cli-e2e-tests',
    'mcp-e2e-tests',
    'report-results',
    'collect-baselines',
  ],
  'publish.yml': [
    'docker-build',
    'validate',
    'publish-core',
    'publish-mcp-server',
    'publish-cli',
    'publish-enterprise',
  ],
  'grant-reactivate-concurrency.yml': ['concurrency-test'],
}

const sitesIn = (f: string) =>
  Object.entries(workflow(f).jobs).flatMap(([name, job]) =>
    job.steps.filter((s) => s.uses === INLINE).map((step) => ({ name, job, step }))
  )

// --- 1. no bare gate or direct unlock -----------------------------------------
// Code lines (comments dropped) that touch the key in any way other than handing
// it to an action, or that call the unlock action directly. An allowlist, so a
// gate in any syntax (env., secrets., env['...']) counts. Indexing secrets or
// env at all is flagged too: nothing under .github does it, and a computed name
// (secrets[format(...)]) would hide the key from a literal match. A trigger
// path naming the unlock action is not a call.
const HANDOFF = /^\s+git-crypt-key: \$\{\{ secrets\.GIT_CRYPT_KEY \}\}$/
const UNLOCK_CALL = /uses:\s*['"]?\.\/\.github\/actions\/unlock-git-crypt\b/
const INDEXED = /\b(secrets|env)\s*\[/i
const bareLines = (text: string) =>
  text
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .filter(
      (l) =>
        (/GIT_CRYPT_KEY/i.test(l) && !HANDOFF.test(l)) || UNLOCK_CALL.test(l) || INDEXED.test(l)
    )
    .map((l) => l.trim())

// Files allowed to read the key or unlock directly, with the exact flagged lines
// each may hold, so a new gate added to an exempt file still fails.
const EXEMPT: Record<string, string[]> = {
  // The unlock action itself consumes the key.
  '.github/actions/unlock-git-crypt/action.yml': [
    'GIT_CRYPT_KEY: ${{ inputs.git-crypt-key }}',
    'echo "$GIT_CRYPT_KEY" | base64 -d > /tmp/git-crypt-key',
  ],
  // The lane action passes the key to decide, and unlocks on decision == run.
  '.github/actions/declare-git-crypt-lane/action.yml': [
    'GIT_CRYPT_KEY: ${{ inputs.git-crypt-key }}',
    'uses: ./.github/actions/unlock-git-crypt',
  ],
  // Fails closed at "Verify git-crypt key present" before each unlock.
  '.github/workflows/deploy-edge-functions.yml': [
    ...Array<string[]>(2).fill([
      'GIT_CRYPT_KEY: ${{ secrets.GIT_CRYPT_KEY }}',
      'if [ -z "$GIT_CRYPT_KEY" ]; then',
      'echo "::error::GIT_CRYPT_KEY secret is not set \u2014 cannot deploy encrypted edge functions"',
      'uses: ./.github/actions/unlock-git-crypt',
    ]),
  ].flat(),
}

const scanTargets = () => [
  ...readdirSync(join(REPO_ROOT, '.github/workflows'))
    .filter((n) => /\.ya?ml$/.test(n))
    .map((n) => `.github/workflows/${n}`),
  ...readdirSync(join(REPO_ROOT, '.github/actions')).map((d) => `.github/actions/${d}/action.yml`),
]

describe('no bare key-presence gate or direct unlock under .github', () => {
  it('CONTROL: the scan finds a gate in any syntax and a direct unlock, not a handoff, comment or trigger path', () => {
    const fixture = [
      "        if: ${{ env.GIT_CRYPT_KEY != '' }}",
      "        if: ${{ secrets.GIT_CRYPT_KEY != '' }}",
      "        if: env['GIT_CRYPT_KEY'] != ''",
      "        if: ${{ secrets[format('GIT_{0}_KEY', 'CRYPT')] != '' }}",
      "        if: ${{ SECRETS[format('GIT_{0}_KEY', 'CRYPT')] != '' }}",
      '      GIT_CRYPT_KEY: ${{ secrets.GIT_CRYPT_KEY }}',
      '        uses: ./.github/actions/unlock-git-crypt',
      '        uses: "./.github/actions/unlock-git-crypt"',
      '          git-crypt-key: ${{ secrets.GIT_CRYPT_KEY }}',
      '          token: ${{ secrets.GITHUB_TOKEN }}',
      '      # env.GIT_CRYPT_KEY in a comment is fine',
      "      - '.github/actions/unlock-git-crypt/**'",
    ].join('\n')
    expect(bareLines(fixture)).toEqual([
      "if: ${{ env.GIT_CRYPT_KEY != '' }}",
      "if: ${{ secrets.GIT_CRYPT_KEY != '' }}",
      "if: env['GIT_CRYPT_KEY'] != ''",
      "if: ${{ secrets[format('GIT_{0}_KEY', 'CRYPT')] != '' }}",
      "if: ${{ SECRETS[format('GIT_{0}_KEY', 'CRYPT')] != '' }}",
      'GIT_CRYPT_KEY: ${{ secrets.GIT_CRYPT_KEY }}',
      'uses: ./.github/actions/unlock-git-crypt',
      'uses: "./.github/actions/unlock-git-crypt"',
    ])
  })

  it('CONTROL: the scan covers the three migrated workflows and every action', () => {
    const targets = scanTargets()
    for (const f of Object.keys(EXPECTED)) expect(targets).toContain(`.github/workflows/${f}`)
    expect(targets).toContain(INLINE_FILE)
  })

  it.each(Object.keys(EXEMPT))('%s holds exactly its allowed lines, no more and no fewer', (f) => {
    expect(bareLines(read(f))).toEqual(EXEMPT[f])
  })

  it('no file outside the exemptions has one', () => {
    const found = scanTargets()
      .filter((f) => !(f in EXEMPT))
      .flatMap((f) => bareLines(read(f)).map((l) => `${f}: ${l}`))
    expect(found).toEqual([])
  })
})

// --- 2 and 3. call sites and position -----------------------------------------
describe.each(Object.keys(EXPECTED))('%s call sites', (f) => {
  const sites = sitesIn(f)

  it('declares in exactly the expected jobs, once each', () => {
    expect(sites.map((s) => s.name).sort()).toEqual([...EXPECTED[f]].sort())
  })

  it('each site passes only the key and has id lane', () => {
    for (const { step } of sites) {
      expect(step.with).toEqual({ 'git-crypt-key': KEY })
      expect(step.id).toBe('lane')
      expect(step.if).toBeUndefined()
    }
  })

  it('only actions/checkout precedes each declaration', () => {
    for (const { job, step } of sites) {
      const before = job.steps.slice(0, job.steps.indexOf(step))
      expect(before.map((s) => s.uses?.split('@')[0])).toEqual(['actions/checkout'])
    }
  })
})

// --- 4. grant tail -------------------------------------------------------------
describe('grant-reactivate-concurrency tail', () => {
  const job = workflow('grant-reactivate-concurrency.yml').jobs['concurrency-test']
  const after = job.steps.slice(job.steps.findIndex((s) => s.uses === INLINE) + 1)

  it('cleanup is always(), the skip notice is ack, setup-node is ungated, the rest is run', () => {
    const conditions = after.map((s) => [s.name, s.if])
    expect(conditions).toEqual([
      ['Setup Node.js', undefined],
      ['Install root dependencies', RUN],
      ['Resolve Supabase CLI pin', RUN],
      ['Install Supabase CLI', RUN],
      ['Verify installed Supabase CLI matches the pin', RUN],
      ['Start local Supabase (leaner service set)', RUN],
      ['Capture service-role key', RUN],
      ['Run concurrency test', RUN],
      ['Skip summary (lane acknowledged locked)', ACK],
      ['Stop local Supabase', 'always()'],
    ])
  })

  it('both path-filtered triggers re-run on every lane input', () => {
    const on = (
      parseYaml(read('.github/workflows/grant-reactivate-concurrency.yml')) as {
        on: Record<'pull_request' | 'push', { paths: string[] }>
      }
    ).on
    for (const trigger of ['pull_request', 'push'] as const) {
      expect(on[trigger].paths).toEqual(
        expect.arrayContaining([
          '.github/actions/unlock-git-crypt/**',
          '.github/actions/declare-git-crypt-lane*/**',
          'scripts/ci/declare-git-crypt-lane.sh',
          'scripts/ci/git-crypt-tree-state.mjs',
          '.github/workflows/grant-reactivate-concurrency.yml',
        ])
      )
    }
  })

  it('the job no longer carries the key in its env', () => {
    expect(read('.github/workflows/grant-reactivate-concurrency.yml')).not.toMatch(
      /^\s+GIT_CRYPT_KEY:/m
    )
  })
})

// --- 5, 6 and 7. the inline action ---------------------------------------------
const inline = parseYaml(read(INLINE_FILE)) as {
  outputs: Record<string, { value: string }>
  runs: { using: string; steps: Step[] }
}
const ci = workflow('ci.yml')

describe('declare-git-crypt-lane-inline action', () => {
  const steps = inline.runs.steps
  const byId = (id: string) => steps.find((s) => s.id === id)

  it('runs exactly classify, filter, default, declare, in that order', () => {
    expect(inline.runs.using).toBe('composite')
    expect(steps.map((s) => s.id)).toEqual(['classify', 'filter', 'default', 'declare'])
  })

  it('classify has no fallback and takes the class from event data only', () => {
    expect(byId('classify')?.run).toBe('bash scripts/ci/declare-git-crypt-lane.sh classify')
    const env = byId('classify')?.env ?? {}
    expect(env.PR_AUTHOR).toBe('${{ github.event.pull_request.user.login }}')
    expect(JSON.stringify(env)).not.toMatch(/actor|secrets\./i)
  })

  it('the filter runs on pull_request only, in git mode on the event base SHA', () => {
    const f = byId('filter')
    expect(f?.if).toBe("${{ github.event_name == 'pull_request' }}")
    expect(f?.uses).toMatch(/^dorny\/paths-filter@[0-9a-f]{40}$/)
    expect(f?.with?.token).toBe('')
    expect(f?.with?.base).toBe('${{ github.event.pull_request.base.sha }}')
    expect(byId('default')?.if).toBe("${{ github.event_name != 'pull_request' }}")
    expect(byId('default')?.run).toBe('echo "encrypted_touched=false" >> "$GITHUB_OUTPUT"')
  })

  it('the filter is pinned to the same SHA as ci.yml', () => {
    const ciFilter = ci.jobs['detect-changes'].steps.find((s) => s.id === 'filter')
    expect(byId('filter')?.uses).toBe(ciFilter?.uses)
  })

  it('declare wires the nested action and its inputs, and the output is its decision', () => {
    expect(byId('declare')?.uses).toBe('./.github/actions/declare-git-crypt-lane')
    expect(byId('declare')?.with).toEqual({
      'git-crypt-key': '${{ inputs.git-crypt-key }}',
      'lane-class': '${{ steps.classify.outputs.lane_class }}',
      'encrypted-touched':
        '${{ steps.filter.outputs.encrypted_touched || steps.default.outputs.encrypted_touched }}',
    })
    expect(inline.outputs).toEqual({
      decision: {
        description: 'run or ack, from the declare action.',
        value: '${{ steps.declare.outputs.decision }}',
      },
    })
  })

  it('the nested declare action exposes its decide step as decision', () => {
    const lane = parseYaml(read('.github/actions/declare-git-crypt-lane/action.yml')) as {
      outputs: Record<string, { value: string }>
    }
    expect(Object.keys(lane.outputs)).toEqual(['decision'])
    expect(lane.outputs.decision.value).toBe('${{ steps.decide.outputs.decision }}')
  })

  it("the encrypted_touched patterns equal ci.yml's", () => {
    const patterns = (s: Step | undefined) =>
      (parseYaml(s?.with?.filters ?? '') as Record<string, string[]>).encrypted_touched
    const ciFilter = ci.jobs['detect-changes'].steps.find((s) => s.id === 'filter')
    expect(patterns(byId('filter'))).toEqual(patterns(ciFilter))
    expect(patterns(byId('filter'))).toHaveLength(4)
  })
})

// --- 8. classify failure fails the step ----------------------------------------
describe('inline classify step', () => {
  const run = inline.runs.steps.find((s) => s.id === 'classify')?.run ?? ''
  const exec = (body: string | null) => {
    const tree = makeTree('PLAINTEXT')
    if (body !== null) {
      mkdirSync(join(tree.cwd, 'scripts/ci'), { recursive: true })
      writeFileSync(join(tree.cwd, 'scripts/ci/declare-git-crypt-lane.sh'), body)
    }
    const r = spawnSync('bash', ['-e', '-c', run], {
      cwd: tree.cwd,
      env: { PATH: process.env.PATH ?? '', GITHUB_OUTPUT: tree.outFile },
    })
    return { status: r.status, out: readFileSync(tree.outFile, 'utf8') }
  }

  it('CONTROL: a script that classifies emits the class and exits 0', () => {
    const r = exec('#!/usr/bin/env bash\necho "lane_class=trusted-pr" >> "$GITHUB_OUTPUT"\n')
    expect(r).toEqual({ status: 0, out: 'lane_class=trusted-pr\n' })
  })

  it.each([
    ['script missing', null],
    ['script fails before emitting', '#!/usr/bin/env bash\nexit 1\n'],
  ])('%s: the step fails and emits no class', (_label, body) => {
    const r = exec(body)
    expect(r.status).not.toBe(0)
    expect(r.out).toBe('')
  })
})

// SMI-7346: concurrency-audit-pr.yml holds no git-crypt key. The one path from it to
// encrypted content is scan-diff.sh's Pattern 4, which greps supabase/functions for
// tables named in *.sql input. That is safe only while its CODE_FILES pathspec admits
// no .sql and no supabase/ path; widening it means declaring a git-crypt lane first,
// or a missing key would grep ciphertext and report "no write sites" without failing.
describe('concurrency-audit-pr.yml scans no path that needs the git-crypt key', () => {
  // The whole `CODE_FILES=$(git diff ... || true)` command, whitespace-normalised.
  const codeCommand = (stepRun: string): string => {
    const start = stepRun.indexOf('CODE_FILES=$(git diff')
    if (start < 0) throw new Error('CODE_FILES=$(git diff not found in the diff step')
    const end = stepRun.indexOf('|| true)', start)
    if (end < 0) throw new Error('end of the CODE_FILES command (`|| true)`) not found')
    return stepRun.slice(start, end).replace(/\s+/g, ' ').trim()
  }
  const diffRun = () => {
    const step = workflow('concurrency-audit-pr.yml').jobs.audit.steps.find(
      (s) => (s as { id?: string }).id === 'diff'
    )
    if (step?.run === undefined) throw new Error('no step with id diff in the audit job')
    return step.run
  }
  // An allowlist, not a pattern: every pathspec is website source, none is .sql or
  // under supabase/. Any edit to this command fails here, so whoever widens it
  // decides first whether the scan now needs the git-crypt key.
  const EXPECTED =
    'CODE_FILES=$(git diff "$BASE_SHA"..."$HEAD_SHA" --name-only --diff-filter=ACMR -- \\ ' +
    "'packages/website/src/pages/**/*.astro' \\ " +
    "'packages/website/src/components/**/*.astro' \\ " +
    "'packages/website/src/layouts/**/*.astro' \\ " +
    "'packages/website/src/**/*.ts' \\ " +
    "'packages/website/src/**/*.tsx' \\ " +
    '2>/dev/null'

  it('CONTROL: each of five planted pathspec forms makes the command a mismatch', () => {
    const live = diffRun()
    const anchor = "'packages/website/src/**/*.tsx' \\"
    expect(live, 'plant anchor present').toContain(anchor)
    for (const planted of [
      "'supabase/migrations/**/*.sql'",
      '"db/**/*.sql"',
      "'supabase/**/*.{sql,ts}'",
      '"$EXTRA_PATHS"',
      "'packages/website/src/**/*.mjs'",
    ]) {
      const text = live.replace(anchor, `${anchor}\n            ${planted} \\`)
      expect(text, `${planted}: the plant changed the step text`).not.toBe(live)
      expect(codeCommand(text), planted).not.toBe(EXPECTED)
    }
  })

  it('the CODE_FILES command is exactly the reviewed website-only pathspec', () => {
    expect(
      codeCommand(diffRun()),
      'this command changed: if it can now name a .sql or supabase/ path, the scan reaches encrypted content without a key, so declare a git-crypt lane first (SMI-7346); then update EXPECTED'
    ).toBe(EXPECTED)
  })

  it('CODE_FILES has one source: the pinned command, passed through the diff output', () => {
    const text = read('.github/workflows/concurrency-audit-pr.yml')
    // One shell assignment (the pinned command) and no append anywhere.
    expect(text.match(/\bCODE_FILES\+?=/g), 'shell assignments of CODE_FILES').toEqual([
      'CODE_FILES=',
    ])
    // The diff step writes the code_files output once; the scan step reads only that.
    expect(text.match(/code_files<</g)?.length, 'code_files output writes').toBe(1)
    const steps = workflow('concurrency-audit-pr.yml').jobs.audit.steps
    const readers = steps.filter((s) => s.env?.CODE_FILES !== undefined)
    expect(
      readers.map((s) => s.env?.CODE_FILES),
      'every env CODE_FILES comes from the diff step'
    ).toEqual(['${{ steps.diff.outputs.code_files }}'])
  })

  it('no step calls the unlock action and no step keeps the old unlock id', () => {
    const text = read('.github/workflows/concurrency-audit-pr.yml')
    expect(text).not.toMatch(UNLOCK_CALL)
    expect(text).not.toMatch(/unlock_git_crypt/)
  })
})
