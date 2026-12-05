/**
 * Static-assertion tests for the native-module rebuild step in
 * .github/workflows/post-merge-verify.yml (SMI-5547).
 *
 * Background: post-merge-verify.yml runs `npm ci --ignore-scripts` (repo
 * .npmrc sets ignore-scripts=true, SMI-4672/4673), which does NOT build
 * native bindings such as better-sqlite3. The workflow's root vitest step
 * (vitest.config.root-tests.ts) exercises code paths that call
 * new Database() / createTestDatabase(), so without a dedicated rebuild step
 * the job was chronically red on a host runner lacking a built
 * better-sqlite3 binding.
 *
 * This test guards against silent removal or reordering of that rebuild
 * step (the SMI-4673-W3b class of regression), and against the stale
 * SMI-4239 comment claim (that `npm ci` alone provides native bindings)
 * creeping back in.
 *
 * Mirrors the structural-assertion convention from
 * scripts/tests/docker-entrypoint-native-rebuild.test.ts: read the target
 * file once, assert string/order properties on its contents rather than
 * executing it.
 */
import { readFileSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'
import { describe, expect, it, beforeAll } from 'vitest'
import { parse } from 'yaml'

// ---------------------------------------------------------------------------
// File resolution — locate from the test file's directory, then walk up to
// the repo root (same pattern as docker-entrypoint-native-rebuild.test.ts).
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

// Repo root is two levels up from scripts/tests/
const REPO_ROOT = resolve(__dirname, '..', '..')

const WORKFLOW_PATH = resolve(REPO_ROOT, '.github', 'workflows', 'post-merge-verify.yml')

// ---------------------------------------------------------------------------
// Load file once
// ---------------------------------------------------------------------------

let workflowSrc: string

beforeAll(() => {
  workflowSrc = readFileSync(WORKFLOW_PATH, 'utf8')
})

// ---------------------------------------------------------------------------
// 1. The rebuild command is present
// ---------------------------------------------------------------------------

describe('native module rebuild step', () => {
  it('contains the better-sqlite3 rebuild command with --ignore-scripts=false', () => {
    expect(workflowSrc).toContain('npm rebuild better-sqlite3 --ignore-scripts=false')
  })

  // -------------------------------------------------------------------------
  // 2. A probe that actually loads and opens better-sqlite3
  // -------------------------------------------------------------------------

  it('contains a probe that requires better-sqlite3', () => {
    expect(workflowSrc).toMatch(/require\(['"]better-sqlite3['"]\)/)
  })

  it('contains a probe that opens an in-memory database', () => {
    expect(workflowSrc).toMatch(/new\s+\w+\(['"]:memory:['"]\)/)
  })

  // -------------------------------------------------------------------------
  // 3. Order: the rebuild must occur BEFORE the root vitest runner
  // -------------------------------------------------------------------------

  it('the rebuild step occurs before the root vitest config step', () => {
    // Anchor on the step `name:` headers, not a bare path mention: the comment
    // block references vitest.config.root-tests.ts, so indexOf on the path
    // would match the comment (which precedes the rebuild step) rather than the
    // actual runner step, giving a false failure (SMI-5547 guard robustness).
    const rebuildStepIdx = workflowSrc.indexOf('name: Rebuild native modules')
    const vitestStepIdx = workflowSrc.indexOf('name: Root vitest config')

    expect(rebuildStepIdx, 'Rebuild native modules step not found').toBeGreaterThan(-1)
    expect(vitestStepIdx, 'Root vitest config step not found').toBeGreaterThan(-1)
    expect(
      rebuildStepIdx,
      'rebuild step must run before the root vitest step (a rebuild after the runner is useless)'
    ).toBeLessThan(vitestStepIdx)
  })

  // -------------------------------------------------------------------------
  // 4. Comment/code coherence
  // -------------------------------------------------------------------------

  it('still uses npm ci --ignore-scripts for the install step', () => {
    expect(workflowSrc).toContain('npm ci --ignore-scripts')
  })

  it('does not contain the stale SMI-4239 claim that npm ci alone provides native bindings', () => {
    expect(workflowSrc).not.toMatch(/npm ci runs install lifecycle scripts/)
  })
})

// ---------------------------------------------------------------------------
// 5. SMI-7298: a manual run can never write to issues
//
// workflow_dispatch runs the chosen ref's copy of the workflow and its code,
// so the dispatchable workflow must hold no issue permission and contain no
// issue writes at all. Reporting lives in post-merge-verify-report.yml, a
// workflow_run workflow that GitHub always runs from the default branch.
// ---------------------------------------------------------------------------

type WfStep = { name?: string; uses?: string; run?: string; with?: Record<string, unknown> }
type WfJob = {
  if?: string
  uses?: string
  permissions?: Record<string, string> | string
  steps?: WfStep[]
}
type Wf = {
  name?: string
  on: Record<string, unknown>
  permissions?: Record<string, string> | string
  jobs: Record<string, WfJob>
}

const REPORT_PATH = resolve(REPO_ROOT, '.github', 'workflows', 'post-merge-verify-report.yml')

// Defence in depth only: the permission assertions are the guarantee.
const ISSUE_WRITE =
  /\bgh\s+(issue|label)\s+\w+|\bgh\s+api\b|\bcurl\b[^\n]*api\.github\.com|\bgraphql\b/

const grantsIssueWrite = (p: WfJob['permissions'] | Wf['permissions']): boolean =>
  p === 'write-all' || (typeof p === 'object' && p !== null && p.issues === 'write')

describe('dispatchable workflow holds no issue write (SMI-7298)', () => {
  let wf: Wf
  beforeAll(() => {
    wf = parse(workflowSrc) as Wf
  })

  it('can be dispatched manually', () => {
    expect(Object.keys(wf.on)).toContain('workflow_dispatch')
  })

  it('grants issues: write nowhere, at workflow or job level', () => {
    expect(grantsIssueWrite(wf.permissions), 'workflow-level permissions').toBe(false)
    for (const [name, job] of Object.entries(wf.jobs)) {
      expect(grantsIssueWrite(job.permissions), `job ${name}`).toBe(false)
    }
  })

  it('calls no reusable workflow and no action outside checkout and setup-node', () => {
    for (const [name, job] of Object.entries(wf.jobs)) {
      expect(job.uses, `job ${name} calls a reusable workflow`).toBeUndefined()
      for (const step of job.steps ?? []) {
        if (step.uses === undefined) continue
        expect(step.uses, `job ${name}, step "${step.name}"`).toMatch(
          /^actions\/(checkout|setup-node)@[0-9a-f]{40}$/
        )
      }
    }
  })

  it('contains no issue, label or GitHub API writes', () => {
    for (const [name, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps ?? []) {
        expect(step.run ?? '', `job ${name}, step "${step.name}"`).not.toMatch(ISSUE_WRITE)
      }
    }
  })

  it('references no secrets, so no credential can reach branch code', () => {
    expect(workflowSrc).not.toMatch(/\$\{\{\s*secrets\./)
  })

  it('checks out without persisting credentials', () => {
    const checkout = Object.values(wf.jobs)
      .flatMap((j) => j.steps ?? [])
      .filter((s) => s.uses?.startsWith('actions/checkout@'))
    expect(checkout).toHaveLength(1)
    expect(checkout[0].with?.['persist-credentials']).toBe(false)
  })
})

describe('post-merge-verify-report.yml reports only failed pushes to main (SMI-7298)', () => {
  let report: Wf
  let verifyName: string | undefined
  beforeAll(() => {
    report = parse(readFileSync(REPORT_PATH, 'utf8')) as Wf
    verifyName = (parse(workflowSrc) as Wf).name
  })

  it('is triggered only by a completed Post-Merge Verify run on main', () => {
    expect(Object.keys(report.on)).toEqual(['workflow_run'])
    const trigger = report.on.workflow_run as {
      workflows?: string[]
      types?: string[]
      branches?: string[]
    }
    expect(verifyName, 'Post-Merge Verify has a name').toBeTruthy()
    expect(trigger.workflows).toEqual([verifyName])
    expect(trigger.types).toEqual(['completed'])
    expect(trigger.branches).toEqual(['main'])
  })

  it('has one job, conditioned on a failed push to main from this repository', () => {
    expect(Object.keys(report.jobs)).toEqual(['report'])
    const cond = report.jobs.report.if ?? ''
    expect(cond, 'an OR could bypass the guard').not.toContain('||')
    const clauses = cond.split('&&').map((c) => c.trim())
    // Exact set: an extra conjunct (say, run_attempt == 1) would silently
    // drop reports, so nothing beyond these four is allowed.
    expect([...clauses].sort()).toEqual(
      [
        `contains(fromJSON('["failure","timed_out"]'), github.event.workflow_run.conclusion)`,
        "github.event.workflow_run.event == 'push'",
        "github.event.workflow_run.head_branch == 'main'",
        'github.event.workflow_run.head_repository.full_name == github.repository',
      ].sort()
    )
  })

  it('checks out nothing and runs no repository code', () => {
    const steps = report.jobs.report.steps ?? []
    expect(steps.length).toBeGreaterThan(0)
    for (const step of steps) {
      expect(step.uses, `step "${step.name}" uses an action`).toBeUndefined()
      expect(step.run ?? '', `step "${step.name}" runs repository code`).not.toMatch(
        /\b(npm|npx|node|bash|sh)\b|scripts\//
      )
    }
  })

  it('never interpolates event data into a script', () => {
    for (const step of report.jobs.report.steps ?? []) {
      expect(step.run ?? '', `step "${step.name}"`).not.toMatch(/\$\{\{\s*github\.event/)
    }
  })

  it('can write issues, and every gh step gets the token and the repository', () => {
    expect(grantsIssueWrite(report.permissions), 'workflow-level issues: write').toBe(true)
    const ghSteps = (report.jobs.report.steps ?? []).filter((s) => /\bgh\s/.test(s.run ?? ''))
    expect(ghSteps.length).toBeGreaterThan(0)
    for (const step of ghSteps) {
      const env = (step as WfStep & { env?: Record<string, string> }).env ?? {}
      expect(env.GH_TOKEN, `step "${step.name}" GH_TOKEN`).toBe('${{ secrets.GITHUB_TOKEN }}')
      expect(env.GH_REPO, `step "${step.name}" GH_REPO`).toBe('${{ github.repository }}')
    }
  })

  it('env values come only from an allowlist of expressions', () => {
    const allowed = new Set([
      '${{ secrets.GITHUB_TOKEN }}',
      '${{ github.repository }}',
      '${{ github.event.workflow_run.html_url }}',
      '${{ github.event.workflow_run.head_sha }}',
      '${{ github.event.workflow_run.actor.login }}',
    ])
    for (const step of report.jobs.report.steps ?? []) {
      const env = (step as WfStep & { env?: Record<string, string> }).env ?? {}
      for (const [k, v] of Object.entries(env)) {
        expect(allowed.has(String(v)), `step "${step.name}" env ${k}=${v}`).toBe(true)
      }
    }
  })

  it('known positive: the reporter does write issues', () => {
    const runs = (report.jobs.report.steps ?? []).map((s) => s.run ?? '').join('\n')
    expect(runs).toMatch(ISSUE_WRITE)
  })
})
