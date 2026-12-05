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
// workflow_dispatch runs the chosen ref's code. The guarantee is structural:
// only one job holds issues: write, it checks out and runs no repository code,
// and it runs only after a failed push to main. Every issue- or label-writing
// command must live in that job.
// ---------------------------------------------------------------------------

type WfStep = { name?: string; uses?: string; run?: string; with?: Record<string, unknown> }
type WfJob = {
  if?: string
  needs?: string | string[]
  permissions?: Record<string, string> | string
  steps?: WfStep[]
}
type Wf = {
  on: Record<string, unknown>
  permissions?: Record<string, string> | string
  jobs: Record<string, WfJob>
}

const ISSUE_WRITE =
  /\bgh\s+(issue|label)\s+(create|comment|edit|close|reopen|delete)\b|\bgh\s+api\b[^\n]*\/(issues|labels)\b/

const grantsIssueWrite = (p: WfJob['permissions'] | Wf['permissions']): boolean =>
  p === 'write-all' || (typeof p === 'object' && p !== null && p.issues === 'write')

describe('issue-write boundary (SMI-7298)', () => {
  let wf: Wf
  beforeAll(() => {
    wf = parse(workflowSrc) as Wf
  })

  it('the workflow can be dispatched manually', () => {
    expect(Object.keys(wf.on)).toContain('workflow_dispatch')
  })

  it('the workflow-level token cannot write issues', () => {
    expect(grantsIssueWrite(wf.permissions), 'top-level permissions grant issues: write').toBe(
      false
    )
  })

  it('exactly one job can write issues, and it is the report job', () => {
    const writers = Object.entries(wf.jobs).filter(([, j]) => grantsIssueWrite(j.permissions))
    expect(writers.map(([n]) => n)).toEqual(['report'])
  })

  it('the report job runs only after verify failed on a push to main', () => {
    const report = wf.jobs.report
    expect([report.needs].flat()).toContain('verify')
    const cond = report.if ?? ''
    expect(cond, 'an OR could bypass the guard').not.toContain('||')
    const clauses = cond.split('&&').map((c) => c.trim())
    expect(clauses).toContain('always()')
    expect(clauses).toContain("needs.verify.result == 'failure'")
    expect(clauses).toContain("github.event_name == 'push'")
    expect(clauses).toContain("github.ref == 'refs/heads/main'")
  })

  it('the report job checks out and runs no repository code', () => {
    for (const step of wf.jobs.report.steps ?? []) {
      expect(step.uses, `step "${step.name}" uses an action`).toBeUndefined()
      expect(step.run ?? '', `step "${step.name}" runs repository code`).not.toMatch(
        /\b(npm|npx|node|bash|sh)\b|scripts\//
      )
    }
  })

  it('every issue- or label-writing command is in the report job', () => {
    for (const [name, job] of Object.entries(wf.jobs)) {
      if (name === 'report') continue
      for (const step of job.steps ?? []) {
        expect(step.run ?? '', `job ${name}, step "${step.name}" writes issues`).not.toMatch(
          ISSUE_WRITE
        )
      }
    }
    const reportRuns = (wf.jobs.report.steps ?? []).map((s) => s.run ?? '').join('\n')
    expect(reportRuns, 'known-positive: the report job itself writes issues').toMatch(ISSUE_WRITE)
  })

  it('the verify job checks out without persisting credentials', () => {
    const checkout = (wf.jobs.verify.steps ?? []).filter((s) =>
      s.uses?.startsWith('actions/checkout@')
    )
    expect(checkout).toHaveLength(1)
    expect(checkout[0].with?.['persist-credentials']).toBe(false)
  })
})
