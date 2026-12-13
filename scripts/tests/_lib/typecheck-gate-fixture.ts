/**
 * SMI-7339: a small fixture root for typecheck-scripts-gate.test.ts's logic tests.
 *
 * The live tsconfig.scripts.json program loads packages/core twice (through dist and through
 * src), so one live gate run costs a full compile of most of the repo. The gate's own logic --
 * its arms, attribution, reconciliation and timeouts -- holds the same on any tree, so those
 * tests run the REAL gate and the REAL compiler over a root holding only a few files.
 *
 * Containment, not trust: the gate derives REPO_ROOT from its own path (`pwd -P`), sources its
 * helpers from there and resolves tsc from there. So two checks are enough to keep a fixture
 * run from ever touching the checkout:
 *   1. At build time, the fixture's gate and helpers are byte-equal (SHA-256) to the live files.
 *      No caller can supply a hash, so no edited gate copy ever runs on a fixture.
 *   2. Before every spawn, prepareFixtureRun() resolves the gate path itself (no caller-supplied
 *      path) and checks its realpath. It launches it through a fixed mode, never a caller-built
 *      argv. It accepts only the gate's own test seams in extraEnv, strips inherited
 *      BASH_ENV/ENV/SHELLOPTS/BASHOPTS and exported BASH_FUNC_* functions, refuses an inherited
 *      TMPDIR/TMP/TEMP inside the checkout (the gate's mktemp files land there), and refuses a
 *      PATH stub directory that could redirect the gate's REPO_ROOT derivation (dirname, bash,
 *      realpath).
 *
 * Not a test file: it matches no vitest include pattern, and scripts/tests/** is outside
 * tsconfig.scripts.json.
 */

import { createHash } from 'node:crypto'
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The checkout this file lives in, derived from its own location (as the gate test does). */
const LIVE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

export const GATE_REL = 'scripts/ci/typecheck-scripts.sh'
export const HELPERS_REL = 'scripts/ci/typecheck-scripts.helpers.sh'
export const CONFIG_REL = 'tsconfig.scripts.json'

/**
 * In-scope sources. The second sits outside scripts/lib, so the narrowed-include variant
 * (`scripts/lib/**`) really narrows the set rather than equalling it.
 */
export const FIXTURE_SOURCES: Record<string, string> = {
  'scripts/lib/a.ts': 'export const a: number = 1\n',
  'scripts/other/b.ts': 'export const b: string = "b"\n',
}

/** Exists because the swapped-roots test swaps this path in as a compiler root. */
export const FIXTURE_TEST_PLACEHOLDER = 'scripts/tests/ci/typecheck-scripts-gate.test.ts'

/** Stub names refused on PATH: each could redirect the gate's REPO_ROOT derivation. */
export const REFUSED_STUBS = ['dirname', 'bash', 'realpath']

export interface GateFixture {
  /** Realpath of the fixture root. */
  root: string
  /** <root>/scripts/ci/typecheck-scripts.sh */
  gate: string
  cleanup: () => void
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Removes a fixture root, unlinking the node_modules symlink first so nothing follows it. */
function removeFixture(root: string): void {
  const nm = join(root, 'node_modules')
  try {
    if (lstatSync(nm).isSymbolicLink()) unlinkSync(nm)
  } catch {
    // absent: nothing to unlink
  }
  rmSync(root, { recursive: true, force: true })
}

/**
 * Builds a fresh fixture root. `afterCopy` runs after the copies and before the byte check; it
 * exists for the guard's own red test (a one-byte-stale copy) and can only make the build fail.
 */
export function makeGateFixture(opts: { afterCopy?: (root: string) => void } = {}): GateFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'smi7339-gate-fixture-')))
  try {
    for (const rel of [GATE_REL, HELPERS_REL, CONFIG_REL]) {
      mkdirSync(dirname(join(root, rel)), { recursive: true })
      copyFileSync(join(LIVE_ROOT, rel), join(root, rel))
    }
    // node_modules/.bin/tsc and @types/node only. The gate resolves tsc as
    // $REPO_ROOT/node_modules/.bin/tsc, so this is the compiler the live gate runs.
    symlinkSync(join(LIVE_ROOT, 'node_modules'), join(root, 'node_modules'))
    for (const [rel, content] of Object.entries(FIXTURE_SOURCES)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true })
      writeFileSync(join(root, rel), content)
    }
    mkdirSync(dirname(join(root, FIXTURE_TEST_PLACEHOLDER)), { recursive: true })
    writeFileSync(join(root, FIXTURE_TEST_PLACEHOLDER), 'export {}\n')
    // PLANT_BASE/tests, where the moved tests plant.
    mkdirSync(join(root, 'scripts', 'ci', 'tests'), { recursive: true })
    opts.afterCopy?.(root)
    for (const rel of [GATE_REL, HELPERS_REL]) {
      const got = sha256(join(root, rel))
      const want = sha256(join(LIVE_ROOT, rel))
      if (got !== want) {
        throw new Error(
          `fixture ${rel} is not byte-equal to the live file (sha256 ${got} != ${want}) -- ` +
            `a fixture must only ever run the canonical gate`
        )
      }
    }
  } catch (e) {
    removeFixture(root)
    throw e
  }
  return { root, gate: join(root, GATE_REL), cleanup: () => removeFixture(root) }
}

