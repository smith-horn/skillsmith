/**
 * SMI-7345: structural contract for the five private-submodule fetch sites and
 * the action behind them. Each assertion that something is ABSENT is paired with
 * a presence assertion from the same run, and each matcher is run against a
 * known-positive fixture so it cannot pass by matching nothing.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { describe, expect, it } from 'vitest'
import { makeFixtureEnv, makeFixtureTempDir } from '../_lib/git-fixture-env.js'
import { REPO_ROOT } from './fetch-private-submodules.helpers'

interface Step {
  id?: string
  name?: string
  if?: string
  uses?: string
  run?: string
  env?: Record<string, string>
  with?: Record<string, string>
  'continue-on-error'?: boolean
}
interface Job {
  steps: Step[]
}
const read = (p: string) => readFileSync(join(REPO_ROOT, p), 'utf8')
const loadJobs = (file: string) =>
  (parseYaml(read(`.github/workflows/${file}`)) as { jobs: Record<string, Job> }).jobs
const codeLines = (text: string) => text.split('\n').filter((l) => !l.trimStart().startsWith('#'))

const ACTION = './.github/actions/fetch-private-submodules'
const CLEANUP = './.github/actions/fetch-private-submodules-cleanup'
const PAT = '${{ secrets.STRATEGY_SUBMODULE_PAT }}'

interface Consumer {
  file: string
  job: string
  persist: boolean
  verify: string
  touchedMode: string
  paths: string
  /** Steps that must consume the action's decision, by name. */
  gated: string[]
}
const CONSUMERS: Consumer[] = [
  {
    file: 'docs-folder-index.yml',
    job: 'check',
    persist: false,
    verify: 'checkout',
    touchedMode: 'always',
    paths: 'docs/internal',
    gated: ['Report skipped folder-index check', 'Check Folder Reference table'],
  },
  {
    file: 'openapi-spec-sync.yml',
    job: 'check',
    persist: false,
    verify: 'checkout',
    touchedMode: 'always',
    paths: 'docs/internal',
    gated: ['Report skipped spec-sync check', 'Check committed spec matches source'],
  },
  {
    file: 'concurrency-audit-pr.yml',
    job: 'audit',
    persist: false,
    verify: 'checkout',
    touchedMode: 'always',
    paths: '.claude/skills docs/internal',
    gated: ['Verify scanner scripts present'],
  },
  {
    file: 'submodule-pointer-check.yml',
    job: 'pointer-check',
    persist: true,
    verify: 'remote',
    touchedMode: 'diff',
    paths: 'docs/internal .claude/skills .claude/plans .claude/hive-mind',
    gated: ['Run ancestry check'],
  },
  {
    file: 'submodule-pointer-check.yml',
    job: 'pointer-autorepair',
    persist: true,
    verify: 'remote',
    touchedMode: 'always',
    paths: 'docs/internal',
    gated: ['Evaluate and act'],
  },
]

/** Matches the action step's own decision output, for a given step id. */
const refsDecision = (s: Step, id: string) =>
  JSON.stringify([s.if, s.env, s.run, s.with]).includes(`steps.${id}.outputs.decision`)

const fetchStepOf = (c: Consumer) => {
  const steps = loadJobs(c.file)[c.job].steps
  const index = steps.findIndex((s) => s.uses === ACTION)
  return { steps, index, step: steps[index] }
}

