/**
 * SMI-5426 W0.1 — integration tests for scripts/retrieval-autoheal.sh.
 *
 * Drives the bash orchestrator via spawnSync with:
 *   SKILLSMITH_AUTOHEAL_TEST=1   — enables the probe/repair/install/lock seams
 *   SKILLSMITH_AUTOHEAL_HOME     — unique per-test tmp dir (never touches ~/.skillsmith)
 *
 * Heal-path + lock tests run EVERYWHERE (incl. the CI container) via the
 * FORCE_NON_DOCKER seam (runHeal) so the core invariants are covered exactly
 * where CI runs vitest. The lock is the shared kernel-lock helper
 * (scripts/lib/kernel-lock.sh, SMI-7368): flock(1) on Linux, lockf on macOS, so
 * the same cases cover whichever tool the host has. bash passes its resolved
 * MAIN_REPO to the state CLI via --key, so the test + script agree on the
 * state key in every environment.
 */

import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { makeFixtureEnv, makeFixtureTempDir } from './_lib/git-fixture-env.js'
import { BASE_TOOLS, sealedToolDir } from './_lib/sealed-path.js'
import {
  ATTEMPT_CAP,
  resolveMainRepoKey,
  type AutohealEntry,
} from '../../packages/doc-retrieval-mcp/src/retrieval-log/autoheal-state.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url))
const SCRIPT = resolve(__dirname, '..', 'retrieval-autoheal.sh')
const SCRIPT_DIR = resolve(__dirname, '..')

/**
 * The main-repo key the bash script writes state under. Mirrors the bash
 * MAIN_REPO chain (git worktree list → rev-parse → parent dir) so it is NEVER
 * empty and tests assert non-vacuously even where `git worktree list` fails
 * (e.g. a worktree's .git pointing outside a container). bash passes this exact
 * value to the state CLI via --key, so test + script always agree.
 */
function resolveExpectedKey(): string {
  const viaWorktree = resolveMainRepoKey(SCRIPT_DIR)
  if (viaWorktree) return viaWorktree
  try {
    return execFileSync('git', ['-C', SCRIPT_DIR, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
    }).trim()
  } catch {
    /* fall through to the parent-dir fallback */
  }
  return resolve(SCRIPT_DIR, '..')
}
const MAIN_REPO_KEY = resolveExpectedKey()

const KERNEL_LOCK_LIB = resolve(SCRIPT_DIR, 'lib', 'kernel-lock.sh')

// ── Cleanup tracking ──────────────────────────────────────────────────────────

const tmpDirs: string[] = []
const bgProcs: ReturnType<typeof spawn>[] = []

afterEach(() => {
  for (const proc of bgProcs.splice(0)) {
    try {
      proc.kill()
    } catch {
      /* best-effort */
    }
  }
  for (const d of tmpDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
})

function makeHome(): string {
  const d = makeFixtureTempDir('autoheal-bash-test')
  tmpDirs.push(d)
  return d
}

// ── Run helpers ───────────────────────────────────────────────────────────────

interface RunResult {
  status: number
  log: string
  stdout: string
  stderr: string
}

/**
 * round-2 code-review (Finding B): foreign_install_running() now fails
 * CLOSED (defers) when pgrep/ps can't be checked, rather than proceeding —
 * so every test that doesn't care about that check needs a default
 * pgrep/ps pair that succeeds and finds nothing (pgrep's own convention: no
 * match -> exit 1), same as regen-lockfile.test.ts's setupRepo(). Created
 * once per `home` (each test gets a fresh one via makeHome()). A test that
 * DOES care — stubbing a MATCHING process, or exercising a missing tool —
 * overrides PATH itself, which fully replaces this default (see baseEnv()).
 */
function defaultStubBinDir(home: string): string {
  const dir = join(home, '_default_bin')
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'pgrep'), '#!/bin/sh\nexit 1\n', 'utf8')
    chmodSync(join(dir, 'pgrep'), 0o755)
    writeFileSync(join(dir, 'ps'), '#!/bin/sh\nexit 1\n', 'utf8')
    chmodSync(join(dir, 'ps'), 0o755)
  }
  return dir
}

function baseEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...makeFixtureEnv(),
    PATH: `${defaultStubBinDir(home)}:${process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin'}`,
    SKILLSMITH_AUTOHEAL_TEST: '1',
    SKILLSMITH_AUTOHEAL_HOME: home,
    ...extra,
  }
}