/**
 * The only variables a fixture test may add to the gate's environment: the gate's own test
 * seams. Anything else -- PATH, TMPDIR (the helpers call plain mktemp), a BASH_FUNC_ export --
 * could point the run at the checkout, so it is refused rather than filtered.
 */
export const ALLOWED_EXTRA_ENV = [
  'VITEST',
  'SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST',
  'SKILLSMITH_TYPECHECK_SCRIPTS_TIMEOUT_SECS',
]

/** Temp-directory variables: mktemp reads TMPDIR; node (which the gate runs) also reads TMP and TEMP. */
const TEMP_VARS = ['TMPDIR', 'TMP', 'TEMP']

/**
 * How the gate is launched. Fixed modes, not a caller-built argv: the runner places the
 * verified gate path in the one slot each mode reads, so no caller code decides what runs.
 *   plain    bash <gate>
 *   ignored  bash -c 'trap "" ALRM; exec bash "$1"' _ <gate>     (inherited SIG_IGN for ALRM)
 *   blocked  perl ... 'sigprocmask(SIG_BLOCK, ALRM); exec @ARGV' bash <gate> (inherited mask)
 */
export type FixtureLaunch = 'plain' | 'ignored' | 'blocked'

export interface FixtureRunOptions {
  /** Directory prepended to PATH. Refused if it holds any of REFUSED_STUBS. */
  stubDir?: string
  /** Keys must be in ALLOWED_EXTRA_ENV. */
  extraEnv?: Record<string, string>
  unsetEnv?: string[]
  launch?: FixtureLaunch
}

export interface FixtureRun {
  cmd: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

function launchArgv(mode: FixtureLaunch, gate: string): { cmd: string; args: string[] } {
  switch (mode) {
    case 'plain':
      return { cmd: 'bash', args: [gate] }
    case 'ignored':
      return { cmd: 'bash', args: ['-c', `trap '' ALRM; exec bash "$1"`, '_', gate] }
    case 'blocked':
      return {
        cmd: 'perl',
        args: [
          '-MPOSIX',
          '-e',
          'sigprocmask(SIG_BLOCK, POSIX::SigSet->new(SIGALRM)); exec @ARGV',
          'bash',
          gate,
        ],
      }
  }
}

/** True when `p`, resolved from `base`, is LIVE_ROOT or lies under it (symlinks resolved where possible). */
function underLiveRoot(p: string, base: string): boolean {
  let abs = resolve(base, p)
  try {
    abs = realpathSync(abs)
  } catch {
    // not created yet: judge the path as given
  }
  const live = realpathSync(LIVE_ROOT)
  return abs === live || abs.startsWith(`${live}/`)
}

/**
 * Everything a fixture spawn needs, checked. Throws before any spawn when containment cannot be
 * shown; the caller spawns exactly what this returns.
 */
export function prepareFixtureRun(fx: GateFixture, opts: FixtureRunOptions = {}): FixtureRun {
  const root = realpathSync(fx.root)
  const want = `${root}/${GATE_REL}`
  const got = realpathSync(join(fx.root, GATE_REL))
  if (got !== want) {
    throw new Error(`fixture gate resolves to ${got}, not ${want} -- refusing to run it`)
  }
  if (opts.stubDir !== undefined) {
    const names = readdirSync(opts.stubDir)
    for (const n of REFUSED_STUBS) {
      if (names.includes(n)) {
        throw new Error(
          `refused: stub directory ${opts.stubDir} holds '${n}', which could redirect the ` +
            `gate's REPO_ROOT derivation out of the fixture`
        )
      }
    }
  }
  for (const k of Object.keys(opts.extraEnv ?? {})) {
    if (!ALLOWED_EXTRA_ENV.includes(k)) {
      throw new Error(
        `refused: extraEnv.${k} is not one of the gate's test seams (${ALLOWED_EXTRA_ENV.join(', ')})`
      )
    }
  }
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.extraEnv }
  for (const k of opts.unsetEnv ?? []) delete env[k]
  // Each of these changes what bash runs before the gate's first line, or how
  // `dirname` behaves: BASH_ENV/ENV source a file, an exported BASH_FUNC_<name>%%
  // replaces a command such as dirname, and SHELLOPTS/BASHOPTS set shell options.
  for (const k of Object.keys(env)) {
    if (k.startsWith('BASH_FUNC_')) delete env[k]
  }
  for (const k of ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS']) delete env[k]
  // Inherited, not test-set (extraEnv cannot name them): the gate's temp files land
  // wherever these point, so one inside the checkout would put writes there. A relative
  // value is judged from the fixture root, the gate's cwd, where it would be resolved.
  for (const k of TEMP_VARS) {
    const v = env[k]
    if (v !== undefined && v !== '' && underLiveRoot(v, root)) {
      throw new Error(`refused: inherited ${k}=${v} lies inside the checkout`)
    }
  }
  if (opts.stubDir !== undefined) env.PATH = `${opts.stubDir}:${env.PATH ?? ''}`
  const { cmd, args } = launchArgv(opts.launch ?? 'plain', want)
  return { cmd, args, cwd: root, env }
}
