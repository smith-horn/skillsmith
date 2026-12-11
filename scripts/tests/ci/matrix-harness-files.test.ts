/**
 * SMI-7342: the per-package matrix (`test`), `Test (mcp-server integration)`
 * and the `docker-build` job whose image they run in must run in full when a
 * file they depend on changes. This file derives that set from ci.yml and
 * requires requiresAllPackages() to widen to every package for each member,
 * and TEST_HARNESS_FILES to equal it.
 *
 * Derived: local `uses: ./...` actions, recursively; `scripts/...` paths in a
 * `run:` block; `$GITHUB_ACTION_PATH/x` and `${{ github.action_path }}/x`
 * inside an action; `scripts/...` and `$SCRIPT_DIR/x` inside a script; the
 * Dockerfile the docker-build step names, and `scripts/...` paths in a `RUN`
 * of its target stage or any stage that one builds on (`FROM`, `COPY --from`).
 * Not derived: a path built from any other shell variable, or a `source` of a
 * computed name. None exist today. Add a new one to SEMANTIC_DEPENDENCIES.
 * CI mounts the checkout over /app, so a file the Dockerfile only COPYs is
 * shadowed at test time; only what a RUN executes at build time counts.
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
  with?: { target?: string; file?: string }
}
type Reader = (path: string) => string

const CI = '.github/workflows/ci.yml'
const DECLARE = '.github/actions/declare-git-crypt-lane/action.yml'
const JOBS = ['test', 'test-mcp-server-integration', 'docker-build']

// Dependencies no parse of ci.yml can find, each with the reason it is one.
const SEMANTIC_DEPENDENCIES: Record<string, string> = {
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
  'scripts/lib/linux-optional-packages.mjs',
  'turbo.json',
]

const SCRIPT_REF = /(?<![\w./-])scripts\/[\w./-]+\.(?:sh|mjs|cjs|js|ts)\b/g
const ACTION_PATH_REF =
  /(?:\$\{?GITHUB_ACTION_PATH\}?|\$\{\{\s*github\.action_path\s*\}\})\/([\w./-]+)/g
const SCRIPT_DIR_REF = /\$\{?SCRIPT_DIR\}?\/([\w./-]+)/g
const RELATIVE_IMPORT =
  /\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]|\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g

// Comments name files they do not run (callers, examples), so drop them.
// Whole comment lines only: a line that starts with code is kept entire, so
// nothing inside a string, and nothing after code, is ever dropped. Trailing
// comments are kept too, which can only add a path, never lose one. A heredoc
// or template-literal line that starts like a comment is dropped.
const JS_LIKE = /\.(?:mjs|cjs|js|ts)$/
const JS_COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/
const SH_COMMENT_LINE = /^\s*#/
function stripComments(path: string, text: string): string {
  const comment = JS_LIKE.test(path) ? JS_COMMENT_LINE : SH_COMMENT_LINE
  return text
    .split('\n')
    .filter((line) => !comment.test(line))
    .join('\n')
}

const readRepo: Reader = (p) => readFileSync(join(REPO_ROOT, p), 'utf8')

interface Stage {
  bases: string[]
  runs: string[]
}

// `scripts/...` paths a RUN executes in `target` or any stage it builds on.
function dockerfileScripts(text: string, target: string): string[] {
  const instructions = text
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n')
    .replace(/\\\r?\n/g, ' ')
    .split('\n')
    .map((l) => l.trim())
  const stages = new Map<string, Stage>()
  let current: Stage | null = null
  for (const ins of instructions) {
    const from = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(ins)
    if (from) {
      current = { bases: [from[1]], runs: [] }
      if (from[2]) stages.set(from[2], current)
      continue
    }
    if (!current) continue
    const copyFrom = /^COPY\s.*--from=(\S+)/i.exec(ins)
    if (copyFrom) current.bases.push(copyFrom[1])
    if (/^RUN\s/i.test(ins)) current.runs.push(ins)
  }
  if (!stages.has(target)) throw new Error(`Dockerfile has no stage ${target}`)
  const seen = new Set<string>()
  const scripts: string[] = []
  const walk = (name: string): void => {
    const stage = stages.get(name)
    if (!stage || seen.has(name)) return
    seen.add(name)
    for (const run of stage.runs) for (const m of run.matchAll(SCRIPT_REF)) scripts.push(m[0])
    for (const base of stage.bases) walk(base)
  }
  walk(target)
  return scripts
}

function derive(read: Reader): string[] {
  const out = new Set<string>([CI, ...Object.keys(SEMANTIC_DEPENDENCIES)])

  const addScript = (path: string): void => {
    if (out.has(path)) return
    out.add(path)
    const text = stripComments(path, read(path))
    const dir = posix.dirname(path)
    for (const m of text.matchAll(SCRIPT_REF)) addScript(m[0])
    for (const m of text.matchAll(SCRIPT_DIR_REF)) addScript(posix.join(dir, m[1]))
    if (!JS_LIKE.test(path)) return
    for (const m of text.matchAll(RELATIVE_IMPORT)) addScript(posix.join(dir, m[1] ?? m[2]))
  }
  const visit = (steps: Step[], actionDir: string | null): void => {
    for (const step of steps) {
      if (step.uses?.startsWith('./')) addAction(step.uses.slice(2).replace(/\/$/, ''))
      if (!step.run) continue
      for (const m of stripComments('run.sh', step.run).matchAll(SCRIPT_REF)) addScript(m[0])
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

  const builds = (workflow.jobs['docker-build']?.steps ?? []).filter((s) => s.with?.target)
  if (builds.length !== 1) {
    throw new Error(`docker-build needs exactly one step with a target, found ${builds.length}`)
  }
  const dockerfile = builds[0].with?.file ?? 'Dockerfile'
  out.add(dockerfile)
  for (const s of dockerfileScripts(read(dockerfile), builds[0].with?.target ?? '')) addScript(s)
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

  it('a harness file alongside a package file still widens, naming the harness file', () => {
    expect(requiresAllPackages(['packages/core/src/index.ts', CI])).toEqual({
      required: true,
      reason: `Test harness changed: ${CI}`,
    })
  })

  it('a root config change takes precedence in the reason over a harness file', () => {
    expect(requiresAllPackages([CI, 'package.json'])).toEqual({
      required: true,
      reason: 'Root config changed: package.json',
    })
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

  it('picks up a script a RUN executes in a stage the dev image builds on', () => {
    const dockerfile = readRepo('Dockerfile').replace(
      /^FROM base AS deps$/m,
      'FROM base AS deps\nRUN node scripts/lib/new-build-step.mjs \\\n  --flag'
    )
    expect(dockerfile).toContain('new-build-step')
    const read = withOverrides({ Dockerfile: dockerfile, 'scripts/lib/new-build-step.mjs': '' })
    expect(derive(read)).toContain('scripts/lib/new-build-step.mjs')
  })

  it('ignores a script a RUN executes only in a stage the dev image does not build on', () => {
    const dockerfile = readRepo('Dockerfile').replace(
      /^FROM base AS prod-deps$/m,
      'FROM base AS prod-deps\nRUN node scripts/lib/prod-only-step.mjs'
    )
    expect(dockerfile).toContain('prod-only-step')
    const read = withOverrides({ Dockerfile: dockerfile, 'scripts/lib/prod-only-step.mjs': '' })
    expect(derive(read)).not.toContain('scripts/lib/prod-only-step.mjs')
    expect(derive(read)).toContain('scripts/lib/linux-optional-packages.mjs')
  })

  it('follows a relative import, and ignores paths named only in comments', () => {
    const LOP = 'scripts/lib/linux-optional-packages.mjs'
    const LANE = 'scripts/ci/declare-git-crypt-lane.sh'
    const read = withOverrides({
      [LOP]: `${readRepo(LOP)}\n// see scripts/lib/js-comment-only.mjs\nimport { x } from './imported-dep.mjs'\n`,
      [LANE]: `${readRepo(LANE)}\n# called by scripts/ci/sh-comment-only.sh\n`,
      'scripts/lib/js-comment-only.mjs': '',
      'scripts/lib/imported-dep.mjs': '',
      'scripts/ci/sh-comment-only.sh': '',
    })
    const got = derive(read)
    expect(got).toContain('scripts/lib/imported-dep.mjs')
    expect(got).toContain(LANE)
    expect(got).not.toContain('scripts/lib/js-comment-only.mjs')
    expect(got).not.toContain('scripts/ci/sh-comment-only.sh')
  })

  it('keeps a path on a code line even when it looks like a comment inside a string', () => {
    const LOP = 'scripts/lib/linux-optional-packages.mjs'
    const LANE = 'scripts/ci/declare-git-crypt-lane.sh'
    const code = [
      "const a = 'x // node scripts/lib/after-slashes-dep.mjs'",
      "const b = 'docs/*'; run('node scripts/lib/between-marks-dep.mjs'); const c = '*/'",
    ].join('\n')
    const read = withOverrides({
      [LOP]: `${readRepo(LOP)}\n${code}\n`,
      [LANE]: `${readRepo(LANE)}\nbash scripts/ci/trailing-dep.sh # run it\n`,
      'scripts/lib/after-slashes-dep.mjs': '',
      'scripts/lib/between-marks-dep.mjs': '',
      'scripts/ci/trailing-dep.sh': '',
    })
    const got = derive(read)
    expect(got).toContain('scripts/lib/after-slashes-dep.mjs')
    expect(got).toContain('scripts/lib/between-marks-dep.mjs')
    expect(got).toContain('scripts/ci/trailing-dep.sh')
  })

  it('follows a stage the dev image reaches only through COPY --from', () => {
    const dockerfile = readRepo('Dockerfile').replace(
      /^FROM deps AS dev$/m,
      'FROM base AS helper\nRUN node scripts/lib/copy-from-dep.mjs\n\nFROM deps AS dev\nCOPY --from=helper /tmp/out /tmp/out'
    )
    expect(dockerfile).toContain('COPY --from=helper')
    const read = withOverrides({ Dockerfile: dockerfile, 'scripts/lib/copy-from-dep.mjs': '' })
    expect(derive(read)).toContain('scripts/lib/copy-from-dep.mjs')
  })

  it('fails loudly when one of the three jobs disappears', () => {
    const doc = parseYaml(readRepo(CI)) as StepsDoc
    delete doc.jobs?.['test-mcp-server-integration']
    const read = withOverrides({ [CI]: stringifyYaml(doc) })
    expect(() => derive(read)).toThrow('ci.yml has no steps for job test-mcp-server-integration')
  })
})