function runScript(
  home: string,
  extraEnv: Record<string, string> = {},
  args: string[] = []
): RunResult {
  const result = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: baseEnv(home, extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
  })
  // Read the day's log by glob, NOT by computing the date: the script names the
  // file with LOCAL `date +%Y-%m-%d`, so a UTC-derived name would mismatch after
  // local midnight crosses into the next UTC day (and vice-versa). Each test uses
  // a fresh tmp HOME, so there is at most one such file.
  const logsDir = join(home, '.skillsmith', 'logs')
  let log = ''
  try {
    log = readdirSync(logsDir)
      .filter((f) => f.startsWith('retrieval-autoheal-') && f.endsWith('.log'))
      .map((f) => readFileSync(join(logsDir, f), 'utf8'))
      .join('')
  } catch {
    /* log dir may not exist for early exits */
  }
  return {
    status: result.status ?? 1,
    log,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

/**
 * Heal-path runner: forces the script PAST the Docker no-op so the heal logic
 * executes inside the CI container (where /.dockerenv exists).
 */
function runHeal(
  home: string,
  extraEnv: Record<string, string> = {},
  args: string[] = []
): RunResult {
  return runScript(home, { SKILLSMITH_AUTOHEAL_FORCE_NON_DOCKER: '1', ...extraEnv }, args)
}

function statePath(home: string): string {
  return join(home, '.skillsmith', 'retrieval-autoheal.state')
}

function flockPath(home: string): string {
  return join(home, '.skillsmith', 'retrieval-autoheal.flock')
}

function readStateFile(home: string): Record<string, AutohealEntry> {
  try {
    return JSON.parse(readFileSync(statePath(home), 'utf8')) as Record<string, AutohealEntry>
  } catch {
    return {}
  }
}

function writeStateEntry(home: string, key: string, entry: AutohealEntry): void {
  const dir = join(home, '.skillsmith')
  mkdirSync(dir, { recursive: true })
  writeFileSync(statePath(home), JSON.stringify({ [key]: entry }, null, 2) + '\n', 'utf8')
}

// ── Static-source assertions ──────────────────────────────────────────────────

describe('static-source assertions', () => {
  const src = readFileSync(SCRIPT, 'utf8')

  it('contains nohup in the launch comment', () => {
    expect(src).toContain('nohup')
  })

  it('does NOT contain setsid', () => {
    expect(src).not.toContain('setsid')
  })

  it('does NOT contain disown', () => {
    expect(src).not.toContain('disown')
  })

  it('parses the worktree path with sed (space-safe), not space-truncating awk (retro Low-1)', () => {
    expect(src).toContain("sed -n 's/^worktree //p'")
    expect(src).not.toMatch(/worktree list[^\n]*awk '\/\^worktree \/\{print \$2/)
  })

  it('strips ANSI with a literal-ESC form portable to BSD sed, not GNU-only \\x1b (retro Low-2)', () => {
    expect(src).toContain('strip_ansi()')
    // No ACTIVE sed command may use the GNU-only \x1b escape (a comment may
    // still mention it to explain why it's avoided).
    expect(src).not.toMatch(/sed[^\n]*\\x1b/)
  })

  it('takes the shared kernel lock; the mkdir/PID-file lock and its seam are gone (SMI-7368)', () => {
    expect(src).toContain('kernel_lock_acquire 9 "$FLOCK_FILE"')
    expect(src).not.toContain('FORCE_MKDIR_LOCK')
    expect(src).not.toContain('LOCK_PID_FILE')
    expect(src).not.toContain('T_MAX')
  })

  it('real probe uses better-sqlite3', () => {
    expect(src).toContain('better-sqlite3')
  })

  it('real repair calls repair-host-native-deps.sh', () => {
    expect(src).toContain('repair-host-native-deps.sh')
  })

  it('probe seam is gated by SKILLSMITH_AUTOHEAL_TEST', () => {
    // The probe seam checks AUTOHEAL_TEST before using PROBE_CMD
    const probeBlock = src.match(/probe_binding\(\)[^}]*\}/s)?.[0] ?? ''
    expect(probeBlock).toContain('AUTOHEAL_TEST')
    expect(probeBlock).toContain('SKILLSMITH_AUTOHEAL_PROBE_CMD')
  })

  it('install-detector seam is gated by SKILLSMITH_AUTOHEAL_TEST', () => {
    const detectorBlock = src.match(/foreign_install_running\(\)[^}]*\}/s)?.[0] ?? ''
    expect(detectorBlock).toContain('AUTOHEAL_TEST')
    expect(detectorBlock).toContain('SKILLSMITH_AUTOHEAL_FORCE_INSTALL')
  })

  it('repair seam is gated by SKILLSMITH_AUTOHEAL_TEST', () => {
    expect(src).toContain('SKILLSMITH_AUTOHEAL_REPAIR_CMD')
    // Verify it's inside the AUTOHEAL_TEST=1 guard
    const repairIdx = src.indexOf('SKILLSMITH_AUTOHEAL_REPAIR_CMD')
    const guardIdx = src.lastIndexOf('AUTOHEAL_TEST', repairIdx)
    expect(guardIdx).toBeGreaterThan(0)
  })
})