describe('the five consumers use the action', () => {
  it.each(CONSUMERS)('$file / $job: exactly one action step, with the planned inputs', (c) => {
    const { steps, step } = fetchStepOf(c)
    expect(steps.filter((s) => s.uses === ACTION)).toHaveLength(1)
    expect(step.id).toBeTruthy()
    expect(step.with?.paths).toBe(c.paths)
    expect(step.with?.token).toBe(PAT)
    expect(step.with?.verify).toBe(c.verify)
    expect(step.with?.['touched-mode']).toBe(c.touchedMode)
  })

  it('CONTROL: the no-raw-submodule-update matcher finds a known positive', () => {
    const matcher = /git\s+submodule\s+update\s+--init/
    expect(matcher.test('run: git submodule update --init docs/internal || true')).toBe(true)
    expect(matcher.test('run: git   submodule update   --init')).toBe(true)
    expect(matcher.test('run: echo submodule')).toBe(false)
  })

  it('no workflow runs `git submodule update --init` itself; the script is the one place', () => {
    const matcher = /git\s+submodule\s+update\s+--init/
    for (const file of new Set(CONSUMERS.map((c) => c.file))) {
      expect(
        codeLines(read(`.github/workflows/${file}`)).filter((l) => matcher.test(l)),
        file
      ).toEqual([])
    }
    // Presence half: the call exists, once, in the script behind the action.
    const script = codeLines(read('scripts/ci/fetch-private-submodules.sh')).join('\n')
    expect(script).toMatch(/submodule update --init/)
  })

  it.each(CONSUMERS)('$file / $job: no continue-on-error on the action step', (c) => {
    const { step } = fetchStepOf(c)
    expect(step.uses).toBe(ACTION) // presence: we are looking at the real step
    expect('continue-on-error' in step).toBe(false)
  })

  it('the replaced steps took their continue-on-error markers with them', () => {
    for (const file of [
      'docs-folder-index.yml',
      'openapi-spec-sync.yml',
      'submodule-pointer-check.yml',
    ]) {
      const text = read(`.github/workflows/${file}`)
      expect(text, file).not.toMatch(/continue-on-error/)
      expect(text, file).toContain(ACTION) // presence: the file is the migrated one
    }
    // concurrency-audit keeps one unrelated, still-marked use; it is not the fetch step.
    // (Its continue-on-error git-crypt unlock was removed in SMI-7346.)
    const text = read('.github/workflows/concurrency-audit-pr.yml')
    const jobSteps = loadJobs('concurrency-audit-pr.yml').audit.steps
    const withCoe = jobSteps.filter((s) => s['continue-on-error'])
    expect(withCoe.map((s) => s.name)).toEqual(['Final status'])
    expect(text.match(/audit:allow-continue-on-error/g)?.length).toBe(withCoe.length)
  })
})

describe("every consumer gates on the action step's own decision output", () => {
  it('CONTROL: the matcher accepts the decision output and rejects the old signals', () => {
    expect(refsDecision({ if: "steps.fetch.outputs.decision == 'run'" }, 'fetch')).toBe(true)
    expect(refsDecision({ env: { X: '${{ steps.fetch.outputs.decision }}' } }, 'fetch')).toBe(true)
    expect(refsDecision({ if: "steps.fetch.outcome == 'success'" }, 'fetch')).toBe(false)
    expect(refsDecision({ if: "steps.verify.outputs.present == 'true'" }, 'fetch')).toBe(false)
    expect(refsDecision({ if: "steps.other.outputs.decision == 'run'" }, 'fetch')).toBe(false)
  })

  it.each(CONSUMERS)('$file / $job: each gated step references the decision', (c) => {
    const { steps, index, step } = fetchStepOf(c)
    const id = step.id as string
    for (const name of c.gated) {
      const s = steps.find((x) => x.name === name)
      expect(s, name).toBeDefined()
      expect(steps.indexOf(s as Step), name).toBeGreaterThan(index)
      expect(refsDecision(s as Step, id), name).toBe(true)
    }
  })

  it.each(CONSUMERS)('$file / $job: no step reads a signal the old fetch steps produced', (c) => {
    const { steps, step } = fetchStepOf(c)
    const blob = JSON.stringify(steps)
    expect(step.id).toBeTruthy() // presence: the blob does include the new wiring
    expect(blob).toContain('outputs.decision')
    expect(blob).not.toMatch(/steps\.verify\.|pat_available|steps\.fetch\.outcome/)
  })

  it('concurrency-audit: absent scanner scripts FAIL when the decision is run, and only skip otherwise', () => {
    const step = loadJobs('concurrency-audit-pr.yml').audit.steps.find(
      (s) => s.name === 'Verify scanner scripts present'
    ) as Step
    const root = makeFixtureTempDir('fps-wiring')
    const run = (decision: string, withScripts: boolean) => {
      const dir = join(root, `${decision}-${withScripts}`)
      mkdirSync(join(dir, '.claude/skills/concurrency-auditor/scripts'), { recursive: true })
      if (withScripts) {
        for (const f of ['scan-diff.sh', 'scan-plan.sh']) {
          writeFileSync(join(dir, '.claude/skills/concurrency-auditor/scripts', f), '#!/bin/sh\n')
        }
      }
      const out = join(dir, 'out')
      writeFileSync(out, '')
      const r = spawnSync('bash', ['-c', step.run as string], {
        cwd: dir,
        encoding: 'utf8',
        env: makeFixtureEnv({ FETCH_DECISION: decision, GITHUB_OUTPUT: out }),
      })
      return { status: r.status, out: readFileSync(out, 'utf8'), text: r.stdout + r.stderr }
    }
    const missingRun = run('run', false)
    expect(missingRun.status).toBe(1)
    expect(missingRun.out).not.toContain('present=false')
    expect(missingRun.text).toContain(
      'missing although the private submodules were fetched and verified'
    )
    const missingAck = run('ack', false)
    expect(missingAck.status).toBe(0)
    expect(missingAck.out).toBe('present=false\n')
    // Presence: with the scripts there, run proceeds.
    const there = run('run', true)
    expect(there.status).toBe(0)
    expect(there.out).toBe('present=true\n')
  })
})

