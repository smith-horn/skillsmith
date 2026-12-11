/**
 * SMI-7342: the per-package matrix (`test`), `Test (mcp-server integration)`
 * and the `docker-build` job whose image they run in must run in full when a
 * file they depend on changes. This file derives that set from ci.yml and
 * requires requiresAllPackages() to widen to every package for each member,
 * and TEST_HARNESS_FILES to equal it.
 *
 * Derived: local `uses: ./...` actions, recursively; `scripts/...` paths in a
 * `run:` block; `$GITHUB_ACTION_PATH/x` and `${{ github.action_path }}/x`
 * inside an action; `scripts/...` and `$SCRIPT_DIR/x` inside a script.
 * Not derived: a path built from any other shell variable, or a `source` of a
 * computed name. None exist today. Add a new one to SEMANTIC_DEPENDENCIES.
 */
import { readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { describe, expect, it } from 'vitest'
import {
  TEST_HARNESS_FILES,
  detectAffectedPackages,
  loadWorkspacePackages,
  requiresAllPackages,
} from '../../ci/detect-affected'
import { REPO_ROOT } from './git-crypt-lane.helpers'

interface Step {
  uses?: string
  run?: string
}
type Reader = (path: string) => string

const CI = '.github/workflows/ci.yml'
const DECLARE = '.github/actions/declare-git-crypt-lane/action.yml'
const JOBS = ['test', 'test-mcp-server-integration', 'docker-build']

// Dependencies no parse of ci.yml can find, each with the reason it is one.
const SEMANTIC_DEPENDENCIES: Record<string, string> = {
  Dockerfile: 'docker-build builds target dev, and the tests run in that image',
  '.dockerignore': "that image's build context, and part of its cache key",
  'turbo.json': 'every matrix job runs npm run build',
  '.gitattributes': 'decides which files git-crypt unlock decrypts in all three jobs',
}

// The whole current set, spelled out so a broken derivation cannot pass by
// changing together with TEST_HARNESS_FILES.
const EXPECTED = [
  '.dockerignore',
  '.gitattributes',
  '.github/actions/declare-git-crypt-lane/action.yml',
  '.github/actions/unlock-git-crypt/action.yml',
  '.github/workflows/ci.yml',
  'Dockerfile',
  'scripts/ci/declare-git-crypt-lane.sh',
  'scripts/ci/git-crypt-tree-state.mjs',
  'turbo.json',
]

const SCRIPT_REF = /(?<![\w./-])scripts\/[\w./-]+\.(?:sh|mjs|cjs|js|ts)\b/g
const ACTION_PATH_REF =
  /(?:\$\{?GITHUB_ACTION_PATH\}?|\$\{\{\s*github\.action_path\s*\}\})\/([\w./-]+)/g
const SCRIPT_DIR_REF = /\$\{?SCRIPT_DIR\}?\/([\w./-]+)/g

const readRepo: Reader = (p) => readFileSync(join(REPO_ROOT, p), 'utf8')

function derive(read: Reader): string[] {
  const out = new Set<string>([CI, ...Object.keys(SEMANTIC_DEPENDENCIES)])

  const addScript = (path: string): void => {
    if (out.has(path)) return
    out.add(path)
    const text = read(path)
    for (const m of text.matchAll(SCRIPT_REF)) addScript(m[0])
    for (const m of text.matchAll(SCRIPT_DIR_REF)) addScript(posix.join(posix.dirname(path), m[1]))
  }
  const visit = (steps: Step[], actionDir: string | null): void => {
    for (const step of steps) {
      if (step.uses?.startsWith('./')) addAction(step.uses.slice(2).replace(/\/$/, ''))
      if (!step.run) continue
      for (const m of step.run.matchAll(SCRIPT_REF)) addScript(m[0])
      if (actionDir === null) continue
      for (const m of step.run.matchAll(ACTION_PATH_REF)) addScript(posix.join(actionDir, m[1]))
    }
  }
  const addAction = (dir: string): void => {
    const file = `${dir}/action.yml`
    if (out.has(file)) return
    out.add(file)
    const action = parseYaml(read(file)) as { runs?: { steps?: Step[] } }
    visit(action.runs?.steps ?? [], dir)
  }

  const workflow = parseYaml(read(CI)) as { jobs: Record<string, { steps?: Step[] }> }
  for (const job of JOBS) {
    const steps = workflow.jobs[job]?.steps
    if (!steps) throw new Error(`ci.yml has no steps for job ${job}`)
    visit(steps, null)
  }
  return [...out].sort()
}

// A reader that serves the repo, with some files replaced.
function withOverrides(overrides: Record<string, string>): Reader {
  return (p) => (p in overrides ? overrides[p] : readRepo(p))
}
interface StepsDoc {
  jobs?: Record<string, { steps?: Step[] }>
  runs?: { steps?: Step[] }
}
function addStep(path: string, locate: (doc: StepsDoc) => Step[] | undefined, step: Step): string {
  const doc = parseYaml(readRepo(path)) as StepsDoc
  const steps = locate(doc)
  if (!steps) throw new Error(`no steps list to extend in ${path}`)
  steps.push(step)
  return stringifyYaml(doc)
}

const derived = derive(readRepo)

describe('SMI-7342: files the per-package matrix depends on', () => {
  it('derives the full expected set from ci.yml', () => {
    expect(derived).toEqual(EXPECTED)
  })

  it('TEST_HARNESS_FILES lists exactly the derived set', () => {
    expect([...TEST_HARNESS_FILES].sort()).toEqual(derived)
  })

  it.each(derived)('a change to %s alone widens to every package', (file) => {
    expect(requiresAllPackages([file])).toEqual({
      required: true,
      reason: `Test harness changed: ${file}`,
    })
  })

  it('a ci.yml-only change selects every workspace package, mcp-server included', () => {
    const all = loadWorkspacePackages()
      .map((p) => p.dirName)
      .sort()
    const result = detectAffectedPackages([CI])
    expect(all.length).toBeGreaterThan(1)
    expect([...result.dirNames].sort()).toEqual(all)
    expect(result.dirNames).toContain('mcp-server')
    expect(result.reason).toBe(`Test harness changed: ${CI}`)
  })

  it.each([
    'README.md',
    'packages/core/src/index.ts',
    '.github/workflows/e2e-tests.yml',
    '.github/actions/declare-git-crypt-lane-inline/action.yml',
    '.github/workflows/ci.yml.orig',
    'docs/.github/workflows/ci.yml',
    'packages/core/.gitattributes',
  ])('%s does not widen to every package', (file) => {
    expect(requiresAllPackages([file]).required).toBe(false)
  })
})

describe('SMI-7342: the derivation follows new dependencies', () => {
  it('picks up a script that a new step in the test job runs', () => {
    const ci = addStep(CI, (d) => d.jobs?.test?.steps, { run: 'bash scripts/ci/new-thing.sh' })
    const read = withOverrides({ [CI]: ci, 'scripts/ci/new-thing.sh': '' })
    expect(derive(read)).toContain('scripts/ci/new-thing.sh')
  })

  it('picks up a helper an action runs through its own path', () => {
    const action = addStep(DECLARE, (d) => d.runs?.steps, {
      run: 'bash "$GITHUB_ACTION_PATH/helper.sh"',
    })
    const helper = '.github/actions/declare-git-crypt-lane/helper.sh'
    const read = withOverrides({ [DECLARE]: action, [helper]: '' })
    expect(derive(read)).toContain(helper)
  })

  it('fails loudly when one of the three jobs disappears', () => {
    const doc = parseYaml(readRepo(CI)) as StepsDoc
    delete doc.jobs?.['test-mcp-server-integration']
    const read = withOverrides({ [CI]: stringifyYaml(doc) })
    expect(() => derive(read)).toThrow('ci.yml has no steps for job test-mcp-server-integration')
  })
})