// ── --print-banner mode ───────────────────────────────────────────────────────
// This mode exits BEFORE the Docker check so it works everywhere.

describe('--print-banner mode', () => {
  it('healthy binding → empty stdout', () => {
    const home = makeHome()
    const { stdout } = runScript(home, { SKILLSMITH_AUTOHEAL_PROBE_CMD: 'true' }, [
      '--print-banner',
    ])
    expect(stdout.trim()).toBe('')
  })

  it('broken binding + no state → stdout contains "first run launched" + disable var', () => {
    const home = makeHome()
    // Only run if tsx is available (needed for run_state_cli banner)
    const { stdout } = runScript(home, { SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false' }, [
      '--print-banner',
    ])
    expect(stdout).toContain('first run launched')
    expect(stdout).toContain('SKILLSMITH_RETRIEVAL_AUTOHEAL_DISABLE=1')
  })

  it('broken binding + pre-written fail state → stdout contains "failed:" + disable var', () => {
    const home = makeHome()
    const failEntry: AutohealEntry = {
      lastAttemptEpoch: Math.floor(Date.now() / 1000) - 60,
      consecutiveFailures: 1,
      lastVerdict: 'fail',
      lastFailureReason: 'test module missing',
    }
    writeStateEntry(home, MAIN_REPO_KEY, failEntry)
    const { stdout } = runScript(home, { SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false' }, [
      '--print-banner',
    ])
    expect(stdout).toContain('failed:')
    expect(stdout).toContain('SKILLSMITH_RETRIEVAL_AUTOHEAL_DISABLE=1')
  })
})

// ── Early-exit checks: disable + docker ──────────────────────────────────────
// Disable check (step 1) fires BEFORE the Docker check, so it works in Docker.
// Docker check test works everywhere (/.dockerenv also present in Docker).

describe('early-exit checks', () => {
  it('disable: SKILLSMITH_RETRIEVAL_AUTOHEAL_DISABLE=1 → log "skip: disabled"', () => {
    const home = makeHome()
    const { log } = runScript(home, {
      SKILLSMITH_RETRIEVAL_AUTOHEAL_DISABLE: '1',
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
    })
    expect(log).toContain('skip: disabled')
    // No REPAIR_CMD should have been created (no state writes either)
    expect(existsSync(statePath(home))).toBe(false)
  })

  it('docker: IS_DOCKER=true → log "skip: inside Docker"', () => {
    const home = makeHome()
    const { log } = runScript(home, {
      IS_DOCKER: 'true',
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
    })
    expect(log).toContain('skip: inside Docker')
  })
})

// ── Heal-path tests ───────────────────────────────────────────────────────────
// Run EVERYWHERE (incl. the CI container) via the FORCE_NON_DOCKER seam, so the
// core heal/cooldown/cap/detector logic is covered exactly where CI runs vitest.
// They take the kernel lock through whichever tool the host has (flock or lockf).

