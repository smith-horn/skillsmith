/**
 * SMI-7372 D2/D3/D8: the CI fixture verdict (verifyReport), the real-gitleaks run when the binary
 * is available, the --redact flag on every gitleaks invocation, and the canary wiring in the three
 * build-to-deploy paths. The real-gitleaks run is also a CI step (ci.yml secret-scan job), which
 * is where it always executes; here it runs only where a gitleaks binary is on PATH.
 */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildCaseTable, caseSecret } from '../ci/org-credential-case-table.mjs'
import { verifyReport } from '../ci/verify-gitleaks-fixtures.mjs'
import { parse as parseYaml } from 'yaml'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

/** The preview workflow's deploy step and the settings that decide how GitHub runs its `run`. */
function previewDeployStep(): {
  run: string
  workingDirectory: string | undefined
  stepEnvKeys: string[]
  config: Record<string, unknown>
} {
  type Step = Record<string, unknown> & { name?: string; run?: string; uses?: string }
  const wf = parseYaml(read('.github/workflows/website-preview-pr.yml')) as {
    defaults?: unknown
    env?: Record<string, unknown>
    jobs: Record<string, { defaults?: unknown; env?: Record<string, unknown>; steps: Step[] }>
  }
  const job = wf.jobs.preview
  const at = job.steps.findIndex((x) => x.name === 'Deploy preview (prebuilt)')
  if (at < 0) {
    throw new Error(
      "website-preview-pr.yml has no step named 'Deploy preview (prebuilt)'; " +
        'if it was renamed, update this test and re-check the deploy guarantee'
    )
  }
  const step = job.steps[at]
  const urlRef = `steps.${String(step.id)}.outputs.url`
  const keys = (e: unknown): string[] => Object.keys((e as Record<string, unknown>) ?? {}).sort()
  return {
    run: String(step.run),
    workingDirectory: step['working-directory'] as string | undefined,
    stepEnvKeys: keys(step.env),
    // Everything that could change the shell, its environment or its commands before the scan, skip
    // the step or swallow its failure. It is pinned exactly, so any change here fails and whoever
    // makes it re-checks that a failing scan still stops the deploy. Earlier steps are pinned too,
    // because they can write $GITHUB_ENV / $GITHUB_PATH (the lockfile helper legitimately appends
    // its shim dir to $GITHUB_PATH).
    config: {
      workflowDefaults: wf.defaults,
      jobDefaults: job.defaults,
      workflowEnvKeys: keys(wf.env),
      jobEnvKeys: keys(job.env),
      stepEnvKeys: keys(step.env),
      shell: step.shell,
      continueOnError: step['continue-on-error'],
      if: step.if,
      expressionInRun: String(step.run).includes('${{'),
      // The PR-comment step reads the preview URL through this step's id. Both ends of that link
      // are checked in the parsed job: this step's run writes `url=` to $GITHUB_OUTPUT, and a later
      // step in the same job (the `steps` context is job-scoped) reads it in its script.
      urlOutputProduced: /^\s*echo "url=\$URL" >> "\$GITHUB_OUTPUT"\s*$/m.test(String(step.run)),
      urlOutputConsumed: job.steps
        .slice(at + 1)
        .some((x) =>
          String((x.with as { script?: unknown } | undefined)?.script ?? '').includes(urlRef)
        ),
      earlierSteps: job.steps
        .slice(0, at)
        .map((x) =>
          x.uses ? `uses ${String(x.uses).split('@')[0]}` : `run ${String(x.run).trim()}`
        ),
    },
  }
}

/** GitHub's default variables for a pull_request job on a Linux runner (subset bash could read). */
const GITHUB_DEFAULT_ENV = {
  CI: 'true',
  GITHUB_ACTIONS: 'true',
  GITHUB_EVENT_NAME: 'pull_request',
  GITHUB_REF: 'refs/pull/1/merge',
  RUNNER_OS: 'Linux',
}

