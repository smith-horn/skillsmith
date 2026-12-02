/**
 * SMI-7298 (ADR-186 D-1): structural contract for the git-crypt lane wiring.
 *
 * Every call site of the declare action in ci.yml must take both inputs from
 * `needs.detect-changes.outputs.*` through a DIRECT `needs` (a job sees only its
 * direct dependencies' outputs), the producer must declare those outputs, and
 * the steps they map to must exist. Plus the env-forwarding registry and the
 * locked-by-design adoption.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { REPO_ROOT, makeTree } from './git-crypt-lane.helpers'

interface Step {
  id?: string
  name?: string
  if?: string
  uses?: string
  run?: string
  with?: Record<string, string>
}
interface Job {
  needs?: string | string[]
  outputs?: Record<string, string>
  steps: Step[]
}
const WF = join(REPO_ROOT, '.github/workflows')
const load = (f: string) =>
  parseYaml(readFileSync(join(WF, f), 'utf8')) as { jobs: Record<string, Job> }
const ci = load('ci.yml')
const needsOf = (j: Job) => (Array.isArray(j.needs) ? j.needs : j.needs ? [j.needs] : [])

const ACTION = './.github/actions/declare-git-crypt-lane'
const EXPECTED_JOBS = [
  'dependency-guard',
  'docker-build',
  'quality-checks',
  'edge-functions-check',
  'test',
  'test-root',
  'test-root-colocated',
  'test-mcp-server-integration',
  'security',
  'website-build',
]

const sites = Object.entries(ci.jobs).flatMap(([name, job]) =>
  job.steps.filter((s) => s.uses === ACTION).map((step) => ({ name, job, step }))
)

describe('declare-git-crypt-lane call sites in ci.yml', () => {
  it('CONTROL: exactly ten call sites, in the ten expected jobs', () => {
    expect(sites.map((s) => s.name).sort()).toEqual([...EXPECTED_JOBS].sort())
  })

  it('no bare unlock-git-crypt call and no key-presence gate remains in ci.yml', () => {
    const text = readFileSync(join(WF, 'ci.yml'), 'utf8')
    const code = text.split('\n').filter((l) => !l.trimStart().startsWith('#'))
    expect(code.filter((l) => l.includes('actions/unlock-git-crypt'))).toEqual([])
    expect(code.filter((l) => /env\.GIT_CRYPT_KEY\s*!=/.test(l))).toEqual([])
  })

  it.each(EXPECTED_JOBS)('%s: both inputs are exactly the detect-changes outputs', (jobName) => {
    const site = sites.find((s) => s.name === jobName)
    expect(site).toBeDefined()
    expect(site?.step.with?.['lane-class']).toBe('${{ needs.detect-changes.outputs.lane_class }}')
    expect(site?.step.with?.['encrypted-touched']).toBe(
      '${{ needs.detect-changes.outputs.encrypted_touched }}'
    )
    expect(site?.step.with?.['git-crypt-key']).toBe('${{ secrets.GIT_CRYPT_KEY }}')
  })

  it.each(EXPECTED_JOBS)('%s: lists detect-changes as a DIRECT need', (jobName) => {
    expect(needsOf(ci.jobs[jobName])).toContain('detect-changes')
  })

  it('website-build keeps its website-changed condition on the declare step', () => {
    const s = sites.find((x) => x.name === 'website-build')
    expect(s?.step.if).toBe("steps.changes.outputs.website == 'true'")
  })
})

describe('detect-changes producer', () => {
  const dc = ci.jobs['detect-changes']
  it('declares both outputs', () => {
    expect(dc.outputs?.lane_class).toBe('${{ steps.lane.outputs.lane_class }}')
    expect(dc.outputs?.encrypted_touched).toBe('${{ steps.filter.outputs.encrypted_touched }}')
  })

  it.each([
    ['script missing', null],
    ['script fails before emitting', '#!/usr/bin/env bash\nexit 1\n'],
  ])('classify step stays green and emits unclassified: %s', (_label, body) => {
    const tree = makeTree('PLAINTEXT')
    if (body !== null) {
      mkdirSync(join(tree.cwd, 'scripts/ci'), { recursive: true })
      writeFileSync(join(tree.cwd, 'scripts/ci/declare-git-crypt-lane.sh'), body)
    }
    const run = dc.steps.find((s) => s.id === 'lane')?.run ?? ''
    const r = spawnSync('bash', ['-e', '-c', run], {
      cwd: tree.cwd,
      env: { PATH: process.env.PATH ?? '', GITHUB_OUTPUT: tree.outFile },
    })
    expect(readFileSync(tree.outFile, 'utf8')).toBe('lane_class=unclassified\n')
    expect(r.status).toBe(0)
  })

  it('the step a lane_class output maps to exists, classifies from event data, and runs the script', () => {
    const step = dc.steps.find((s) => s.id === 'lane')
    expect(step?.run).toBe(
      'bash scripts/ci/declare-git-crypt-lane.sh classify || echo "lane_class=unclassified" >> "$GITHUB_OUTPUT"'
    )
    const env = (step as unknown as { env: Record<string, string> }).env
    expect(env.PR_AUTHOR).toBe('${{ github.event.pull_request.user.login }}')
    // The class must not be fed by the actor or by any secret.
    expect(JSON.stringify(env)).not.toMatch(/actor|secrets\./i)
  })

  it('the filter an encrypted_touched output maps to covers both encrypted trees and what decides encryption', () => {
    const step = dc.steps.find((s) => s.id === 'filter') as unknown as {
      with: { filters: string }
    }
    const filters = parseYaml(step.with.filters) as Record<string, string[]>
    expect(filters.encrypted_touched).toEqual([
      'supabase/functions/**',
      'supabase/migrations/**',
      '**/.gitattributes',
      '.git-crypt/**',
    ])
  })

  it('docs-only, detector-failure and detector-skipped: the six added needs change nothing', () => {
    // Every job given a new direct need already depended on detect-changes
    // transitively, and none of their conditions uses always()/!cancelled().
    const added = [
      'dependency-guard',
      'test',
      'test-root',
      'test-root-colocated',
      'test-mcp-server-integration',
      'website-build',
    ]
    const text = readFileSync(join(WF, 'ci.yml'), 'utf8')
    for (const name of added) {
      const start = text.indexOf(`\n  ${name}:\n`)
      const end = text.indexOf('\n    steps:', start)
      const head = text.slice(start, end)
      expect(head).not.toMatch(/always\(\)|!cancelled\(\)/)
      const reach = new Set<string>()
      const walk = (n: string) => {
        for (const d of needsOf(ci.jobs[n])) {
          if (reach.has(d)) continue
          reach.add(d)
          walk(d)
        }
      }
      walk(name)
      expect(reach.has('detect-changes')).toBe(true)
    }
  })
})