describe('the action', () => {
  const action = parseYaml(read('.github/actions/fetch-private-submodules/action.yml')) as {
    outputs: Record<string, { value: string }>
    runs: { steps: Step[] }
  }
  const byId = (id: string) => action.runs.steps.find((s) => s.id === id) as Step

  it('classifies with exactly the five event expressions, never github.actor', () => {
    const classify = byId('classify')
    expect(classify.env).toEqual({
      EVENT_NAME: '${{ github.event_name }}',
      REF: '${{ github.ref }}',
      HEAD_REPO: '${{ github.event.pull_request.head.repo.full_name }}',
      THIS_REPO: '${{ github.repository }}',
      PR_AUTHOR: '${{ github.event.pull_request.user.login }}',
    })
    expect(classify.run).toBe('bash scripts/ci/declare-git-crypt-lane.sh classify')
    // The steps themselves (the description prose may name the rule).
    expect(JSON.stringify(action.runs)).not.toContain('github.actor')
    // CONTROL: the same check fires on a fixture that does use it.
    expect(JSON.stringify({ env: { A: '${{ github.actor }}' } })).toContain('github.actor')
  })

  it('resolves touched first; classify, decide and fetch run only once something is touched', () => {
    expect(action.runs.steps.map((s) => s.id ?? s.name)).toEqual([
      'resolve',
      'classify',
      'decide',
      'Fetch and verify private submodules',
    ])
    expect(byId('classify').if).toBe("${{ steps.resolve.outputs.touched != '' }}")
    expect(byId('decide').if).toBe("${{ steps.resolve.outputs.touched != '' }}")
    expect(action.runs.steps[3].if).toBe("${{ steps.decide.outputs.decision == 'run' }}")
  })

  it('exposes decision (from decide, else resolve) and touched', () => {
    expect(action.outputs.decision.value).toBe(
      '${{ steps.decide.outputs.decision || steps.resolve.outputs.decision }}'
    )
    expect(action.outputs.touched.value).toBe('${{ steps.resolve.outputs.touched }}')
  })

  it('the token reaches only the decide and fetch steps, never resolve or classify', () => {
    expect(byId('decide').env?.TOKEN).toBe('${{ inputs.token }}')
    expect(action.runs.steps[3].env?.TOKEN).toBe('${{ inputs.token }}')
    expect(JSON.stringify(byId('resolve').env)).not.toContain('token')
    expect(JSON.stringify(byId('classify').env)).not.toContain('token')
  })
})

describe('credential persistence', () => {
  it.each(CONSUMERS)('$file / $job: persists only where a later step needs git auth', (c) => {
    const { steps, step } = fetchStepOf(c)
    const cleanup = steps.filter((s) => s.uses === CLEANUP)
    if (c.persist) {
      expect(step.with?.['persist-credential']).toBe('true')
      expect(cleanup).toHaveLength(1)
      expect(cleanup[0].if).toBe('always()')
      expect(cleanup[0].with?.token).toBe(PAT)
      expect(steps[steps.length - 1]).toBe(cleanup[0]) // runs last
    } else {
      expect([undefined, 'false']).toContain(step.with?.['persist-credential'])
      expect(cleanup).toHaveLength(0)
      expect(step.uses).toBe(ACTION) // presence: we examined the real step
    }
  })

  it('the cleanup action runs the cleanup subcommand', () => {
    const cleanup = parseYaml(
      read('.github/actions/fetch-private-submodules-cleanup/action.yml')
    ) as {
      runs: { steps: Step[] }
    }
    expect(cleanup.runs.steps.map((s) => s.run)).toEqual([
      'bash scripts/ci/fetch-private-submodules.sh cleanup',
    ])
  })
})