describe('heal path', () => {
  it('healthy: PROBE_CMD=true → log "skip: binding healthy"; no lock file; no state', () => {
    const home = makeHome()
    const { log } = runHeal(home, { SKILLSMITH_AUTOHEAL_PROBE_CMD: 'true' })
    expect(log).toContain('skip: binding healthy')
    expect(existsSync(flockPath(home))).toBe(false)
    expect(existsSync(statePath(home))).toBe(false)
  })

  it('heal success: repair creates the probe file → log "heal: success"; state ok', () => {
    const home = makeHome()
    const fixedFile = join(home, 'binding-fixed')
    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: `test -f ${fixedFile}`,
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `touch ${fixedFile}`,
    })
    expect(log).toContain('heal: success')
    const state = readStateFile(home)
    expect(state[MAIN_REPO_KEY]).toBeDefined()
    expect(state[MAIN_REPO_KEY].lastVerdict).toBe('ok')
    expect(state[MAIN_REPO_KEY].consecutiveFailures).toBe(0)
  })

  it('heal fail: PROBE_CMD=false, REPAIR_CMD fails → log "heal: FAILED"; state cf=1', () => {
    const home = makeHome()
    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: 'echo "Error: toolchain missing" >&2; exit 1',
    })
    expect(log).toContain('heal: FAILED')
    const state = readStateFile(home)
    expect(state[MAIN_REPO_KEY]).toBeDefined()
    expect(state[MAIN_REPO_KEY].consecutiveFailures).toBe(1)
    expect(state[MAIN_REPO_KEY].lastVerdict).toBe('fail')
    expect(state[MAIN_REPO_KEY].lastFailureReason).toContain('toolchain missing')
  })

  it('heal fail with no "Error:" line → reason falls back to last output line', () => {
    // Exercises extract_reason()'s awk last-line fallback (no grep "Error:" hit).
    const home = makeHome()
    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: 'echo "build toolchain absent"; exit 3',
    })
    expect(log).toContain('heal: FAILED')
    const reason = readStateFile(home)[MAIN_REPO_KEY]?.lastFailureReason ?? ''
    expect(reason).toContain('build toolchain absent')
  })

  it('heal fail → second run → log "defer: in cooldown"; REPAIR not re-run', () => {
    const home = makeHome()
    const ranFile = join(home, 'RAN')
    // First run: fail
    runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `echo "Error: toolchain missing" >&2; exit 1`,
    })
    // Second run: should be in cooldown
    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `touch ${ranFile}`,
    })
    expect(log).toContain('defer: in cooldown')
    expect(existsSync(ranFile)).toBe(false)
  })

  it('attempt cap: pre-written cf=ATTEMPT_CAP → log "hold: attempt cap"; REPAIR not run', () => {
    const home = makeHome()
    const ranFile = join(home, 'RAN')
    const cappedEntry: AutohealEntry = {
      lastAttemptEpoch: Math.floor(Date.now() / 1000) - 10,
      consecutiveFailures: ATTEMPT_CAP,
      lastVerdict: 'fail',
      lastFailureReason: 'persistent failure',
    }
    writeStateEntry(home, MAIN_REPO_KEY, cappedEntry)
    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `touch ${ranFile}`,
    })
    expect(log).toContain('hold: attempt cap reached')
    expect(existsSync(ranFile)).toBe(false)
  })

  it('install detector: SKILLSMITH_AUTOHEAL_FORCE_INSTALL=1 → "defer: concurrent npm install"', () => {
    const home = makeHome()
    const ranFile = join(home, 'RAN')
    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
      SKILLSMITH_AUTOHEAL_FORCE_INSTALL: '1',
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `touch ${ranFile}`,
    })
    expect(log).toContain('defer: concurrent npm install/build detected')
    expect(existsSync(ranFile)).toBe(false)
  })

  // SMI-6614 (ADR-158, change 5c/2): foreign_install_running() also defers
  // while scripts/regen-lockfile.sh is running (detected via the shared
  // running_script_pids() helper, not the FORCE_INSTALL seam above) — a
  // heal kicked mid-refresh must defer to it. Stubs `pgrep`/`ps` on a
  // dedicated bin dir prepended to PATH rather than spawning a real process
  // + relying on the system's real pgrep — measured ABSENT inside this
  // repo's dev container image (present on macOS host), so a real-process
  // version of this test would be silently vacuous in Docker CI.
  it('foreign_install_running: regen-lockfile.sh running (pgrep/ps stub) → "defer: concurrent npm install"', () => {
    const home = makeHome()
    const ranFile = join(home, 'RAN')
    const binDir = join(home, '_bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(
      join(binDir, 'pgrep'),
      '#!/bin/sh\ncase "$*" in\n  *regen-lockfile.sh*) echo 555555 ;;\nesac\nexit 0\n',
      'utf8'
    )
    chmodSync(join(binDir, 'pgrep'), 0o755)
    writeFileSync(
      join(binDir, 'ps'),
      '#!/bin/sh\nif [ "$4" = "555555" ]; then echo "bash scripts/regen-lockfile.sh"; fi\nexit 0\n',
      'utf8'
    )
    chmodSync(join(binDir, 'ps'), 0o755)

    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `touch ${ranFile}`,
      PATH: `${binDir}:${process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin'}`,
    })
    expect(log).toContain('defer: concurrent npm install/build detected')
    expect(existsSync(ranFile)).toBe(false)
  })

  // round-2 code-review (Finding B): "cannot tell whether a foreign install
  // is running" must now DEFER, not proceed — the two tests below cover
  // each missing-tool direction (pgrep vs ps), each overriding PATH with a
  // dedicated bin dir that fully replaces defaultStubBinDir()'s default
  // (see baseEnv() above), isolating this test to exactly one missing tool.
  it('foreign_install_running: pgrep unavailable -> defer, not proceed (round-2 Finding B)', () => {
    const home = makeHome()
    const ranFile = join(home, 'RAN')
    const binDir = join(home, '_bin_no_pgrep')
    mkdirSync(binDir, { recursive: true })
    // A working `ps` stub paired with NO `pgrep` file at all, isolating this
    // test to the "pgrep specifically missing" cause.
    writeFileSync(join(binDir, 'ps'), '#!/bin/sh\nexit 1\n', 'utf8')
    chmodSync(join(binDir, 'ps'), 0o755)
    // SMI-7298: a sealed PATH tail instead of the real PATH, so a host that
    // ships procps (ubuntu-latest) cannot supply a real pgrep.
    const sealed = sealedToolDir(home, BASE_TOOLS, { omit: ['pgrep'] })

    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `touch ${ranFile}`,
      PATH: `${binDir}:${sealed}`,
    })
    expect(log).toContain('defer: concurrent npm install/build detected')
    expect(log).toMatch(/cannot verify regen-lockfile\.sh isn't running/)
    expect(log).toMatch(/pgrep unavailable/i)
    expect(existsSync(ranFile)).toBe(false)
  })

  it('foreign_install_running: ps unavailable (pgrep present) -> defer, not proceed (round-2 Finding B)', () => {
    const home = makeHome()
    const ranFile = join(home, 'RAN')
    const binDir = join(home, '_bin_no_ps')
    mkdirSync(binDir, { recursive: true })
    // A working `pgrep` stub (would find a candidate if asked) paired with
    // NO `ps` file at all, isolating this test to the "ps specifically
    // missing" cause, distinct from the sibling "pgrep missing" test above.
    writeFileSync(
      join(binDir, 'pgrep'),
      '#!/bin/sh\ncase "$*" in\n  *regen-lockfile.sh*) echo 555555 ;;\nesac\nexit 0\n',
      'utf8'
    )
    chmodSync(join(binDir, 'pgrep'), 0o755)
    // SMI-7298: sealed PATH tail, so a real host ps cannot stand in.
    const sealed = sealedToolDir(home, BASE_TOOLS, { omit: ['ps'] })

    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `touch ${ranFile}`,
      PATH: `${binDir}:${sealed}`,
    })
    expect(log).toContain('defer: concurrent npm install/build detected')
    expect(log).toMatch(/cannot verify regen-lockfile\.sh isn't running/)
    expect(log).toMatch(/ps unavailable/i)
    expect(existsSync(ranFile)).toBe(false)
  })

  it('docker no-op is NOT bypassed without the seam: IS_DOCKER=true still skips', () => {
    // Defense-in-depth: FORCE_NON_DOCKER only fires under AUTOHEAL_TEST=1; the
    // real Docker guard must still hold for an explicit IS_DOCKER=true with no seam.
    const home = makeHome()
    const { log } = runScript(home, {
      IS_DOCKER: 'true',
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
    })
    expect(log).toContain('skip: inside Docker')
  })
})