/**
 * Runs the deploy step's real `run` block the way GitHub runs a step with no `shell:` (`bash -e
 * {0}`), in a temp workspace where the Vercel CLI, the lockfile helper and the key-leak scan are
 * stubs. The scan stub exits `scanExit`. The `vercel` stub logs each call's first argument and
 * fails closed: any call whose first argument is not `pull` or `build` counts as a deploy. The
 * step's own env keys are set, plus GitHub's default variables when `githubEnv` is true. This
 * tests the property itself (a failing scan stops the deploy), so bash, not a text pattern, decides.
 */
function runPreviewDeployStep(
  scanExit: 0 | 1,
  githubEnv: boolean
): { status: number | null; deployed: boolean; calls: string[] } {
  const { run, workingDirectory, stepEnvKeys } = previewDeployStep()
  const tmp = mkdtempSync(join(tmpdir(), 'preview-deploy-step-'))
  try {
    const ws = join(tmp, 'ws')
    const runnerTemp = join(tmp, 'runner')
    const stub = (rel: string, body: string): void => {
      const p = join(ws, rel)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, body)
      chmodSync(p, 0o755)
    }
    mkdirSync(runnerTemp, { recursive: true })
    mkdirSync(join(ws, workingDirectory ?? '.'), { recursive: true })
    stub(
      'node_modules/.bin/vercel',
      [
        '#!/bin/sh',
        'printf "%s\\n" "${1:-}" >> "$RUNNER_TEMP/calls"',
        'case "${1:-}" in',
        '  pull|build) ;;',
        '  *) : > "$RUNNER_TEMP/deployed"; echo https://preview.invalid ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n')
    )
    stub('scripts/ci/use-lockfile-vercel.sh', 'exit 0\n')
    stub('scripts/check-website-ssr-key-leak.mjs', `process.exit(${scanExit})\n`)
    const script = join(tmp, 'step.sh')
    writeFileSync(script, run)
    const r = spawnSync('bash', ['-e', script], {
      cwd: join(ws, workingDirectory ?? '.'),
      encoding: 'utf8',
      env: {
        ...Object.fromEntries(stepEnvKeys.map((k) => [k, 'stub'])),
        ...(githubEnv ? GITHUB_DEFAULT_ENV : {}),
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: tmp,
        GITHUB_WORKSPACE: ws,
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: join(tmp, 'github-output'),
      },
    })
    const callsFile = join(runnerTemp, 'calls')
    const calls = existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n') : []
    return { status: r.status, deployed: existsSync(join(runnerTemp, 'deployed')), calls }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
const ORG = 'skillsmith-org-credential'

function goodReport(cases: ReturnType<typeof buildCaseTable>) {
  const hit = (rule: string, name: string) => ({
    RuleID: rule,
    File: `/tmp/glk-x/input/${name}.txt`,
    Secret: 'REDACTED',
    Match: 'REDACTED',
  })
  return cases.flatMap((c) => [
    ...(c.org ? [hit(ORG, c.name)] : []),
    ...(c.live ? [hit('skillsmith-api-key', c.name)] : []),
  ])
}

describe('verifyReport (the CI fixture verdict)', () => {
  const cases = buildCaseTable()
  const secrets = cases.filter((c) => c.org || c.live).map(caseSecret)
  it('passes the exact expected report (positive control)', () => {
    expect(verifyReport(goodReport(cases), cases, 'clean output', secrets)).toEqual([])
  })
  it('fails when an expected org case is not reported (rule deleted or floor raised)', () => {
    const report = goodReport(cases).filter((r) => !r.File.includes('issued-43'))
    expect(verifyReport(report, cases, '', secrets).join('\n')).toContain('issued-43: expected')
    expect(verifyReport([], cases, '', secrets).join('\n')).toContain('reported nothing')
  })
  it('fails when a negative case is reported under the org rule', () => {
    const extra = {
      RuleID: ORG,
      File: '/t/short-body-identifier.txt',
      Secret: 'REDACTED',
      Match: 'REDACTED',
    }
    expect(verifyReport([...goodReport(cases), extra], cases, '', secrets).join('\n')).toContain(
      'short-body-identifier: reported under'
    )
  })
  it('fails when the org rule reports a file outside the case table', () => {
    const stray = { RuleID: ORG, File: '/t/not-a-case.txt', Secret: 'REDACTED', Match: 'REDACTED' }
    expect(verifyReport([...goodReport(cases), stray], cases, '', secrets).join('\n')).toContain(
      'unexpected file'
    )
  })
  it('fails when the live-key control is missing (engine not running that rule)', () => {
    const report = goodReport(cases).filter((r) => r.RuleID !== 'skillsmith-api-key')
    expect(verifyReport(report, cases, '', secrets).join('\n')).toContain('live-key: expected')
  })
  it('fails when the report or the output carries a key (--redact dropped)', () => {
    const unredacted = goodReport(cases).map((r) => ({ ...r, Secret: secrets[0] }))
    expect(verifyReport(unredacted, cases, '', secrets).join('\n')).toContain('not redacted')
    expect(
      verifyReport(goodReport(cases), cases, `leak ${secrets[0]}`, secrets).join('\n')
    ).toContain('--redact')
  })
  it('caseSecret is exactly the key: KEY= stripped, and the glued letter too (hand-built)', () => {
    for (const c of cases.filter((x) => x.org || x.live)) {
      const key = c.text.slice(c.glued ? 'KEY=x'.length : 'KEY='.length)
      expect({ name: c.name, secret: caseSecret(c) }).toEqual({ name: c.name, secret: key })
    }
  })
  it('catches a leak of a glued key in the form gitleaks captures (without the leading letter)', () => {
    const glued = cases.find((c) => c.name === 'letter-glued-key')!
    const bare = glued.text.slice('KEY=x'.length)
    expect(bare.startsWith('sk_org_')).toBe(true)
    // Positive control: a clean run reports nothing for the same inputs.
    expect(verifyReport(goodReport(cases), cases, 'clean output', secrets)).toEqual([])
    expect(verifyReport(goodReport(cases), cases, `leak ${bare}`, secrets).join('\n')).toContain(
      '--redact'
    )
  })
})

const hasGitleaks = spawnSync('gitleaks', ['version']).status === 0
describe('real gitleaks over the case table', () => {
  it.skipIf(!hasGitleaks)('the CI fixture script passes against the repo config', () => {
    const r = spawnSync('node', [join(ROOT, 'scripts/ci/verify-gitleaks-fixtures.mjs')], {
      encoding: 'utf8',
    })
    expect({ status: r.status, out: r.stdout + r.stderr }).toEqual({
      status: 0,
      out: expect.stringContaining(`OK: ${buildCaseTable().length} cases`),
    })
  })
})

describe('D8: --redact on every gitleaks invocation', () => {
  const files = [
    '.husky/pre-commit',
    '.github/workflows/ci.yml',
    '.github/workflows/docs-only.yml',
    'scripts/lib/mirror-mcp-server-gates.sh',
  ]
  it('finds the invocations (positive) and each carries --redact', () => {
    let total = 0
    for (const f of files) {
      const lines = read(f)
        .split('\n')
        .filter(
          (l) =>
            /^\s*(if (! )?)?gitleaks (detect|protect)\b/.test(l) ||
            /^\s*gitleaks (detect|protect)/.test(l)
        )
      total += lines.length
      expect(lines.length, f).toBeGreaterThan(0)
      for (const l of lines)
        expect({
          f,
          redact:
            /--redact\b/.test(stripComment(l)) || /--redact\b/.test(stripComment(joined(f, l))),
        }).toEqual({
          f,
          redact: true,
        })
    }
    expect(total).toBe(7)
  })
  // A trailing shell or YAML comment can't carry the flag: `--verbose # --redact` passes it 0 times.
  const stripComment = (l: string): string => l.replace(/\s#.*$/, '')
  function joined(f: string, line: string): string {
    // The mirror gate continues the command on the next line with a trailing backslash.
    const all = read(f).split('\n')
    const i = all.indexOf(line)
    return line.trimEnd().endsWith('\\') ? `${line} ${all[i + 1]}` : line
  }
})

describe('D3: canary wiring between vercel build and vercel deploy', () => {
  const CANARY = 'check-website-ssr-key-leak.mjs'
  const STATIC = 'packages/website/.vercel/output/static'
  const isScan = (l: string): boolean =>
    /\bnode\b.*check-website-ssr-key-leak\.mjs/.test(l) && l.includes(STATIC)
  it('staging workflow: both jobs scan the static output after build and before deploy', () => {
    const lines = read('.github/workflows/website-deploy-staging.yml').split('\n')
    const builds = lines.flatMap((l, i) => (/vercel" build\b/.test(l) ? [i] : []))
    const deploys = lines.flatMap((l, i) => (/vercel" deploy\b/.test(l) ? [i] : []))
    const scans = lines.flatMap((l, i) => (isScan(l) ? [i] : []))
    expect([builds.length, deploys.length, scans.length]).toEqual([2, 2, 2])
    for (let k = 0; k < 2; k += 1) {
      expect(builds[k]).toBeLessThan(scans[k])
      expect(scans[k]).toBeLessThan(deploys[k])
      // The step must be able to fail the job: no continue-on-error, no if:, no swallowed status.
      let start = scans[k]
      while (start > 0 && !/^\s*- name:/.test(lines[start])) start -= 1
      let end = scans[k] + 1
      while (end < lines.length && !/^\s*- name:/.test(lines[end])) end += 1
      const step = lines.slice(start, end).join('\n')
      expect(step).toContain('Scan static output')
      expect(step).not.toMatch(/continue-on-error|^\s*if:/m)
      expect(lines[scans[k]]).not.toMatch(/\|\||&&|;/)
    }
  })
  it('preview workflow: scan sits inside the run block between build and deploy; paths filter updated', () => {
    const text = read('.github/workflows/website-preview-pr.yml')
    const lines = text.split('\n')
    const b = lines.findIndex((l) => /vercel" build\b/.test(l))
    const s = lines.findIndex((l) => isScan(l))
    const d = lines.findIndex((l) => /vercel" deploy\b/.test(l))
    expect(b).toBeGreaterThan(-1)
    expect(b).toBeLessThan(s)
    expect(s).toBeLessThan(d)
    // The property itself, replayed in real bash: a passing scan reaches the deploy (positive
    // control) and a failing scan stops before it.
    expect(previewDeployStep().config).toEqual({
      workflowDefaults: undefined,
      jobDefaults: undefined,
      workflowEnvKeys: ['NODE_VERSION'],
      jobEnvKeys: [],
      stepEnvKeys: ['VERCEL_CLI_DIGEST', 'VERCEL_ORG_ID', 'VERCEL_PROJECT_ID', 'VERCEL_TOKEN'],
      shell: undefined,
      continueOnError: undefined,
      if: undefined,
      expressionInRun: false,
      urlOutputProduced: true,
      urlOutputConsumed: true,
      earlierSteps: [
        'uses actions/checkout',
        'uses actions/setup-node',
        'uses actions/cache',
        'uses actions/cache',
        'run npm ci --ignore-scripts',
        'run bash scripts/ci/use-lockfile-vercel.sh',
      ],
    })
    expect(runPreviewDeployStep(0, true)).toEqual({
      status: 0,
      deployed: true,
      calls: ['pull', 'build', 'deploy'],
    })
    for (const githubEnv of [true, false]) {
      const failed = runPreviewDeployStep(1, githubEnv)
      expect({ githubEnv, deployed: failed.deployed, calls: failed.calls }).toEqual({
        githubEnv,
        deployed: false,
        calls: ['pull', 'build'],
      })
      expect(failed.status).not.toBe(0)
    }
    expect(lines[s]).not.toMatch(/\|\||&&|;/)
    expect(text).toContain("- 'scripts/check-website-ssr-key-leak.mjs'")
    expect(text).toContain("- '.github/workflows/website-preview-pr.yml'")
    // The staging push filter is left alone (a canary-only change must not deploy staging).
    // Positive control: the same slice really is the paths filter.
    const head = read('.github/workflows/website-deploy-staging.yml')
      .split('\n')
      .slice(0, 30)
      .join('\n')
    expect(head).toContain("- 'packages/website/**'")
    expect(head).not.toContain(CANARY)
  })
})
