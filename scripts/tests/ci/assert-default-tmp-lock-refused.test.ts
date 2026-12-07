/**
 * SMI-7298 (Change 2): scripts/ci/assert-default-tmp-lock-refused.sh runs the
 * real worktree lifecycle lock on the default temp dir and checks the result
 * against the allowlist. A fixture-local `stat` shim on PATH reports a chosen
 * fs type for `-f -c %T` and execs the real stat otherwise, so every policy row
 * is reachable on any host. A `git` shim breaks `rev-parse` for the
 * unexpected-code row. Every case also proves the EXIT trap removed the fixture.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const SCRIPT = join(REPO_ROOT, 'scripts', 'ci', 'assert-default-tmp-lock-refused.sh')

const which = (tool: string): string =>
  execFileSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim()
const REAL_STAT = which('stat')
const REAL_GIT = which('git')

const shimRoot = mkdtempSync(join(tmpdir(), 'smi7298-refusal-shims-'))
afterAll(() => rmSync(shimRoot, { recursive: true, force: true }))

type StatMode = { print: string } | 'empty' | 'fail'
let seq = 0

function shimDir(stat: StatMode, breakRevParse = false): string {
  const dir = join(shimRoot, `bin-${seq++}`)
  execFileSync('mkdir', ['-p', dir])
  const onFsType =
    stat === 'empty'
      ? 'exit 0'
      : stat === 'fail'
        ? 'exit 1'
        : `printf '%s\\n' '${stat.print}'; exit 0`
  writeFileSync(
    join(dir, 'stat'),
    [
      '#!/bin/sh',
      `if [ "$1" = "-f" ] && [ "$2" = "-c" ] && [ "$3" = "%T" ]; then ${onFsType}; fi`,
      `exec ${REAL_STAT} "$@"`,
      '',
    ].join('\n')
  )
  chmodSync(join(dir, 'stat'), 0o755)
  if (breakRevParse) {
    writeFileSync(
      join(dir, 'git'),
      [
        '#!/bin/sh',
        'for a in "$@"; do [ "$a" = "rev-parse" ] && exit 1; done',
        `exec ${REAL_GIT} "$@"`,
        '',
      ].join('\n')
    )
    chmodSync(join(dir, 'git'), 0o755)
  }
  return dir
}

function run(stat: StatMode, breakRevParse = false) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${shimDir(stat, breakRevParse)}:${process.env.PATH ?? ''}`,
  }
  delete env.WORKTREE_LIFECYCLE_LOCK_HELD
  const r = spawnSync('bash', [SCRIPT], { encoding: 'utf8', env, timeout: 60_000 })
  const out = `${r.stdout}\n${r.stderr}`
  const fixture = /^fixture=(.+)$/m.exec(r.stdout)?.[1]
  return { status: r.status, out, fixture }
}

function expectFixtureGone(fixture: string | undefined): void {
  expect(fixture, 'the script printed its fixture path').toBeTruthy()
  expect(existsSync(fixture!), `fixture ${fixture} still exists: the EXIT trap did not run`).toBe(
    false
  )
}

describe('assert-default-tmp-lock-refused.sh', () => {
  it('ext2/ext3 (outside the allowlist): the real acquire returns 76, exit 0', () => {
    const r = run({ print: 'ext2/ext3' })
    expect(r.status, r.out).toBe(0)
    expect(r.out).toContain('refused as designed (76): ext2/ext3')
    expect(r.out).toMatch(/default_tmp=\S+ fstype=ext2\/ext3/)
    expectFixtureGone(r.fixture)
  })

  it('an invented non-empty type is outside the allowlist and is refused the same way', () => {
    const r = run({ print: 'zzfs' })
    expect(r.status, r.out).toBe(0)
    expect(r.out).toContain('refused as designed (76): zzfs')
    expectFixtureGone(r.fixture)
  })

  it('tmpfs (on the allowlist): acquires and releases cleanly, exit 0', () => {
    const r = run({ print: 'tmpfs' })
    expect(r.status, r.out).toBe(0)
    expect(r.out).toContain('refusal not applicable: tmpfs is supported')
    expect(r.out).not.toContain('refused as designed')
    expectFixtureGone(r.fixture)
  })

  it('stat printing nothing fails', () => {
    const r = run('empty')
    expect(r.status, r.out).toBe(1)
    expect(r.out).toContain('::error::')
    expect(r.out).toContain('printed nothing')
    expectFixtureGone(r.fixture)
  })

  it('stat exiting 1 fails', () => {
    const r = run('fail')
    expect(r.status, r.out).toBe(1)
    expect(r.out).toContain('::error::')
    expect(r.out).toContain('exited 1')
    expectFixtureGone(r.fixture)
  })

  it('an unexpected acquire code (73, rev-parse broken) fails, naming the code', () => {
    const r = run({ print: 'ext2/ext3' }, true)
    expect(r.status, r.out).toBe(1)
    expect(r.out).toContain('::error::')
    expect(r.out).toContain('it returned 73')
    expectFixtureGone(r.fixture)
  })
})
