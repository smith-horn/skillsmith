/**
 * SMI-7298 (ADR-186 D-3): the edge typecheck context `dependabot-pr`.
 *
 * Three layers, each executed rather than pattern-matched:
 *   1. the workflow's CONTEXT expression, evaluated over the full
 *      lane_class x encrypted_touched x fork matrix;
 *   2. the workflow's run step, extracted from ci.yml and executed, for the
 *      closed-set validation of encrypted_touched;
 *   3. the real script and helpers, run against a ciphertext tree, per context.
 */
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  chmodSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { describe, it, expect } from 'vitest'
import { CRYPT_HEADER, REPO_ROOT, SENTINEL } from './git-crypt-lane.helpers'

interface Step {
  name?: string
  env?: Record<string, string>
  run?: string
}
const ci = parseYaml(readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')) as {
  jobs: Record<string, { steps: Step[] }>
}
const typecheckStep = ci.jobs['edge-functions-check'].steps.find(
  (s) => s.name === 'Typecheck edge functions'
) as Step

/** Evaluate a `${{ ... }}` expression of the shapes this step uses. */
function evalExpression(expr: string, ctx: { lane: string; touched: string; fork: boolean }) {
  const inner = expr
    .trim()
    .replace(/^\$\{\{/, '')
    .replace(/\}\}$/, '')
    .trim()
  const js = inner
    .replace(/needs\.detect-changes\.outputs\.(\w+)/g, 'outputs.$1')
    .replace(/github\.event\.pull_request\.head\.repo\.fork/g, 'fork')
    .replace(/==/g, '===')
  return new Function('outputs', 'fork', `return (${js})`)(
    { lane_class: ctx.lane, encrypted_touched: ctx.touched },
    ctx.fork
  ) as string
}

describe('workflow CONTEXT expression', () => {
  const expr = typecheckStep.env?.SKILLSMITH_EDGE_TYPECHECK_CONTEXT as string
  const lanes = [
    'trusted-main',
    'trusted-pr',
    'exempt-fork',
    'exempt-dependabot',
    '',
    'unclassified',
  ]
  const matrix: Array<[string, string, boolean, string]> = []
  for (const lane of lanes)
    for (const touched of ['true', 'false', ''])
      for (const fork of [true, false]) {
        const expected =
          lane === 'exempt-dependabot' && touched === 'false'
            ? 'dependabot-pr'
            : fork
              ? 'fork-pr'
              : 'required-ci'
        matrix.push([lane, touched, fork, expected])
      }

  it('CONTROL: the expression was found and the matrix is non-trivial', () => {
    expect(expr).toContain('dependabot-pr')
    expect(matrix.filter((m) => m[3] === 'dependabot-pr')).toHaveLength(2)
    expect(new Set(matrix.map((m) => m[3]))).toEqual(
      new Set(['dependabot-pr', 'fork-pr', 'required-ci'])
    )
  })

  it.each(matrix)('lane=%j touched=%j fork=%s -> %s', (lane, touched, fork, expected) => {
    expect(evalExpression(expr, { lane, touched, fork })).toBe(expected)
  })

  it('dependabot-pr needs encrypted_touched == false: a touched Dependabot PR is required-ci', () => {
    expect(evalExpression(expr, { lane: 'exempt-dependabot', touched: 'true', fork: false })).toBe(
      'required-ci'
    )
  })
})

describe('workflow run step: encrypted_touched closed set', () => {
  const body = typecheckStep.run as string
  const LAST = 'bash scripts/ci/typecheck-edge-functions.sh'
  const run = (touched: string, code = 'true', result = 'success') => {
    expect(body).toContain(LAST)
    const script = body.replace(LAST, 'echo REACHED_SCRIPT')
    const r = spawnSync('bash', ['-c', script], {
      env: {
        PATH: process.env.PATH ?? '',
        DETECT_RESULT: result,
        DETECT_CODE: code,
        DETECT_ENCRYPTED_TOUCHED: touched,
      },
      encoding: 'utf8',
    })
    return { status: r.status, out: r.stdout + r.stderr }
  }

  it.each(['true', 'false'])('encrypted_touched=%s reaches the script', (t) => {
    const r = run(t)
    expect(r.status).toBe(0)
    expect(r.out).toContain('REACHED_SCRIPT')
  })

  it.each(['', 'TRUE', 'yes', 'null'])('encrypted_touched=%j fails closed', (t) => {
    const r = run(t)
    expect(r.status).toBe(1)
    expect(r.out).toContain("encrypted_touched='" + t + "'")
    expect(r.out).not.toContain('REACHED_SCRIPT')
  })

  it('an invalid encrypted_touched fails even on a docs-only run', () => {
    expect(run('maybe', 'false').status).toBe(1)
  })

  it('a docs-only run with a valid value still passes without the script', () => {
    const r = run('false', 'false')
    expect(r.status).toBe(0)
    expect(r.out).not.toContain('REACHED_SCRIPT')
  })
})

describe('typecheck-edge-functions.sh over a ciphertext tree', () => {
  function tree() {
    const root = mkdtempSync(join(tmpdir(), 'edge-'))
    for (const f of [
      'scripts/_lib.sh',
      'scripts/ci/typecheck-edge-functions.sh',
      'scripts/ci/typecheck-edge-functions.helpers.sh',
      'scripts/ci/typecheck-edge-functions.baseline.sh',
    ]) {
      mkdirSync(join(root, f, '..'), { recursive: true })
      copyFileSync(join(REPO_ROOT, f), join(root, f))
    }
    mkdirSync(join(root, 'supabase'), { recursive: true })
    writeFileSync(join(root, 'supabase/deno.json'), '{}\n')
    mkdirSync(join(root, SENTINEL, '..'), { recursive: true })
    writeFileSync(join(root, SENTINEL), Buffer.concat([CRYPT_HEADER, Buffer.from('opaque')]))
    mkdirSync(join(root, 'bin'))
    writeFileSync(join(root, 'bin/deno'), '#!/bin/sh\necho "deno 2.3.6 (stub)"\n')
    chmodSync(join(root, 'bin/deno'), 0o755)
    return root
  }
  const run = (context: string) => {
    const root = tree()
    const r = spawnSync('bash', [join(root, 'scripts/ci/typecheck-edge-functions.sh')], {
      cwd: root,
      env: {
        PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
        SKILLSMITH_EDGE_TYPECHECK_CONTEXT: context,
      },
      encoding: 'utf8',
    })
    return { status: r.status, out: r.stdout + r.stderr }
  }

  // Ciphertext is tolerated only where the tree structurally cannot be decrypted.
  it.each([
    ['fork-pr', 0],
    ['dependabot-pr', 0],
    ['local', 0],
    ['required-ci', 1],
    ['pre-deploy', 1],
  ])('context %s over ciphertext exits %i', (context, expected) => {
    const r = run(context)
    expect(r.out).toContain('git-crypt locked')
    expect(r.status).toBe(expected)
  })

  it('dependabot-pr names the Dependabot cause, not the fork one', () => {
    const r = run('dependabot-pr')
    expect(r.out).toContain('Dependabot runs receive no GIT_CRYPT_KEY')
    expect(r.out).not.toContain('a fork has no GIT_CRYPT_KEY')
  })

  it('an unknown context is still rejected, and the message lists dependabot-pr', () => {
    const r = run('dependabot_pr')
    expect(r.status).toBe(1)
    expect(r.out).toContain('dependabot-pr')
  })
})