// --- env forwarding registry ------------------------------------------------
// The reviewed registry of every container that runs a vitest config which may
// read the lane environment. A flag missing from a registered row fails. (An
// extra flag is not a failure: a static walk cannot prove the absence of
// dynamic consumers. The import-walk that proves consumers is Wave 2.)
interface Row {
  file: string
  match: string
  GITHUB_ACTIONS: boolean
  EXPECTED_LOCKED: boolean
}
const REGISTRY: Row[] = [
  {
    file: 'ci.yml',
    match: 'npx vitest run scripts/tests supabase/functions',
    GITHUB_ACTIONS: true,
    EXPECTED_LOCKED: true,
  },
  {
    file: 'ci.yml',
    match: 'npm test -- packages/core/tests/security/',
    GITHUB_ACTIONS: true,
    EXPECTED_LOCKED: true,
  },
  {
    file: 'ci.yml',
    match: 'vitest.config.colocated.ts',
    GITHUB_ACTIONS: false,
    EXPECTED_LOCKED: true,
  },
  {
    file: 'publish.yml',
    match: 'npx vitest run scripts/tests supabase/functions',
    GITHUB_ACTIONS: true,
    EXPECTED_LOCKED: false,
  },
]

/** Every `docker run ...` command, with line continuations joined. */
function dockerRuns(file: string): string[] {
  const out: string[] = []
  for (const job of Object.values(load(file).jobs))
    for (const step of job.steps)
      if (step.run)
        for (const cmd of step.run.replace(/\\\n/g, ' ').split('\n'))
          if (/\bdocker run\b/.test(cmd)) out.push(cmd)
  return out
}
const hasFlag = (cmd: string, name: string) => new RegExp(`(^|\\s)-e ${name}(\\s|=|$)`).test(cmd)

describe('env forwarding into vitest containers', () => {
  it.each(REGISTRY)('$file: $match', (row) => {
    const hits = dockerRuns(row.file).filter((c) => c.includes(row.match))
    expect(hits).toHaveLength(1)
    if (row.GITHUB_ACTIONS) expect(hasFlag(hits[0], 'GITHUB_ACTIONS')).toBe(true)
    if (row.EXPECTED_LOCKED)
      expect(hasFlag(hits[0], 'SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED')).toBe(true)
  })

  it('forwarding is by name only, so no value is baked into the command', () => {
    for (const f of ['ci.yml', 'publish.yml'])
      for (const c of dockerRuns(f)) {
        expect(c).not.toMatch(/-e GITHUB_ACTIONS=/)
        expect(c).not.toMatch(/-e SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=/)
      }
  })
})