describe('pointer-check passes the decision to the script', () => {
  const check = loadJobs('submodule-pointer-check.yml')['pointer-check'].steps.find(
    (s) => s.name === 'Run ancestry check'
  ) as Step

  it('--pat-available is false only for ack; --require-initialized only for run', () => {
    expect(check.env?.PAT_AVAILABLE).toBe(
      "${{ steps.fetch.outputs.decision == 'ack' && 'false' || 'true' }}"
    )
    expect(check.env?.REQUIRE_INITIALIZED).toBe(
      "${{ steps.fetch.outputs.decision == 'run' && '--require-initialized' || '' }}"
    )
    expect(check.run).toContain('--pat-available="$PAT_AVAILABLE"')
    expect(check.run).toContain('$REQUIRE_INITIALIZED')
  })

  it('the base for diff mode is the PR base sha', () => {
    const fetch = loadJobs('submodule-pointer-check.yml')['pointer-check'].steps.find(
      (s) => s.uses === ACTION
    ) as Step
    expect(fetch.with?.['base-sha']).toBe('${{ github.event.pull_request.base.sha }}')
  })
})

describe('token canary workflow (Wave 2)', () => {
  const steps = loadJobs('private-submodule-token-canary.yml').canary.steps

  it('only the canary step receives the private token', () => {
    // The secrets expression, not the name: the alert text names the secret
    // for the reader without receiving it.
    const holders = steps.filter((s) =>
      JSON.stringify(s).includes('secrets.STRATEGY_SUBMODULE_PAT')
    )
    // Presence: exactly one step holds it, and it is the canary step.
    expect(holders.map((s) => s.id)).toEqual(['canary'])
    expect(holders[0].env?.TOKEN).toBe(PAT)
    expect(holders[0].run).toBe('bash scripts/ci/fetch-private-submodules.sh canary')
  })

  it('issues are opened or closed only on schedule and dispatch, never on a PR run', () => {
    const issueSteps = steps.filter((s) => (s.run ?? '').includes('gh issue'))
    expect(issueSteps.length).toBe(2) // presence: the open and close steps exist
    for (const s of issueSteps) expect(s.if).toContain("github.event_name != 'pull_request'")
  })
})

describe('every workflow that reads STRATEGY_SUBMODULE_PAT is accounted for', () => {
  it('the secret appears only in the five fetch sites and the canary', () => {
    const dir = join(REPO_ROOT, '.github', 'workflows')
    const ls = spawnSync('ls', [dir], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean)
    const readers = ls
      .filter((f) => /\.ya?ml$/.test(f))
      .filter((f) => codeLines(read(`.github/workflows/${f}`)).some((l) => l.includes(PAT)))
      .sort()
    // A new reader must go through the action (or be the canary) and be added here.
    expect(readers).toEqual([
      'concurrency-audit-pr.yml',
      'docs-folder-index.yml',
      'openapi-spec-sync.yml',
      'private-submodule-token-canary.yml',
      'submodule-pointer-check.yml',
    ])
  })
})

describe('persisted credential cleanup is the last step (gate round 1 ordering)', () => {
  it.each([['pointer-check'], ['pointer-autorepair']])(
    '%s: the always() cleanup step runs after every step that uses the credential',
    (job) => {
      const steps = loadJobs('submodule-pointer-check.yml')[job].steps
      const last = steps[steps.length - 1]
      expect(last.uses).toBe(CLEANUP)
      expect(last.if).toBe('always()')
      // Presence: the credential-using fetch step exists and comes earlier.
      const fetchIdx = steps.findIndex((s) => s.uses === ACTION)
      expect(fetchIdx).toBeGreaterThanOrEqual(0)
      expect(fetchIdx).toBeLessThan(steps.length - 1)
    }
  )
})
