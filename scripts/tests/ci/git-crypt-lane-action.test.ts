/**
 * SMI-7298: the composite action's own contract, its position in each job, and
 * the one required check that fails when detect-changes does not succeed.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { describe, expect, it } from 'vitest'
import { REPO_ROOT } from './git-crypt-lane.helpers'

type Step = {
  id?: string
  name?: string
  uses?: string
  run?: string
  with?: Record<string, string>
}
type Job = { name?: string; if?: string; needs?: string | string[]; steps: Step[] }
const read = (p: string) => readFileSync(join(REPO_ROOT, p), 'utf8')
const ci = parseYaml(read('.github/workflows/ci.yml')) as {
  defaults?: unknown
  jobs: Record<string, Job & { defaults?: unknown }>
}
const action = parseYaml(read('.github/actions/declare-git-crypt-lane/action.yml')) as {
  inputs: Record<string, unknown>
  runs: unknown
}
const USES = './.github/actions/declare-git-crypt-lane'
const jobs = Object.entries(ci.jobs).filter(([, j]) => j.steps.some((s) => s.uses === USES))

describe('declare-git-crypt-lane action.yml', () => {
  it('runs exactly decide, unlock-on-run, verify, with no other keys', () => {
    expect(action.runs).toEqual({
      using: 'composite',
      steps: [
        {
          name: 'Decide git-crypt lane',
          id: 'decide',
          shell: 'bash',
          env: {
            LANE_CLASS: '${{ inputs.lane-class }}',
            ENCRYPTED_TOUCHED: '${{ inputs.encrypted-touched }}',
            GIT_CRYPT_KEY: '${{ inputs.git-crypt-key }}',
          },
          run: 'bash scripts/ci/declare-git-crypt-lane.sh decide',
        },
        {
          name: 'Unlock git-crypt',
          if: "${{ steps.decide.outputs.decision == 'run' }}",
          uses: './.github/actions/unlock-git-crypt',
          with: { 'git-crypt-key': '${{ inputs.git-crypt-key }}' },
        },
        {
          name: 'Verify git-crypt lane against the tree',
          shell: 'bash',
          env: { DECISION: '${{ steps.decide.outputs.decision }}' },
          run: 'bash scripts/ci/declare-git-crypt-lane.sh verify',
        },
      ],
    })
  })

  it('every caller passes exactly the declared inputs', () => {
    expect(jobs).toHaveLength(10)
    const declared = Object.keys(action.inputs).sort()
    for (const [, j] of jobs) {
      const step = j.steps.find((s) => s.uses === USES)
      expect(Object.keys(step?.with ?? {}).sort()).toEqual(declared)
    }
  })
})

describe('position in each job', () => {
  it.each(jobs.map(([name]) => name))('%s: nothing but setup precedes the declaration', (name) => {
    const { steps } = ci.jobs[name]
    const before = steps.slice(
      0,
      steps.findIndex((s) => s.uses === USES)
    )
    const allowed = /^(actions\/checkout|actions\/setup-node|dorny\/paths-filter)@/
    expect(before.some((s) => s.uses?.startsWith('actions/checkout@'))).toBe(true)
    expect(before.filter((s) => s.run !== undefined || !allowed.test(s.uses ?? ''))).toEqual([])
    expect(ci.jobs[name].defaults).toBeUndefined()
  })
  it('no workflow-level default moves the relative script paths', () => {
    expect(ci.defaults).toBeUndefined()
  })
})

describe('detect-changes failure is caught by a required check', () => {
  const job = ci.jobs['edge-functions-check']
  it('the edge job runs on an upstream failure and is a declared required context', () => {
    expect(job.if).toBe('${{ !cancelled() }}')
    expect(job.needs).toEqual(['detect-changes'])
    const required = JSON.parse(read('.github/branch-protection.json')) as {
      required_status_checks: { contexts: string[] }
    }
    expect(required.required_status_checks.contexts).toContain(job.name)
  })
})