// ── kernel lock (SMI-7368) ────────────────────────────────────────────────────
// The lock is scripts/lib/kernel-lock.sh on retrieval-autoheal.flock; a legacy
// retrieval-autoheal.lock directory is ignored. SKILLSMITH_AUTOHEAL_LOCK_EVLOG
// (test-gated) logs "acquire <pid>" / "release <pid>" so overlap is observable.

const NO_TOOL = {
  SKILLSMITH_KERNEL_LOCK_TEST: '1',
  SKILLSMITH_KERNEL_LOCK_FORCE_TOOL: 'none',
}

function evlogLines(file: string): string[] {
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

/** Starts the script detached (own process group) so a test can SIGKILL the whole heal tree. */
function spawnHeal(home: string, extraEnv: Record<string, string>) {
  const child = spawn('bash', [SCRIPT], {
    env: baseEnv(home, { SKILLSMITH_AUTOHEAL_FORCE_NON_DOCKER: '1', ...extraEnv }),
    stdio: 'ignore',
    detached: true,
  })
  bgProcs.push(child)
  const done = new Promise<number>((res) => child.on('exit', (code) => res(code ?? -1)))
  return { child, done }
}

async function waitFor(pred: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms
  while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 40))
  return pred()
}

describe('kernel lock', () => {
  it('A1: two heals started together never hold the lock at once', async () => {
    const home = makeHome()
    const fixed = join(home, 'binding-fixed')
    const ev = join(home, 'lock.evlog')
    const runs = join(home, 'repair-runs')
    const env = {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: `test -f ${fixed}`,
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `echo run >> ${runs}; sleep 0.6; touch ${fixed}`,
      SKILLSMITH_AUTOHEAL_LOCK_EVLOG: ev,
    }
    const a = spawnHeal(home, env)
    const b = spawnHeal(home, env)
    await Promise.all([a.done, b.done])
    const lines = evlogLines(ev).map((l) => l.split(' ')[0])
    // Control: both heals took the lock (a log with fewer than two acquires proves nothing).
    expect(lines.filter((l) => l === 'acquire')).toHaveLength(2)
    // The property: acquire/release strictly alternate, so the holds never overlap.
    expect(lines).toEqual(['acquire', 'release', 'acquire', 'release'])
    // Secondary: only the first heal rebuilt; the second double-checked a healed tree.
    expect(evlogLines(runs)).toHaveLength(1)
  }, 20_000)

  it('A2: a SIGKILLed heal frees the lock and the next heal runs', async () => {
    const home = makeHome()
    const fixed = join(home, 'binding-fixed')
    const ev = join(home, 'lock.evlog')
    const first = spawnHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: `test -f ${fixed}`,
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: 'sleep 30',
      SKILLSMITH_AUTOHEAL_LOCK_EVLOG: ev,
    })
    expect(await waitFor(() => evlogLines(ev).length >= 1)).toBe(true)
    process.kill(-(first.child.pid as number), 'SIGKILL')
    await first.done
    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: `test -f ${fixed}`,
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `touch ${fixed}`,
    })
    expect(log).toContain('heal: success')
    expect(existsSync(fixed)).toBe(true)
  }, 20_000)

  it('A3: with no kernel lock tool it logs the defer reason and runs no rebuild', () => {
    const home = makeHome()
    const ran = join(home, 'RAN')
    const { log, status } = runHeal(home, {
      ...NO_TOOL,
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `touch ${ran}`,
    })
    expect(status).toBe(0)
    expect(log).toContain('defer: no kernel lock tool (flock or lockf fd form)')
    expect(existsSync(ran)).toBe(false)
  })

  describe.each([
    ['a live pid', () => `${process.pid} ${Math.floor(Date.now() / 1000)}\n`],
    [
      'a dead pid',
      () => `${spawnSync('true').pid ?? 99999999} ${Math.floor(Date.now() / 1000) - 5}\n`,
    ],
    ['no pid file (ownerless)', () => null],
  ])('A4: a legacy retrieval-autoheal.lock directory with %s', (_name, pidContent) => {
    it('is left untouched and does not block', () => {
      const home = makeHome()
      const fixed = join(home, 'fixed')
      const legacy = join(home, '.skillsmith', 'retrieval-autoheal.lock')
      mkdirSync(legacy, { recursive: true })
      const content = pidContent()
      if (content !== null) writeFileSync(join(legacy, 'pid'), content, 'utf8')
      const snapshot = () => readdirSync(legacy).sort().join(',') + '|' + (content ?? '')
      const before = snapshot()
      // SKILLSMITH_AUTOHEAL_FORCE_MKDIR_LOCK is inert in the kernel-lock code. It
      // is set only so the pre-SMI-7368 script, which honoured it, takes its mkdir
      // path even on a flock host and shows what this case guards against.
      const { log } = runHeal(home, {
        SKILLSMITH_AUTOHEAL_FORCE_MKDIR_LOCK: '1',
        SKILLSMITH_AUTOHEAL_PROBE_CMD: `test -f ${fixed}`,
        SKILLSMITH_AUTOHEAL_REPAIR_CMD: `touch ${fixed}`,
      })
      expect(log).toContain('heal: success')
      expect(existsSync(legacy)).toBe(true)
      expect(snapshot()).toBe(before)
    }, 12_000)
  })

  it('A5: a lock file replaced while held is lock-lost: no rebuild, no state write', () => {
    const home = makeHome()
    const ran = join(home, 'RAN')
    const marker = join(home, 'probe-called')
    // Probe 1 (pre-lock) reports broken. Probe 2 (the double-check under the
    // lock) swaps the lock file for a new one, then reports broken again.
    const probe =
      `if [ ! -e ${marker} ]; then : > ${marker}; exit 1; fi; ` +
      `rm -f ${flockPath(home)}; : > ${flockPath(home)}; exit 1`
    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: probe,
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `touch ${ran}`,
    })
    expect(log).toContain('defer: lock-lost')
    expect(existsSync(ran)).toBe(false)
    expect(existsSync(statePath(home))).toBe(false)
  })

  it('A5b: a lock file replaced during the rebuild is lock-lost: no success, no state write', () => {
    const home = makeHome()
    const fixed = join(home, 'binding-fixed')
    // The probe stays broken until the repair has run. The repair replaces the
    // lock file, then fixes the binding, so only the check after the rebuild
    // (not the one before it) can stop the state write.
    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: `test -f ${fixed}`,
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `rm -f ${flockPath(home)}; : > ${flockPath(home)}; touch ${fixed}`,
    })
    expect(existsSync(fixed)).toBe(true) // control: the repair ran to completion
    expect(log).toContain('heal: binding broken')
    expect(log).toContain('defer: lock-lost')
    expect(log).not.toContain('heal: success')
    expect(existsSync(statePath(home))).toBe(false)
  })

  it('A5c: a lock file replaced before the double-check records nothing', () => {
    const home = makeHome()
    const marker = join(home, 'probe-called')
    const calls = join(home, 'probe-calls')
    // Probe 1 (pre-lock) reports broken. Probe 2 (the double-check) swaps the
    // lock file and reports healthy, which would record ok without the check.
    const probe =
      `echo call >> ${calls}; ` +
      `if [ ! -e ${marker} ]; then : > ${marker}; exit 1; fi; ` +
      `rm -f ${flockPath(home)}; : > ${flockPath(home)}; exit 0`
    const rebuilt = join(home, 'REBUILT')
    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: probe,
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `touch ${rebuilt}`,
    })
    // control: the probe ran twice and no rebuild ran, so the second probe was
    // the double-check (a skipped double-check also probes twice, after a rebuild)
    expect(readFileSync(calls, 'utf8').split('\n').filter(Boolean)).toHaveLength(2)
    expect(existsSync(rebuilt)).toBe(false)
    expect(log).toContain('defer: lock-lost')
    expect(log).not.toContain('double-check')
    expect(existsSync(statePath(home))).toBe(false)
  })

  it('busy: a live holder makes the heal defer without a rebuild', async () => {
    const home = makeHome()
    const ran = join(home, 'RAN')
    const held = join(home, '.skillsmith', 'HELD')
    mkdirSync(join(home, '.skillsmith'), { recursive: true })
    const holder = spawn(
      'bash',
      [
        '-c',
        `. "${KERNEL_LOCK_LIB}"; kernel_lock_acquire 9 "${flockPath(home)}" 5 || exit 9; : > "${held}"; while :; do sleep 0.2 9>&-; done`,
      ],
      { stdio: 'ignore' }
    )
    bgProcs.push(holder)
    expect(await waitFor(() => existsSync(held))).toBe(true)
    const { log } = runHeal(home, {
      SKILLSMITH_AUTOHEAL_PROBE_CMD: 'false',
      SKILLSMITH_AUTOHEAL_REPAIR_CMD: `touch ${ran}`,
    })
    expect(log).toContain('defer: kernel lock held by another heal')
    expect(existsSync(ran)).toBe(false)
  }, 20_000)
})