// --- locked-by-design adoption ----------------------------------------------
describe('locked-by-design adoption', () => {
  const SCRIPT = 'bash scripts/ci/declare-git-crypt-locked-by-design.sh'
  // Both locked-by-design lanes must declare before their FIRST vitest step: the root config throws
  // on a locked CI run that has not declared (SMI-7298). A lane that runs vitest and never declares
  // is exactly the one that goes red the day that throw ships.
  it.each(['post-merge-verify.yml', 'validate-publish-verify.yml'])(
    '%s calls the script before its first vitest step',
    (file) => {
      const steps = Object.values(load(file).jobs).flatMap((j) => j.steps)
      const decl = steps.findIndex((s) => s.run === SCRIPT)
      const vitest = steps.findIndex((s) => /\bvitest\b/.test(s.run ?? ''))
      expect(decl, `${file} never calls the declaration script`).toBeGreaterThanOrEqual(0)
      expect(vitest, `${file} has no vitest step`).toBeGreaterThanOrEqual(0)
      expect(vitest).toBeGreaterThan(decl)
    }
  )

  it('no workflow assigns SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED (only the scripts write it)', () => {
    const offenders: string[] = []
    for (const f of readdirSync(WF).filter((n) => /\.ya?ml$/.test(n)))
      readFileSync(join(WF, f), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (line.trimStart().startsWith('#')) return
          if (/SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED['"]?\s*[:=]/.test(line))
            offenders.push(`${f}:${i + 1}`)
        })
    expect(offenders).toEqual([])
  })
})

// --- consumers of the guard (one-sided detection, SMI-7298 D-1) ---------------
// A test file that reaches scripts/tests/lib/git-crypt-lock.ts through static imports needs the
// declaration in whatever container runs it. Every consumer today sits under scripts/tests, which
// only the registered `scripts/tests` invocations run. A consumer anywhere else (a package's own
// matrix job) is a container the registry does not forward to, so it fails here until the registry
// and ci.yml change together. An extra flag is never a failure: a static walk cannot prove the
// absence of dynamic consumers.
describe('consumers of the shared git-crypt guard', () => {
  const GUARD = 'scripts/tests/lib/git-crypt-lock.ts'
  const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.worktrees', 'docs', 'supabase'])
  const walkTs = (dir: string, out: string[] = []): string[] => {
    for (const e of readdirSync(join(REPO_ROOT, dir), { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name)) continue
      const rel = `${dir}/${e.name}`
      if (e.isDirectory()) walkTs(rel, out)
      else if (/\.ts$/.test(e.name)) out.push(rel)
    }
    return out
  }
  const importsOf = (rel: string): string[] => {
    const src = readFileSync(join(REPO_ROOT, rel), 'utf8')
    const specs = [...src.matchAll(/(?:from|import\()\s*['"](\.[^'"]+)['"]/g)].map((m) => m[1])
    return specs.map((s) => join(dirname(rel), s).replace(/\.js$/, '.ts'))
  }
  const consumers = (): string[] => {
    const all = [...walkTs('scripts/tests'), ...walkTs('packages')].filter((f) => f !== GUARD)
    const graph = new Map(all.map((f) => [f, importsOf(f)]))
    const reaches = new Set<string>()
    let grew = true
    while (grew) {
      grew = false
      for (const [f, deps] of graph)
        if (!reaches.has(f) && deps.some((d) => d === GUARD || reaches.has(d))) {
          reaches.add(f)
          grew = true
        }
    }
    return [...reaches].filter((f) => /\.(test|spec)\.ts$/.test(f))
  }

  it('CONTROL: the walk finds the known consumers, so an empty result cannot pass', () => {
    const found = consumers()
    expect(found).toContain('scripts/tests/lib/git-crypt-lock.test.ts')
    expect(found).toContain('scripts/tests/indexer/parity.test.ts') // reaches it through parity-utils
    expect(found.length).toBeGreaterThan(20)
  })

  it('every consumer runs in a container the registry forwards the declaration to', () => {
    const outside = consumers().filter((f) => !f.startsWith('scripts/tests/'))
    expect(
      outside,
      'a consumer outside scripts/tests runs in a job the registry does not cover'
    ).toEqual([])
  })
})
