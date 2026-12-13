/**
 * SMI-6975 — control harness for scripts/ci/typecheck-scripts.sh.
 *
 * WHY THIS FILE EXISTS. The gate's thesis is "no step fails silently," and it
 * shipped twice with a silent-success path anyway. The second one (H1) sat on
 * the single comparison the script's own header calls the reconciliation:
 * `SET_DIFF="$(diff A B || true)"` followed by an emptiness test, where `diff`
 * exits >=2 on error writing nothing to stdout — so the variable was empty for
 * two different reasons and the gate printed PASS plus a `checked` count whose
 * caption claimed an equality that had never been established.
 *
 * H1 survived a review round that explicitly hunted for exactly its shape. The
 * reason is instructive and is the argument for this file: every control in
 * that round was a one-off manual shim, and the author ran the stub experiment
 * for `perl` and not for `diff`. A control you run once proves a fact; a
 * control that lives in the suite proves it again after the next edit.
 *
 * THE THREE-WAY OUTCOME. Each arm below distinguishes three states, not two,
 * and the failure clause is asserted FIRST so that reordering this table
 * breaks the test rather than silently weakening it:
 *
 *   INCONCLUSIVE  the gate could not establish the property  (exit != 0)
 *   FAIL          the gate established it and it is violated (exit != 0)
 *   PASS          the gate established it and it holds       (exit == 0)
 *
 * Collapsing the first two is the defect this gate exists to prevent, so a
 * test that only asserted "exit non-zero" would pass for the wrong reason.
 *
 * COST. These spawn the real script and the real compiler rather than mocking
 * either: the gate resolves tsc as a fixed path (`$REPO_ROOT/node_modules/.bin/tsc`),
 * and a harness that replaced the compiler would stop testing the thing under
 * test. But one LIVE run is about 4s on a host and about 13s in CI, because the
 * live tsconfig.scripts.json program carries packages/core twice (scripts import
 * it through dist and, from scripts/indexer, through src). So (SMI-7339) the
 * tests of the gate's own logic -- arms, attribution, reconciliation, timeouts --
 * run the unmodified gate with the real compiler on a small fixture root
 * (_lib/typecheck-gate-fixture.ts), where a compile takes well under a second.
 * Those properties hold the same on any tree. Only the tests about the live tree
 * itself (control, scope), the backstop (which runs edited gate copies, which a
 * fixture refuses) and the static source checks stay in the 'live tree' block.
 */
import { execFileSync, spawnSync, type SpawnSyncOptions } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BACKSTOP_BASE,
  PLANT_BASE,
  SCOPE_DIRS,
  copyDropsPath,
  plantRel,
} from '../_lib/scripts-copy-plants'
import {
  type FixtureRunOptions,
  type GateFixture,
  FIXED_PATH,
  FIXTURE_SOURCES,
  GATE_REL,
  makeGateFixture,
  prepareFixtureRun,
} from '../_lib/typecheck-gate-fixture'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// Derived from this file's own location, NOT from `git rev-parse`. Under
// Docker-first the container sees /app as a bind mount whose .git is a FILE
// pointing at a host path that does not exist inside the container, so
// `git rev-parse --show-toplevel` fails outright there — measured. A path
// relative to this file is correct in both the container and on the host.
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const GATE = join(REPO_ROOT, 'scripts', 'ci', 'typecheck-scripts.sh')

/** Every arm gets the same budget; a hang is a failure, not a slow pass. */
const RUN_TIMEOUT_MS = 120_000

/**
 * SMI-7061: a test's timeout must cover every gate run it makes, because each
 * run is bounded only by RUN_TIMEOUT_MS. Under CI load a REAL compile can
 * outlast vitest's 15s default, which killed one mid-compile. Give a test that
 * makes more than two runs gateBudget(<its run count>); the afterEach guard
 * below fails any test whose runs outgrow its timeout.
 */
function gateBudget(runs: number): number {
  return runs * RUN_TIMEOUT_MS + 30_000
}

/** This file's default: two bounded gate runs. */
vi.setConfig({ testTimeout: gateBudget(2) })

/** Gate runs made by the test currently running, for the guard below. */
const gateRunsThisTest = new Map<string, number>()

/**
 * The ONLY way this file runs the gate (SMI-7067): it counts the run, then
 * spawns it, so a spawn cannot happen uncounted. Two tests used to call
 * spawnSync on the gate directly, and the guard saw 0 runs for them.
 */
function spawnGate(cmd: string, args: string[], options: SpawnSyncOptions) {
  const name = expect.getState().currentTestName ?? ''
  gateRunsThisTest.set(name, (gateRunsThisTest.get(name) ?? 0) + 1)
  return spawnSync(cmd, args, { ...options, encoding: 'utf8' })
}

/** Gate runs the current test has made so far. */
function gateRunsSoFar(): number {
  return gateRunsThisTest.get(expect.getState().currentTestName ?? '') ?? 0
}

/** tsconfig.scripts.json is parked under this name by the missing-config arm. */
const CONFIG_ASIDE = 'zz-smi6975-tsconfig-aside.json'

interface GateRun {
  status: number
  out: string
}

/**
 * Runs the real gate, optionally with a PATH-prepended directory of stubs.
 *
 * `status` is read from spawnSync directly rather than through a pipe: a
 * POSIX pipeline reports its LAST command's status, which is how a failing
 * producer gets read as success. Null (signal-killed) is NOT coerced to 0 —
 * that coercion is itself a silent-success bug, and it exists elsewhere in
 * this repo's hook harnesses.
 */
function runGate(
  stubDir?: string,
  extraEnv?: Record<string, string>,
  unsetEnv: string[] = []
): GateRun {
  const env = { ...process.env, ...extraEnv }
  for (const k of unsetEnv) delete env[k]
  if (stubDir) env.PATH = `${stubDir}:${env.PATH ?? ''}`
  const r = spawnGate('bash', [GATE], {
    cwd: REPO_ROOT,
    timeout: RUN_TIMEOUT_MS,
    env,
  })
  if (r.status === null) {
    throw new Error(
      `gate was terminated by a signal (${r.signal ?? 'unknown'}) rather than exiting — ` +
        `this is neither PASS nor FAIL and must not be read as either`
    )
  }
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
}

/**
 * The ONLY way a fixture test runs the gate (SMI-7339). It never takes a gate
 * path: prepareFixtureRun resolves <fx.root>/scripts/ci/typecheck-scripts.sh,
 * checks its realpath, launches it through a fixed mode, builds its
 * environment from scratch (PATH and VITEST captured at import, plus only the
 * gate's test seams from extraEnv), and refuses a redirecting stub directory
 * -- all before spawnGate counts and spawns it.
 */
function runFixtureGate(fx: GateFixture, opts: FixtureRunOptions = {}): GateRun {
  const p = prepareFixtureRun(fx, opts)
  const r = spawnGate(p.cmd, p.args, { cwd: p.cwd, timeout: RUN_TIMEOUT_MS, env: p.env })
  if (r.status === null) {
    throw new Error(
      `gate was terminated by a signal (${r.signal ?? 'unknown'}) rather than exiting — ` +
        `this is neither PASS nor FAIL and must not be read as either`
    )
  }
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
}

/**
 * Marks every line that is part of a heredoc (body and terminator). A
 * `NEXT_ACTION=` or `exit_for_inconclusive` inside one is text handed to a
 * command, never executed by the shell, so the scan must not count it.
 */
function heredocMask(lines: string[]): boolean[] {
  const mask = lines.map(() => false)
  let end: string | null = null
  lines.forEach((line, i) => {
    if (end !== null) {
      mask[i] = true
      if (line.trim() === end) end = null
      return
    }
    if (/^\s*#/.test(line)) return
    const m = /(?<!<)<<-?\s*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|\\?([A-Za-z_]\w*))/.exec(line)
    if (m) end = m[1] ?? m[2] ?? m[3]
  })
  return mask
}

/**
 * Scans shell source lines for `inconclusive "` arms. Each arm must reach its
 * own `exit_for_inconclusive` (matched as code, never inside a comment or a
 * heredoc) before any other arm begins, and the last NEXT_ACTION assignment
 * before that exit must carry text. Offenders are returned as `<line> [reason]`.
 */
function scanInconclusiveArms(lines: string[]): { armCount: number; offenders: string[] } {
  const hd = heredocMask(lines)
  const isComment = (l: string): boolean => /^\s*#/.test(l)
  const isArm = (i: number): boolean =>
    !hd[i] && !isComment(lines[i]) && /\binconclusive "/.test(lines[i])
  const isExit = (i: number): boolean =>
    !hd[i] && /^\s*exit_for_inconclusive\b(?!\s*\(\))/.test(lines[i])
  const offenders: string[] = []
  let armCount = 0
  lines.forEach((line, i) => {
    if (!isArm(i)) return
    armCount += 1
    // The LAST NEXT_ACTION assignment before the exit is the one finish()
    // renders, so it is the one that must carry text.
    let last: string | null = null
    let reachedExit = false
    for (let j = i + 1; j < lines.length; j += 1) {
      if (isArm(j)) break
      if (!hd[j] && /^\s*(NEXT_ACTION=|printf\s+-v\s+NEXT_ACTION\b)/.test(lines[j])) last = lines[j]
      if (isExit(j)) {
        reachedExit = true
        break
      }
    }
    if (!reachedExit) {
      offenders.push(`${i + 1} (no exit_for_inconclusive before the next arm or end of file)`)
      return
    }
    if (last === null || !assignsNextAction(last)) offenders.push(`${i + 1}`)
  })
  return { armCount, offenders }
}

/**
 * True only for a line that is an actual `NEXT_ACTION=` assignment whose value
 * carries literal text. A bare `includes('NEXT_ACTION=')` is satisfied by a
 * comment, an `echo`, or an empty assignment; and a source-level non-empty
 * check is still satisfied by `NEXT_ACTION="$UNSET"` or `"$(printf '')"`,
 * which RENDER empty (finish() tests the expanded value). So expansions are
 * stripped first and the remainder must contain a non-space character: a value
 * made only of expansions is rejected, because its rendered text cannot be
 * shown to be non-empty from the source. The behavioural test below is the
 * check on what actually rendered.
 */
function assignsNextAction(line: string): boolean {
  // `printf -v NEXT_ACTION "fmt" args` is an assignment too; its format and
  // arguments are scanned exactly like an `=` value.
  const m = /^\s*(NEXT_ACTION=|printf\s+-v\s+NEXT_ACTION\s+)(.*)$/.exec(line)
  if (!m) return false
  const isPrintf = m[1].startsWith('printf')
  // $(...) is stripped innermost-first until stable, so nested substitutions
  // like $(echo $(date)) are removed whole rather than leaving ")" behind. A
  // value that is ONLY command substitutions is rejected even if the command
  // prints literal text (e.g. $(printf 'run foo')): its rendered text cannot be
  // shown from the source, so this errs toward flagging (the behavioural test
  // checks what actually rendered).
  let v = m[2].replace(/`[^`]*`/g, '') // `cmd`
  for (let prev = ''; prev !== v; ) {
    prev = v
    v = v.replace(/\$\([^()]*\)/g, '') // innermost $(cmd)
  }
  let literal = v
    .replace(/\$\{[^}]*\}/g, '') // ${X}, ${X:-}
    .replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, '') // $X
    .replace(/["']/g, '') // quote characters carry no text
  // printf's first operand is a format: its %s/%d/... conversions print their
  // arguments, not text of their own, so `'%s' "${X:-}"` renders empty.
  if (isPrintf) literal = literal.replace(/%[-+ #0-9.]*[A-Za-z]/g, '')
  return /\S/.test(literal)
}

/** Absolute path of a real tool, resolved at run time (never hard-coded). */
function realTool(name: string): string {
  const p = execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim()
  if (!p.startsWith('/')) throw new Error(`could not resolve ${name} to an absolute path: ${p}`)
  return p
}

/** Writes an executable stub that shadows `name` on PATH. */
function makeStub(dir: string, name: string, body: string): void {
  mkdirSync(dir, { recursive: true })
  const p = join(dir, name)
  writeFileSync(p, body)
  chmodSync(p, 0o755)
}

/** A tsc stand-in that records that it ran, then defers to the real compiler. */
function markingStub(marker: string, real: string): string {
  return `#!/bin/sh\ntouch '${marker}'\nexec ${real} "$@"\n`
}

// Where planted files go (SMI-7071) is defined, with its reasoning, in
// _lib/scripts-copy-plants.ts: inside the gate's scope, outside what the bare copy walks.
// Do not plant anywhere else.

/** Throws unless the bare scripts/ copy can never stat `abs` (SMI-7071); every write below goes through it. */
function assertOutsideCopy(abs: string): void {
  if (!copyDropsPath(abs)) throw new Error(`${abs} is in a directory the bare scripts/ copy walks`)
}

/**
 * Absolute path for a plant named `name` under `root` (a fixture root, or REPO_ROOT for the live
 * scope test), checked to lie outside what the copy walks. `root` is required: a plant that
 * silently defaulted to the live tree is what the post-fixture sweep check exists to catch.
 */
function absPlant(root: string, name: string, base: string = PLANT_BASE): string {
  const abs = join(root, plantRel(name, base))
  assertOutsideCopy(abs)
  return abs
}

/** Plants a file under `root` (creating parents); its path carries a zz-smi6975- segment. */
function plant(root: string, rel: string, content: string): string {
  const abs = join(root, rel)
  assertOutsideCopy(abs)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
  return abs
}

/** Every zz-smi6975- entry anywhere under `dir` (node_modules skipped). */
function listPlanted(dir: string): string[] {
  const found: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.name.startsWith('zz-smi6975-')) found.push(p)
    else if (e.isDirectory() && e.name !== 'node_modules') found.push(...listPlanted(p))
  }
  return found
}

/** Removes every zz-smi6975- entry anywhere under `dir`; leftovers of a killed run. */
function sweepPlanted(dir: string): void {
  for (const p of listPlanted(dir)) rmSync(p, { recursive: true, force: true })
}

/**
 * Line numbers of every `\b` that sits inside a quoted string of shell source,
 * wherever the string is used. Scans the whole text as one stream so a string
 * spanning lines keeps its state; `balanced` is false when a quote never closed,
 * which means the scanner desynchronised and its answer cannot be trusted.
 */
function quotedWordBoundaryLines(src: string): { hits: number[]; balanced: boolean } {
  const hits: number[] = []
  let q: "'" | '"' | null = null
  let line = 1
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i]
    if (c === '\n') line += 1
    else if (q === null) {
      if (c === '#' && (i === 0 || /\s/.test(src[i - 1]))) {
        while (i + 1 < src.length && src[i + 1] !== '\n') i += 1
      } else if (c === '\\') {
        i += 1
        if (src[i] === '\n') line += 1
      } else if (c === "'" || c === '"') q = c
    } else if (q === "'") {
      if (c === "'") q = null
      else if (c === '\\') {
        if (src[i + 1] === 'b') hits.push(line)
        else if (src[i + 1] === '\\') i += 1
      }
    } else if (c === '"') q = null
    else if (c === '\\') {
      const n = src[i + 1]
      // In double quotes `\\b` reaches the program as `\b` too.
      if (n === 'b' || (n === '\\' && src[i + 2] === 'b')) hits.push(line)
      if (n === '\n') line += 1
      if (n === '\\' || n === '"' || n === '$' || n === '`' || n === '\n') i += 1
    }
  }
  return { hits, balanced: q === null }
}

/** The patterns of every `return 0` arm of the `case` in shell function `fn`. */
function caseArmsReturningZero(src: string, fn: string): string[] {
  const body = new RegExp(`${fn}\\(\\)\\s*\\{([\\s\\S]*?)\\n\\}`).exec(src)?.[1]
  const cases = body === undefined ? null : /case\s+[^\n]*\s+in([\s\S]*?)\besac\b/.exec(body)
  if (cases === null) throw new Error(`${fn}: no case statement found -- did it change shape?`)
  const patterns: string[] = []
  for (const chunk of cases[1].split(';;')) {
    if (chunk.trim() === '') continue
    const arm = /^\s*([^)]+)\)([\s\S]*)$/.exec(chunk)
    if (arm === null) throw new Error(`${fn}: unparseable case arm: ${chunk.trim()}`)
    if (/\breturn 0\b/.test(arm[2])) patterns.push(...arm[1].split('|').map((x) => x.trim()))
  }
  return patterns.sort()
}

const scratch: string[] = []
function scratchDir(tag: string): string {
  // tmpdir(), not anywhere under REPO_ROOT: in a worktree container
  // node_modules is mounted :ro by design (SMI-5560/5626), so writing a stub
  // there fails ENOENT/EROFS — measured. The stub only needs to be on PATH.
  const d = join(tmpdir(), `smi6975-gate-${tag}-${process.pid}-${scratch.length}`)
  mkdirSync(d, { recursive: true })
  scratch.push(d)
  return d
}

// SMI-7061: counted at RUNTIME, because a static count misses gate runs made
// inside loops (it did, twice). A test whose runs outgrow its own timeout
// fails here, deterministically, instead of timing out later under load.
afterEach((ctx) => {
  const name = expect.getState().currentTestName ?? ''
  const runs = gateRunsThisTest.get(name) ?? 0
  gateRunsThisTest.delete(name)
  expect(
    gateBudget(runs),
    `"${ctx.task.name}" made ${runs} gate run(s), which need ${gateBudget(runs)}ms, ` +
      `but its timeout is ${ctx.task.timeout}ms -- give it gateBudget(${runs})`
  ).toBeLessThanOrEqual(ctx.task.timeout ?? 0)
})

afterEach(() => {
  while (scratch.length) {
    const d = scratch.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM: the process exists but belongs to another user.
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

describe.sequential('SMI-6975 typecheck-scripts.sh gate: PASS only when established', () => {
  describe.sequential('live tree', () => {
    // Sequential, and swept. Only the tests in this block write to the LIVE tree:
    // the scope test plants under scripts/ (SMI-7071 contract) and the backstop
    // writes two gate copies. Every other gate test runs on a fixture root
    // (SMI-7339), where a node_modules symlink supplies the compiler, so it needs
    // neither the live tree nor its packages/ import closure. Each test restores
    // in `finally`, but a SIGKILL skips that, so leftovers from a killed run --
    // including ones from the older layout, in which every test planted and
    // rewrote tsconfig.scripts.json live -- are swept before the first test.
    beforeAll(() => {
      const dir = join(REPO_ROOT, 'scripts')
      sweepPlanted(dir)
      // A killed run of the older layout can leave tsconfig.scripts.json parked under CONFIG_ASIDE.
      const cfg = join(REPO_ROOT, 'tsconfig.scripts.json')
      const aside = join(REPO_ROOT, CONFIG_ASIDE)
      if (existsSync(aside)) {
        if (existsSync(cfg)) rmSync(aside, { force: true })
        else renameSync(aside, cfg)
      }
      // Backstop copies embed their writer's pid and creation time. Remove a copy
      // when its pid is gone, or when it is older than any run could last: a live
      // pid alone is best-effort, because pids are reused.
      // Kept in scripts/tests/, not scripts/ci/: the copy runFromBareCopy makes skips
      // scripts/tests entirely, and the gate copy still resolves REPO_ROOT two levels up.
      const ciDir = join(REPO_ROOT, dirname(plantRel('x', BACKSTOP_BASE)))
      const staleMs = 60 * 60 * 1000
      for (const f of readdirSync(ciDir)) {
        const m = /^\.backstop-(?:subject|control)-(\d+)-(\d+)\.sh$/.exec(f)
        if (m && (!pidAlive(Number(m[1])) || Date.now() - Number(m[2]) > staleMs)) {
          rmSync(join(ciDir, f), { force: true })
        }
      }
    })

    // Removes the planting directories the scope test's plant() created. rmdir, not rm -r:
    // only an EMPTY directory is removed, so nothing real under a `tests/` is touched.
    afterAll(() => {
      for (const base of new Set([PLANT_BASE, ...SCOPE_DIRS])) {
        try {
          rmdirSync(join(REPO_ROOT, base, 'tests'))
        } catch {
          // not empty or already gone; the beforeAll sweep removes leftover zz- entries next run
        }
      }
    })

    it('control: a clean tree PASSES, and the two derivations reconcile', () => {
      const r = runGate()
      // Failure clause first: if this arm is INCONCLUSIVE, every other arm in
      // this file is testing nothing, because they all distinguish themselves
      // from this baseline.
      expect(r.out).not.toContain('RESULT         INCONCLUSIVE')
      expect(r.out).toContain('RESULT         EVALUATED')
      expect(r.out).toContain('VERDICT        PASS')
      expect(r.status).toBe(0)
      // The reconciliation is a SET comparison of two independent derivations.
      // Assert both were derived and agree, not merely that a number appeared.
      const discovered = /discovered\s+(\d+)/.exec(r.out)?.[1]
      const roots = /compiler roots\s+(\d+)/.exec(r.out)?.[1]
      const checked = /checked\s+(\d+)/.exec(r.out)?.[1]
      expect(discovered).toBeDefined()
      expect(roots).toBe(discovered)
      expect(checked).toBe(discovered)
    })

    it('live reconciliation: a swapped compiler root with the SAME total is INCONCLUSIVE on the real tree', () => {
      // SMI-7339. The swapped-root tests run on a fixture; this one proves the
      // same set comparison catches a mismatch on the real tree, so a gate whose
      // reconciliation depended on the tree it ran in could not pass both. Nothing
      // in the checkout is edited: a seam stub rewrites one files[] entry in
      // tsc --showConfig's output, keeping the count equal. The gate stops at the
      // comparison, before the expensive compile.
      const dir = scratchDir('live-swap')
      const real = join(REPO_ROOT, 'node_modules', '.bin', 'tsc')
      const swapped = 'scripts/zz-smi7339-swapped-root.ts'
      const didSwap = join(dir, 'swapped')
      const compiled = join(dir, 'compiled')
      const filter = join(dir, 'swap-one-root.cjs')
      writeFileSync(
        filter,
        [
          "const fs = require('node:fs')",
          "let s = ''",
          "process.stdin.on('data', (d) => (s += d))",
          "process.stdin.on('end', () => {",
          '  const out = s.replace(/"\\.\\/scripts\\/[^"]+\\.ts"/, () => {',
          `    fs.writeFileSync(${JSON.stringify(didSwap)}, '')`,
          `    return ${JSON.stringify(`"./${swapped}"`)}`,
          '  })',
          '  process.stdout.write(out)',
          '})',
          '',
        ].join('\n')
      )
      makeStub(
        dir,
        'tsc-swap',
        `#!/bin/sh\ncase "$*" in\n  *--showConfig*) '${real}' "$@" | node '${filter}'; exit $? ;;\n  *--pretty*) touch '${compiled}' ;;\nesac\nexec '${real}' "$@"\n`
      )
      const r = runGate(undefined, {
        VITEST: 'true',
        SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: join(dir, 'tsc-swap'),
      })
      // Known-positives on the premise: the stub really swapped one entry, and the
      // totals stayed equal, so only membership differs.
      expect(existsSync(didSwap), 'the stub swapped a files[] entry').toBe(true)
      const discovered = /discovered\s+(\d+)/.exec(r.out)?.[1]
      const roots = /compiler roots\s+(\d+)/.exec(r.out)?.[1]
      expect(discovered, 'discovered count printed').toBeDefined()
      expect(roots, 'compiler roots count printed').toBe(discovered)
      expect(r.out, 'RESULT').toContain('RESULT         INCONCLUSIVE')
      expect(r.out, 'cause').toContain('disagree -- scope could not be validated')
      expect(r.out, 'names the swapped-in root').toContain(swapped)
      expect(r.status, 'exit').not.toBe(0)
      expect(r.out, 'verdict').not.toContain('VERDICT        PASS')
      expect(r.out, 'checked').not.toMatch(/checked\s+\d+/)
      expect(existsSync(compiled), 'stopped before the compile').toBe(false)
    })

    it('no grep -E pattern in the gate uses \\b, which POSIX ERE does not define', () => {
      // The gate runs under GNU grep (container, CI) and BSD grep (macOS host).
      const usesWordBoundary = (l: string): boolean =>
        /\bgrep\b[^\n]*\s-[A-Za-z]*E[\s\S]*\\b/.test(l)
      expect(
        usesWordBoundary(`X="$(grep -cE '^Found [0-9]+ errors?\\b' f)"`),
        'known positive'
      ).toBe(true)
      expect(
        usesWordBoundary(`X="$(grep -cE '^Found [0-9]+ errors?([^[:alnum:]_]|$)' f)"`),
        'known negative'
      ).toBe(false)
      const offenders: string[] = []
      let scanned = 0
      for (const f of ['typecheck-scripts.sh', 'typecheck-scripts.helpers.sh']) {
        readFileSync(join(REPO_ROOT, 'scripts', 'ci', f), 'utf8')
          .split('\n')
          .forEach((line, i) => {
            if (/^\s*#/.test(line) || !/\bgrep\b/.test(line)) return
            scanned += 1
            if (usesWordBoundary(line)) offenders.push(`${f}:${i + 1}`)
          })
      }
      expect(scanned, 'no grep lines found -- wrong files?').toBeGreaterThan(0)
      expect(offenders).toEqual([])

      // The word boundary can also be held in a variable and reach grep later, so
      // every quoted string in a non-comment position is scanned, grep or not.
      const hits = (src: string) => quotedWordBoundaryLines(src).hits
      expect(hits(String.raw`FOUND_RE='^Found [0-9]+\b'`), 'variable, single-quoted').toEqual([1])
      expect(
        hits('x=1\nFOUND_RE="^Found\\b"\ngrep -cE "$FOUND_RE" f'),
        'variable, double-quoted'
      ).toEqual([2])
      expect(hits(String.raw`FOUND_RE="^Found\\b"`), 'double-quoted, escaped backslash').toEqual([
        1,
      ])
      expect(hits("X='a\nb\\b'"), 'string spanning lines').toEqual([2])
      expect(hits(String.raw`# FOUND_RE='x\b'`), 'comment').toEqual([])
      expect(hits(String.raw`x=1 # y='\b'`), 'trailing comment').toEqual([])
      expect(hits(String.raw`grep -E \b f`), 'unquoted').toEqual([])
      expect(hits(String.raw`X='\\b'`), 'single-quoted escaped backslash').toEqual([])
      expect(hits(`X='^Found([^[:alnum:]_]|$)'`), 'bracket-expression boundary').toEqual([])
      for (const f of ['typecheck-scripts.sh', 'typecheck-scripts.helpers.sh']) {
        const r = quotedWordBoundaryLines(readFileSync(join(REPO_ROOT, 'scripts', 'ci', f), 'utf8'))
        expect(r.balanced, `${f}: scanner ended inside a quote`).toBe(true)
        expect(
          r.hits.map((n) => `${f}:${n}`),
          `${f}: \\b in a quoted string`
        ).toEqual([])
      }
    })

    it('every INCONCLUSIVE arm prints a next: action', () => {
      // M2. The gate models typecheck-edge-functions.sh's contract, whose own
      // CLAUDE.md row promises "Every state prints one next action". Seven arms
      // in the main script and one in the helpers printed none, so a reader hit
      // "could not run" with nothing to do about it.
      //
      // Asserted statically over the source rather than by running every arm:
      // several are only reachable by breaking a system tool, and a test that
      // can only cover the arms that are easy to trigger would leave exactly the
      // obscure ones unprotected — which is where they were.
      const files = ['typecheck-scripts.sh', 'typecheck-scripts.helpers.sh']
      const offenders: string[] = []
      let armCount = 0
      let plainCount = 0
      for (const f of files) {
        const lines = readFileSync(join(REPO_ROOT, 'scripts', 'ci', f), 'utf8').split('\n')
        const r = scanInconclusiveArms(lines)
        armCount += r.armCount
        plainCount += lines.filter((l) => !/^\s*#/.test(l) && /\binconclusive "/.test(l)).length
        for (const o of r.offenders) offenders.push(`${f}:${o}`)
      }
      // Known-positive on the scanner itself: if it found no arms at all it is
      // matching nothing, and an empty offenders list would mean nothing.
      expect(armCount).toBeGreaterThan(10)
      // The scan masks heredoc bodies. A mis-detected heredoc start would hide
      // every later arm, so the scan must see exactly the arms a plain line
      // count sees.
      expect(armCount, 'scan saw fewer arms than a plain count -- heredoc mask overreached').toBe(
        plainCount
      )
      // Known-positive / known-negative on the scan: an arm with no exit of its
      // own must not borrow the NEXT_ACTION and exit of the arm after it.
      const borrowing = [
        'inconclusive "first"',
        'NEXT_ACTION="x"',
        'inconclusive "second"',
        'NEXT_ACTION="y"',
        'exit_for_inconclusive',
      ]
      const borrowed = scanInconclusiveArms(borrowing).offenders
      expect(borrowed, 'borrowing arm flagged').toHaveLength(1)
      expect(borrowed[0]).toMatch(/^1 /)
      // A comment that merely mentions exit_for_inconclusive is not an exit.
      expect(
        scanInconclusiveArms([
          'inconclusive "only"',
          'NEXT_ACTION="x"',
          '# falls through to exit_for_inconclusive below',
        ]).offenders,
        'comment-only exit flagged'
      ).toHaveLength(1)
      // A NEXT_ACTION= inside a heredoc is text for a command, not an assignment.
      expect(
        scanInconclusiveArms([
          'inconclusive "only"',
          'cat <<EOF',
          'NEXT_ACTION="written inside a heredoc"',
          'EOF',
          '  exit_for_inconclusive',
        ]).offenders,
        'heredoc-only assignment flagged'
      ).toHaveLength(1)
      // ...but a real assignment after the heredoc ends counts, as does a quoted
      // or dash-form delimiter, and a here-string is not a heredoc.
      for (const open of ["cat <<'EOF'", 'cat <<"EOF"', 'cat <<-EOF']) {
        expect(
          scanInconclusiveArms([
            open,
            'NEXT_ACTION="heredoc text"',
            'EOF',
            'inconclusive "ok"',
            'NEXT_ACTION="real"',
            '  exit_for_inconclusive',
          ]),
          `real assignment after ${open}`
        ).toEqual({ armCount: 1, offenders: [] })
      }
      expect(
        scanInconclusiveArms([
          'cat <<<"$X"',
          'inconclusive "ok"',
          'NEXT_ACTION="real"',
          'exit_for_inconclusive',
        ]).offenders,
        'here-string does not open a heredoc'
      ).toEqual([])
      // A normal arm passes.
      expect(
        scanInconclusiveArms(['inconclusive "ok"', 'NEXT_ACTION="x"', '  exit_for_inconclusive'])
          .offenders,
        'normal arm clean'
      ).toEqual([])
      // Known-positive / known-negative on the predicate: the forgeries a plain
      // substring test accepts must be rejected, and a real assignment accepted.
      expect(assignsNextAction('    NEXT_ACTION="re-run the gate"')).toBe(true)
      expect(assignsNextAction('NEXT_ACTION=fixed-word')).toBe(true)
      expect(assignsNextAction('    # NEXT_ACTION="re-run the gate"')).toBe(false)
      expect(assignsNextAction('    echo "NEXT_ACTION=re-run"')).toBe(false)
      expect(assignsNextAction('    NEXT_ACTION=""')).toBe(false)
      expect(assignsNextAction("    NEXT_ACTION=''")).toBe(false)
      expect(assignsNextAction('    NEXT_ACTION=')).toBe(false)
      // Expansion-only values render empty at runtime (finish() tests the
      // expanded value) and must not count; literal text around an expansion must.
      expect(assignsNextAction('    NEXT_ACTION="$UNSET_VAR"')).toBe(false)
      expect(assignsNextAction('    NEXT_ACTION="${UNSET_VAR:-}"')).toBe(false)
      expect(assignsNextAction('    NEXT_ACTION="$(printf \'\')"')).toBe(false)
      expect(assignsNextAction('    NEXT_ACTION="`true`"')).toBe(false)
      expect(assignsNextAction('    NEXT_ACTION="fix $CONFIG; then re-run"')).toBe(true)
      expect(assignsNextAction('    printf -v NEXT_ACTION "re-run %s" "$X"')).toBe(true)
      expect(assignsNextAction('    printf -v NEXT_ACTION "$UNSET"')).toBe(false)
      expect(assignsNextAction('    printf -v OTHER "re-run"')).toBe(false)
      // A printf format's conversions print arguments, not text: an expansion-only
      // argument renders empty however many conversions wrap it.
      expect(assignsNextAction(`    printf -v NEXT_ACTION '%s' "\${X:-}"`)).toBe(false)
      expect(assignsNextAction('    printf -v NEXT_ACTION "%s %s" "$A" "$B"')).toBe(false)
      expect(assignsNextAction('    printf -v NEXT_ACTION "%-10s%5d" "$A" "$B"')).toBe(false)
      expect(assignsNextAction(`    printf -v NEXT_ACTION '%s' "re-run"`)).toBe(true)
      expect(assignsNextAction('    NEXT_ACTION="100% sure"')).toBe(true)
      // Command-substitution-only values are rejected, including a nested one and
      // one whose command prints literal text (deliberately errs toward flagging).
      expect(assignsNextAction('    NEXT_ACTION="$(printf \'run foo\')"')).toBe(false)
      expect(assignsNextAction('    NEXT_ACTION="$(echo $(date))"')).toBe(false)
      expect(assignsNextAction('    NEXT_ACTION="fix $(echo $(date)) now"')).toBe(true)
      expect(offenders).toEqual([])
    })

    it('ratchet: the BLOCKED exclusion set cannot grow silently, and both sides agree', () => {
      // M5. An exclusion is the gate declining to check something, so it is the
      // one list that must not be editable without someone noticing. There are
      // two independently-maintained copies -- the shell classifier and the
      // tsconfig `exclude` -- and the set-diff reconciliation only catches a
      // divergence BETWEEN them, not a deliberate addition to BOTH. Nothing
      // refuses growth. The sibling edge-function gate has a baseline ratchet;
      // this is the equivalent, pinned here rather than in a second data file.
      //
      // Adding an exclusion is allowed. Adding one WITHOUT updating this list
      // is not: that is the whole point.
      const PINNED = ['scripts/linear/create-warning-issues.ts', 'scripts/run-sql.ts'].sort()

      const helpers = readFileSync(
        join(REPO_ROOT, 'scripts', 'ci', 'typecheck-scripts.helpers.sh'),
        'utf8'
      )
      // EVERY `return 0` arm of the case, not the first: a second arm such as
      // `scripts/e2e/*) return 0 ;;` would otherwise exclude a directory unseen.
      // Known-positive on the extractor first, so an extractor that only reads the
      // first arm cannot satisfy the pin below.
      const twoArms = [
        '_scripts_is_blocked_path() {',
        '  case "$1" in',
        '    scripts/a.ts) return 0 ;;',
        '    scripts/e2e/*) return 0 ;;',
        '    *) return 1 ;;',
        '  esac',
        '}',
      ].join('\n')
      expect(
        caseArmsReturningZero(twoArms, '_scripts_is_blocked_path'),
        'extractor sees arm 2'
      ).toEqual(['scripts/a.ts', 'scripts/e2e/*'])
      const fromShell = caseArmsReturningZero(helpers, '_scripts_is_blocked_path')
      expect(fromShell).toEqual(PINNED)

      // The tsconfig side. Strip // comments before parsing; this file is JSONC.
      const tsconfigRaw = readFileSync(join(REPO_ROOT, 'tsconfig.scripts.json'), 'utf8')
      const tsconfig = JSON.parse(tsconfigRaw.replace(/^\s*\/\/.*$/gm, '')) as {
        exclude?: string[]
      }
      const fromTsconfig = (tsconfig.exclude ?? [])
        .filter((e) => /\.(ts|mts|cts|tsx)$/.test(e))
        .sort()
      expect(fromTsconfig).toEqual(PINNED)
      // The whole exclude list, not just its file entries: a directory or glob
      // entry (`scripts/e2e`) narrows scope exactly as a blocked file does.
      const ALLOWED_EXCLUDES = ['node_modules', 'dist', 'scripts/tests/**', ...PINNED]
      expect(
        (tsconfig.exclude ?? []).filter((e) => !ALLOWED_EXCLUDES.includes(e)),
        'tsconfig exclude entries outside the pinned set'
      ).toEqual([])

      // And every blocked path must carry its OWN reason, not inherit a reason
      // stated once for the whole list — which is what the output did before.
      //
      // EXECUTED, not grepped: a path merely appearing somewhere in the helper
      // source is satisfied by a comment, and says nothing about what the
      // function returns. Source the real helper and ask it for each reason.
      const HELPERS = join(REPO_ROOT, 'scripts', 'ci', 'typecheck-scripts.helpers.sh')
      const reasonFor = (path: string): string => {
        const r = spawnSync(
          'bash',
          ['-c', 'source "$1" && _scripts_blocked_reason "$2"', '_', HELPERS, path],
          {
            cwd: REPO_ROOT,
            encoding: 'utf8',
          }
        )
        expect(r.status, `_scripts_blocked_reason failed for ${path}: ${r.stderr}`).toBe(0)
        return r.stdout
      }
      const EXPECTED_REASONS: Record<string, string> = {
        'scripts/linear/create-warning-issues.ts': '@linear/sdk is not an installed dependency',
        'scripts/run-sql.ts': 'pg is not an installed dependency',
      }
      expect(Object.keys(EXPECTED_REASONS).sort()).toEqual(PINNED)
      for (const p of PINNED) {
        expect(reasonFor(p), `reason for ${p}`).toBe(EXPECTED_REASONS[p])
      }
      // Known-negative on the instrument: an unrecorded path must hit the
      // fallback, and the fallback must not equal either recorded reason --
      // otherwise the loop above could not distinguish "recorded" from "default".
      const fallback = reasonFor('scripts/not-a-blocked-path.ts')
      expect(fallback).toContain('reason not recorded')
      for (const p of PINNED) expect(fallback).not.toBe(EXPECTED_REASONS[p])
      expect(helpers).not.toContain('neither @linear/sdk nor pg is an installed dependency')
    })

    it(
      'backstop: an INCONCLUSIVE arm that falls through never reaches VERDICT PASS',
      () => {
        // Plants a non-exiting arm into two copies of the gate, beside the original
        // so REPO_ROOT resolves to the real tree. The control copy also deletes the
        // backstop and must reach VERDICT PASS / exit 0, proving the planted arm
        // really falls through to the verdict. The subject copy must not.
        const src = readFileSync(GATE, 'utf8')
        const anchor = 'if [[ "$ATTRIB_OUTSIDE" -gt 0 ]]; then'
        expect(src.includes(anchor), 'plant anchor not found -- did the gate change shape?').toBe(
          true
        )
        const planted = src.replace(anchor, `inconclusive "planted fall-through"\n${anchor}`)
        const backstopRe = /\nif \[\[ "\$RESULT" != "EVALUATED" \]\]; then\n[\s\S]*?\nfi\n/
        expect(backstopRe.test(planted), 'backstop block not found').toBe(true)
        const control = planted.replace(backstopRe, '\n')
        const dir = join(REPO_ROOT, dirname(plantRel('x', BACKSTOP_BASE)))
        const tag = `${process.pid}-${Date.now()}`
        const subjectPath = join(dir, `.backstop-subject-${tag}.sh`)
        const controlPath = join(dir, `.backstop-control-${tag}.sh`)
        for (const p of [subjectPath, controlPath]) assertOutsideCopy(p)
        const run = (p: string) => {
          const r = spawnGate('bash', [p], {
            cwd: REPO_ROOT,
            timeout: RUN_TIMEOUT_MS,
          })
          if (r.status === null) throw new Error(`gate copy terminated by ${r.signal ?? 'unknown'}`)
          return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
        }
        try {
          writeFileSync(controlPath, control)
          writeFileSync(subjectPath, planted)
          const c = run(controlPath)
          expect(c.out, 'control: planted arm reaches the verdict').toMatch(/VERDICT\s+PASS/)
          expect(c.status, 'control exit').toBe(0)
          const s = run(subjectPath)
          expect(s.out, 'subject: no PASS').not.toMatch(/VERDICT\s+PASS/)
          expect(s.out, 'subject: names the gate bug').toContain('gate bug')
          expect(s.out, 'subject: RESULT').toMatch(/RESULT\s+INCONCLUSIVE/)
          expect(s.status, 'subject exit').not.toBe(0)
          // Exact, not merely within budget: an uncounted spawn must not hide here.
          expect(gateRunsSoFar(), 'control and subject both ran through spawnGate').toBe(2)
        } finally {
          rmSync(subjectPath, { force: true })
          rmSync(controlPath, { force: true })
        }
      },
      gateBudget(2)
    )

    it('H2 regression: the attribution anchor matches diagnostics outside scripts/', () => {
      // 16 non-test scripts import ../../packages/core/src/..., so packages/
      // sources enter the program: measured with --listFiles, 1402 program files
      // of which 110 are non-.d.ts sources under packages/, all fully checked
      // (skipLibCheck only skips .d.ts). A `^scripts/` anchor could not see a
      // diagnostic in any of them, so REPORTED would be 1 and ATTRIB 0 — firing
      // the mismatch arm with a next-action blaming the header parser.
      //
      // The regex is EXTRACTED from the gate rather than restated here. A copy
      // would keep passing after someone narrowed the real one.
      const src = readFileSync(GATE, 'utf8')
      const m = /^ATTRIB_RE='(.+)'$/m.exec(src)
      expect(
        m,
        'ATTRIB_RE assignment not found in the gate — did it move or change shape?'
      ).not.toBeNull()
      const attribRe = (m as RegExpExecArray)[1]

      // Run the gate's own regex through the gate's own matcher (grep -E), not a
      // JS translation of it, so this tests the engine that actually runs.
      const grepMatches = (line: string): boolean =>
        spawnSync('grep', ['-cE', attribRe], { input: line, encoding: 'utf8' }).status === 0

      // Known-positive: a scripts/ diagnostic must match (if this fails, the
      // negative assertion below proves nothing).
      expect(
        grepMatches("scripts/foo.ts:1:14 - error TS2322: Type 'string' is not assignable.")
      ).toBe(true)
      // The regression itself: a packages/ diagnostic must ALSO match.
      expect(
        grepMatches("packages/core/src/x.ts:1:14 - error TS2322: Type 'string' is not assignable.")
      ).toBe(true)
      // A path may contain ':' -- the anchor is the `:line:col - error` suffix.
      expect(
        grepMatches("scripts/zz-a:b.ts:1:14 - error TS2322: Type 'string' is not assignable.")
      ).toBe(true)
      // Known-negative: an indented continuation line must NOT match, or the
      // count would exceed one per diagnostic block and stop reconciling.
      expect(grepMatches("  2 const x: number = 'y';")).toBe(false)
    })

    it('no test in the fixture block runs the gate except through runFixtureGate', () => {
      // SMI-7339. The fixture's containment checks live in runFixtureGate; a test
      // there calling the live-tree runners directly would bypass all of them.
      const src = readFileSync(fileURLToPath(import.meta.url), 'utf8')
      const blockOf = (opener: string): string => {
        const start = src.indexOf(opener)
        expect(start, `${opener} not found -- did the block move or change shape?`).toBeGreaterThan(
          -1
        )
        const end = src.indexOf('\n  })\n', start)
        expect(end, `end of ${opener} not found`).toBeGreaterThan(start)
        return src.slice(start, end)
      }
      // Direct runner calls, plus any use of the GATE constant: a test could reach
      // the live gate through spawnSync('bash', [GATE]) without either runner. A
      // name check, not data flow: a path rebuilt by hand is not caught here.
      const calls = (text: string): string[] =>
        [...text.matchAll(/\b(spawnGate|runGate)\s*\(|\b(GATE)\b/g)].map((m) => m[1] ?? m[2])
      // Known-positive / known-negative on the matcher.
      expect(
        calls("const r = runGate()\nspawnGate(cmd, args, o)\nspawnSync('bash', [GATE])")
      ).toEqual(['runGate', 'spawnGate', 'GATE'])
      expect(calls('runFixtureGate(fx)\nconst gateRunsSoFar = 1\nGATE_REL')).toEqual([])
      const fixtureBlock = blockOf("\n  describe.sequential('fixture', () => {\n")
      const liveBlock = blockOf("\n  describe.sequential('live tree', () => {\n")
      // Presence from the same instrument and the same run: the slice really is
      // the fixture block (it spawns through runFixtureGate), and the live slice
      // really does hold direct calls -- so an empty result below means something.
      // Counted by test openers, not textual runFixtureGate( mentions, which would
      // include comments: 25 moved tests plus the fixture-guard tests.
      expect(
        (fixtureBlock.match(/^\s+it(?:\.skipIf\([^)]*\))?\(/gm) ?? []).length,
        'fixture block holds the moved tests'
      ).toBeGreaterThanOrEqual(25)
      expect(fixtureBlock, 'fixture block spawns via runFixtureGate').toMatch(/\brunFixtureGate\(/)
      expect(calls(liveBlock).length, 'live block holds direct calls').toBeGreaterThan(0)
      expect(calls(fixtureBlock), 'direct gate runs inside the fixture block').toEqual([])
    })

    it(
      'scope: a type error under scripts/e2e, ci, lib and indexer/_shared is FAIL and each file is named',
      () => {
        // A scope that is wrong CONSISTENTLY -- the inventory's find and the
        // tsconfig both skipping a directory -- reconciles perfectly and PASSES, so
        // only a planted error in each directory can see it.
        const dirs = SCOPE_DIRS
        const files = dirs.map((d) => plantRel(`zz-smi6975-scope-${process.pid}.ts`, d))
        try {
          for (const f of files)
            plant(REPO_ROOT, f, "export const planted: number = 'not a number'\n")
          const r = runGate()
          expect(r.out, 'RESULT').not.toContain('RESULT         INCONCLUSIVE')
          expect(r.out, 'RESULT').toContain('RESULT         EVALUATED')
          expect(r.out, 'VERDICT').toContain('VERDICT        FAIL')
          expect(r.status, 'exit').toBe(1)
          for (const f of files) expect(r.out, `names ${f}`).toContain(f)
          const m = /(\d+) total \/ (\d+) attributed/.exec(r.out)
          expect(m, 'reconciliation line present').not.toBeNull()
          expect(
            Number((m as RegExpExecArray)[1]),
            'one error per directory'
          ).toBeGreaterThanOrEqual(dirs.length)
        } finally {
          for (const f of files) rmSync(join(REPO_ROOT, f), { force: true })
        }
        for (const f of files) expect(existsSync(join(REPO_ROOT, f))).toBe(false)
      },
      gateBudget(1)
    )
  })

  describe.sequential('fixture', () => {
    // Every test here gets its own mkdtemp fixture root (_lib/typecheck-gate-fixture.ts)
    // and runs the gate only through runFixtureGate. Setup and cleanup touch only
    // those roots. The one exception is the check below, which reads the LIVE
    // scripts/ to prove that nothing in this block planted there.
    const fixtures: GateFixture[] = []
    /** A fresh fixture root for the current test, removed in afterEach. */
    function fixture(): GateFixture {
      const fx = makeGateFixture()
      fixtures.push(fx)
      return fx
    }
    afterEach(() => {
      while (fixtures.length) fixtures.pop()?.cleanup()
    })

    // A half-migrated test that still plants into the live tree fails here.
    // Observation only: this block never deletes anything in the checkout. The
    // live block's beforeAll sweep removes leftovers on the next run.
    let liveBefore = new Set<string>()
    beforeAll(() => {
      liveBefore = new Set(listPlanted(join(REPO_ROOT, 'scripts')))
    })
    afterAll(() => {
      const leaked = listPlanted(join(REPO_ROOT, 'scripts')).filter((p) => !liveBefore.has(p))
      expect(leaked, 'a fixture test wrote zz-smi6975- entries into the LIVE scripts/').toEqual([])
    })

    it('fixture guard: a gate copy one byte stale fails the build-time byte check', () => {
      // Known-positive first: the same build with a no-op hook succeeds, so the
      // failure below is the mutation and not the builder.
      makeGateFixture({ afterCopy: () => undefined }).cleanup()
      let builtRoot = ''
      expect(() =>
        makeGateFixture({
          afterCopy: (root) => {
            builtRoot = root
            const p = join(root, GATE_REL)
            const buf = readFileSync(p)
            const at = buf.indexOf('SMI-6975')
            expect(at, 'mutation site found').toBeGreaterThan(0)
            buf[at + 1] = 'm'.charCodeAt(0) // 'SMI' -> 'SmI', inside a comment
            writeFileSync(p, buf)
          },
        })
      ).toThrow(`fixture ${GATE_REL} is not byte-equal to the live file`)
      expect(builtRoot, 'the hook ran').not.toBe('')
      expect(existsSync(builtRoot), 'the refused fixture was removed').toBe(false)
      expect(gateRunsSoFar(), 'no gate run').toBe(0)
    })

    it('fixture guard: a PATH stub directory holding dirname is refused before the gate spawns', () => {
      const fx = fixture()
      // Known-negative first: a stub directory holding a harmless stub passes the
      // check, so the refusal below is caused by `dirname` and nothing else.
      const ok = scratchDir('guard-ok')
      makeStub(ok, 'diff', '#!/bin/sh\nexit 2\n')
      expect(() => prepareFixtureRun(fx, { stubDir: ok })).not.toThrow()
      const dir = scratchDir('guard-dirname')
      makeStub(dir, 'dirname', '#!/bin/sh\necho /\n')
      expect(() => runFixtureGate(fx, { stubDir: dir })).toThrow(
        `refused: stub directory ${dir} holds 'dirname'`
      )
      expect(gateRunsSoFar(), 'refused before spawnGate counted a run').toBe(0)
    })

    it("fixture guard: the gate's environment is built, never inherited from this process", () => {
      const fx = fixture()
      // Known-positive on the premise: an exported BASH_FUNC_dirname%% really does
      // replace dirname in a child bash, so passing the environment through would matter.
      const hijack = '() { echo /HIJACKED; }'
      const probe = spawnSync('bash', ['-c', 'dirname /a/b/c'], {
        encoding: 'utf8',
        env: { ...process.env, 'BASH_FUNC_dirname%%': hijack },
      })
      expect(probe.stdout.trim(), 'premise: the export hijacks dirname').toBe('/HIJACKED')
      // A PATH directory whose dirname would point the gate's REPO_ROOT at the checkout.
      const evil = scratchDir('env-evil-path')
      makeStub(evil, 'dirname', `#!/bin/sh\necho '${join(REPO_ROOT, 'scripts', 'ci')}'\n`)
      try {
        // Everything a test could do to this process's environment after import.
        vi.stubEnv('PATH', `${evil}:${process.env.PATH ?? ''}`)
        vi.stubEnv('BASH_FUNC_dirname%%', hijack)
        vi.stubEnv('BASH_ENV', join(evil, 'dirname'))
        vi.stubEnv('SHELLOPTS', 'xtrace')
        vi.stubEnv('TMPDIR', join(REPO_ROOT, 'scripts'))
        const run = prepareFixtureRun(fx)
        expect(Object.keys(run.env).sort(), 'only the built variables').toEqual(['PATH', 'VITEST'])
        expect(run.env.PATH, 'the stubbed PATH did not reach the gate').not.toContain(evil)
        expect(run.env.PATH, 'the fixed PATH').toBe(FIXED_PATH)
        // Behaviour, not just the env object: the gate runs on the fixture and PASSes
        // there. Had it inherited PATH, the fake dirname would have made its root the
        // checkout and discovered would be the live count.
        const r = runFixtureGate(fx)
        expect(r.status, 'exit').toBe(0)
        expect(r.out, 'verdict').toContain('VERDICT        PASS')
        expect(/discovered\s+(\d+)/.exec(r.out)?.[1], 'discovered = the fixture count').toBe(
          String(Object.keys(FIXTURE_SOURCES).length)
        )
      } finally {
        vi.unstubAllEnvs()
      }
      // Set by the test: only the gate's own seams are accepted.
      expect(() => prepareFixtureRun(fx, { extraEnv: { VITEST: 'true' } })).not.toThrow()
      for (const k of ['PATH', 'TMPDIR', 'BASH_FUNC_x%%']) {
        expect(() => prepareFixtureRun(fx, { extraEnv: { [k]: '/tmp' } }), k).toThrow(
          `refused: extraEnv.${k} is not one of the gate's test seams`
        )
      }
      expect(gateRunsSoFar(), 'exactly the one fixture run').toBe(1)
    })

    it('fixture guard: a PATH poisoned before the library loads never reaches the gate', async () => {
      // Setup files and earlier imports run before the fixture library loads, so the
      // gate's PATH must not come from process.env at all. Re-import the library with
      // PATH already poisoned; nothing is spawned.
      const fx = fixture()
      const evil = scratchDir('env-preload-path')
      makeStub(evil, 'dirname', `#!/bin/sh\necho '${join(REPO_ROOT, 'scripts', 'ci')}'\n`)
      try {
        vi.stubEnv('PATH', `${evil}:${process.env.PATH ?? ''}`)
        vi.resetModules()
        const fresh = await import('../_lib/typecheck-gate-fixture')
        // Known-positive: this really is a separate evaluation of the module, loaded
        // while PATH was poisoned.
        expect(fresh.prepareFixtureRun, 'a fresh module instance').not.toBe(prepareFixtureRun)
        expect(process.env.PATH, 'premise: PATH was poisoned at load').toContain(evil)
        const run = fresh.prepareFixtureRun(fx)
        expect(run.env.PATH, 'the poisoned PATH did not reach the gate').not.toContain(evil)
        expect(run.env.PATH, 'the fixed PATH').toBe(fresh.FIXED_PATH)
      } finally {
        vi.unstubAllEnvs()
        vi.resetModules()
      }
      expect(gateRunsSoFar(), 'nothing spawned').toBe(0)
    })

    it('H1 regression: when `diff` itself fails, the gate is INCONCLUSIVE — never PASS', () => {
      const fx = fixture()
      // The defect: `diff` exits >=2 on error and writes NOTHING to stdout, so a
      // `|| true` + emptiness test took the "sets agree" branch. Reproduced live
      // before the fix: VERDICT PASS, exit 0, and `checked 266`.
      const dir = scratchDir('diff')
      makeStub(dir, 'diff', '#!/bin/sh\necho "diff: simulated failure" >&2\nexit 2\n')

      // Known-positive control on the instrument itself: a stub that does not
      // actually fail the way we think would make this whole arm vacuous.
      const probe = spawnSync('diff', ['a', 'b'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` },
      })
      expect(probe.status).toBe(2)
      expect(probe.stdout ?? '').toBe('')

      const r = runFixtureGate(fx, { stubDir: dir })
      expect(r.out).toContain('RESULT         INCONCLUSIVE')
      expect(r.out).toContain('the set comparison itself failed')
      expect(r.status).not.toBe(0)
      // The specific false claim H1 produced: a `checked` count whose own caption
      // says it is set only once the two derivations were compared. If the
      // comparison did not run, this must not be a number.
      expect(r.out).not.toMatch(/checked\s+\d+/)
      // And it must not report the outcome it could not establish.
      expect(r.out).not.toContain('VERDICT        PASS')
    })

    it('when the ANSI/NUL strip fails, the gate is INCONCLUSIVE and keeps the diagnostic', () => {
      const fx = fixture()
      const dir = scratchDir('perl')
      makeStub(dir, 'perl', '#!/bin/sh\nexit 13\n')
      const r = runFixtureGate(fx, { stubDir: dir })
      expect(r.out).toContain('RESULT         INCONCLUSIVE')
      expect(r.out).toContain('exit 13')
      expect(r.status).not.toBe(0)
      expect(r.out).not.toContain('VERDICT        PASS')
      // M3: the next-action must not point at an mktemp path the EXIT trap has
      // already removed. The content is dumped inline instead.
      expect(r.out).toContain('first 20 lines of the raw tsc output')
    })

    it('when perl strips PARTIAL output then exits non-zero, the gate is INCONCLUSIVE, never FAIL', () => {
      const fx = fixture()
      // A perl that wrote usable output and then failed must not be trusted: a
      // check that treats the failure as fatal only when the output is empty would
      // read the partial output as a verdict (here, FAIL for the planted error).
      const name = `zz-smi6975-perlpartial-${process.pid}.ts`
      const dir = scratchDir('perl-partial')
      makeStub(dir, 'perl', '#!/bin/sh\n/usr/bin/perl "$@"\nexit 13\n')
      // Known-positive on the stub: it really emits output AND exits 13.
      const probe = spawnSync(join(dir, 'perl'), ['-e', 'print "partial"'], { encoding: 'utf8' })
      expect(probe.stdout).toBe('partial')
      expect(probe.status).toBe(13)
      const file = plant(fx.root, plantRel(name), "export const planted: number = 'not a number'\n")
      try {
        const r = runFixtureGate(fx, { stubDir: dir })
        expect(r.out, 'RESULT').toContain('RESULT         INCONCLUSIVE')
        expect(r.out, 'cause').toContain('exit 13')
        expect(r.out, 'next').toMatch(/^ {2}next: \S/m)
        expect(r.out, 'not a pass').not.toContain('VERDICT        PASS')
        expect(r.out, 'not a fail').not.toContain('VERDICT        FAIL')
        expect(r.status, 'exit').not.toBe(0)
      } finally {
        rmSync(file, { force: true })
      }
      expect(existsSync(file)).toBe(false)
    })

    it(
      'an unclassified extension under scripts/ is INCONCLUSIVE and names the file',
      () => {
        const fx = fixture()
        // The inventory classifies every file against a closed table. Anything it
        // does not recognise must stop the gate rather than be silently dropped
        // from one of the two derivations — which is how they could agree on a
        // number while both omitting the same category.
        //
        // Two extensions, two claims: `.probeext` is an arbitrary unknown; `.js` is
        // the one the helper's comment singles out as deliberately NOT pre-classified
        // (0 exist today), so a future edit adding it to the excluded-JS set would
        // otherwise turn it into a silent exclusion.
        const planted: string[] = []
        try {
          for (const ext of ['.probeext', '.js']) {
            const name = `zz-smi6975-probe-${process.pid}${ext}`
            const file = absPlant(fx.root, name)
            planted.push(file)
            writeFileSync(file, '# planted by typecheck-scripts-gate.test.ts\n')
            const r = runFixtureGate(fx)
            expect(r.out, `${ext}: RESULT`).toContain('RESULT         INCONCLUSIVE')
            expect(r.out, `${ext}: cause`).toContain('extension this gate does not classify')
            expect(r.out, `${ext}: names the file`).toContain(name)
            expect(r.status, `${ext}: exit`).not.toBe(0)
            expect(r.out, `${ext}: verdict`).not.toContain('VERDICT        PASS')
            rmSync(file, { force: true })
          }
        } finally {
          for (const f of planted) rmSync(f, { force: true })
        }
        // Prove the planted files were the cause and the tree is clean again —
        // otherwise a leaked probe file would break this gate for every later run.
        for (const f of planted) expect(existsSync(f)).toBe(false)
        const after = runFixtureGate(fx)
        expect(after.status).toBe(0)
      },
      gateBudget(3)
    )

    it('an extensionless file and a .TS file under scripts/ are each INCONCLUSIVE and named', () => {
      const fx = fixture()
      // Run one at a time: with both planted, the .TS file alone would make the
      // run INCONCLUSIVE and hide an inventory that skips extensionless files.
      const cases = [`zz-smi6975-noext-${process.pid}`, `zz-smi6975-upper-${process.pid}.TS`]
      const planted: string[] = []
      try {
        for (const name of cases) {
          const file = plant(
            fx.root,
            plantRel(name),
            '# planted by typecheck-scripts-gate.test.ts\n'
          )
          planted.push(file)
          const r = runFixtureGate(fx)
          expect(r.out, `${name}: RESULT`).toContain('RESULT         INCONCLUSIVE')
          expect(r.out, `${name}: cause`).toContain('extension this gate does not classify')
          const listed = r.out.slice(r.out.indexOf('--- unclassified ---'))
          expect(listed, `${name}: listed as unclassified`).toContain(plantRel(name))
          expect(r.out, `${name}: next`).toMatch(/^ {2}next: \S/m)
          expect(r.status, `${name}: exit`).not.toBe(0)
          expect(r.out, `${name}: verdict`).not.toContain('VERDICT        PASS')
          rmSync(file, { force: true })
        }
      } finally {
        for (const f of planted) rmSync(f, { force: true })
      }
      for (const f of planted) expect(existsSync(f)).toBe(false)
    })

    it(
      'behavioural: every arm the harness can drive RENDERS a non-empty next: line',
      () => {
        const fx = fixture()
        // The static test (live block) reads source; this one reads what was printed. An
        // assignment that expands empty passes the former and fails this. Arms are
        // driven by stubbing the one tool each depends on, with a stub that execs
        // the real binary for every other call so only the targeted call fails.
        //
        // NOT driven here (each needs the compiler, the filesystem or mktemp itself
        // broken rather than one pipeline stage): tsc missing/unrecognised, config
        // missing/unreadable, mktemp failure, find-over-scripts failure, the
        // --showConfig node-parse arm, the zero-roots arm (unreachable on this tsc),
        // the Found-line extraction/shape arms, the by-file pipeline stage arms, the
        // status-vs-output contract arms, and the attribution-mismatch arm. Those
        // stay covered by the static test only.
        const arms: Array<{ name: string; tool: string; body: string; cause: string }> = [
          {
            name: 'diff',
            tool: 'diff',
            body: '#!/bin/sh\nexit 2\n',
            cause: 'the set comparison itself failed',
          },
          {
            name: 'perl',
            tool: 'perl',
            body: '#!/bin/sh\nexit 13\n',
            cause: 'the ANSI/NUL-strip (perl) failed',
          },
          {
            name: 'global-grep',
            tool: 'grep',
            body: `#!/bin/sh\ncase "$*" in *'^error TS'*) exit 2 ;; esac\nexec ${realTool('grep')} "$@"\n`,
            cause: 'the global-diagnostic-shape grep failed',
          },
          {
            name: 'tests-find',
            tool: 'find',
            body: `#!/bin/sh\n[ "$1" = scripts/tests ] && exit 2\nexec ${realTool('find')} "$@"\n`,
            cause: 'find over scripts/tests failed',
          },
          {
            name: 'inventory-sort',
            tool: 'sort',
            body: '#!/bin/sh\ncat >/dev/null\nexit 2\n',
            cause: 'sort of the scripts/ file inventory failed',
          },
        ]
        for (const a of arms) {
          const dir = scratchDir(`next-${a.name}`)
          makeStub(dir, a.tool, a.body)
          const r = runFixtureGate(fx, { stubDir: dir })
          // Failure clause first: if the arm did not fire, the next: assertion below
          // would be about a different arm entirely.
          expect(r.out, `${a.name}: RESULT`).toContain('RESULT         INCONCLUSIVE')
          expect(r.out, `${a.name}: cause`).toContain(a.cause)
          expect(r.status, `${a.name}: exit`).not.toBe(0)
          expect(r.out, `${a.name}: next line`).toMatch(/^ {2}next: \S/m)
        }
        // And an arm driven by a real input rather than a stub.
        const file = absPlant(fx.root, `zz-smi6975-next-${process.pid}.probeext`)
        try {
          writeFileSync(file, 'x\n')
          const r = runFixtureGate(fx)
          expect(r.out, 'unclassified ext: RESULT').toContain('RESULT         INCONCLUSIVE')
          expect(r.out, 'unclassified ext: next line').toMatch(/^ {2}next: \S/m)
        } finally {
          rmSync(file, { force: true })
        }
        expect(existsSync(file)).toBe(false)

        // And the missing-config arm, driven by moving the fixture's config aside.
        const cfg = join(fx.root, 'tsconfig.scripts.json')
        const aside = join(fx.root, CONFIG_ASIDE)
        try {
          renameSync(cfg, aside)
          const r = runFixtureGate(fx)
          expect(r.out, 'missing config: RESULT').toContain('RESULT         INCONCLUSIVE')
          expect(r.out, 'missing config: cause').toContain('missing tsconfig.scripts.json')
          expect(r.out, 'missing config: next line').toMatch(/^ {2}next: \S/m)
        } finally {
          if (existsSync(aside)) renameSync(aside, cfg)
        }
        expect(existsSync(cfg), 'config restored').toBe(true)
        expect(existsSync(aside), 'aside copy gone').toBe(false)
      },
      gateBudget(7)
    )

    it('scope regression: a SWAPPED root set with the SAME total is INCONCLUSIVE, never PASS', () => {
      const fx = fixture()
      // "Wrong scope, right total". The three variants above change the COUNT, so
      // a gate that compared counts would still pass them for the wrong reason.
      // This one keeps the count equal: drop one discovered file from the
      // compilation (exclude) and add one non-discovered file (files[] ignores
      // `exclude`). Only a SET comparison can see it.
      const configPath = join(fx.root, 'tsconfig.scripts.json')
      const original = readFileSync(configPath)
      const text = original.toString('utf8')
      const dropped = readdirSync(join(fx.root, 'scripts', 'lib')).find(
        (f) => f.endsWith('.ts') && !f.endsWith('.d.ts')
      )
      expect(dropped, 'no scripts/lib/*.ts to drop').toBeDefined()
      const added = 'scripts/tests/ci/typecheck-scripts-gate.test.ts'
      expect(existsSync(join(fx.root, added)), 'swap-in file must exist').toBe(true)
      expect(text.includes('"exclude": ['), 'exclude array not found').toBe(true)
      try {
        writeFileSync(
          configPath,
          text
            .replace('"exclude": [', `"exclude": [\n    "scripts/lib/${dropped}",`)
            .replace('"include":', `"files": ["${added}"],\n  "include":`)
        )
        const r = runFixtureGate(fx)
        const discovered = /discovered\s+(\d+)/.exec(r.out)?.[1]
        const roots = /compiler roots\s+(\d+)/.exec(r.out)?.[1]
        // Known-positive on the premise: the totals really are equal, so only the
        // membership differs. Otherwise this would be the narrowed variant again.
        expect(discovered, 'discovered count printed').toBeDefined()
        expect(roots, 'compiler roots count printed').toBe(discovered)
        expect(r.out, 'RESULT').toContain('RESULT         INCONCLUSIVE')
        expect(r.out, 'cause').toContain('disagree -- scope could not be validated')
        expect(r.out, 'names the dropped file').toContain(`scripts/lib/${dropped}`)
        expect(r.out, 'names the swapped-in file').toContain(added)
        expect(r.status, 'exit').not.toBe(0)
        expect(r.out, 'verdict').not.toContain('VERDICT        PASS')
        expect(r.out, 'checked').not.toMatch(/checked\s+\d+/)
      } finally {
        writeFileSync(configPath, original)
      }
      expect(readFileSync(configPath).equals(original)).toBe(true)
      expect(runFixtureGate(fx).status).toBe(0)
    })

    it('an ordinary type error is EVALUATED and FAIL, names the file, and is not INCONCLUSIVE', () => {
      const fx = fixture()
      // The permanent form of the plan's Step 4. Every other test here exercises
      // an instrument failure; nothing else proves the gate still does its actual
      // job. A gate that routed every non-zero compile to a generic
      // "global failure" arm would pass the clean control and the unreadable-file
      // test, and never say what was wrong with the code.
      const name = `zz-smi6975-typeerr-${process.pid}.ts`
      const file = absPlant(fx.root, name)
      try {
        writeFileSync(file, "export const planted: number = 'not a number'\n")
        const r = runFixtureGate(fx)
        // Failure clause first: INCONCLUSIVE would mean the gate could not say.
        expect(r.out, 'RESULT').not.toContain('RESULT         INCONCLUSIVE')
        expect(r.out, 'RESULT').toContain('RESULT         EVALUATED')
        expect(r.out, 'VERDICT').toContain('VERDICT        FAIL')
        expect(r.out, 'VERDICT').not.toContain('VERDICT        PASS')
        expect(r.status, 'exit').toBe(1)
        // Properties, not the rendered format: the planted file is named in the
        // by-file output, and the two derivations agree with each other.
        expect(r.out, 'names the file').toContain(plantRel(name))
        const m = /(\d+) total \/ (\d+) attributed/.exec(r.out)
        expect(m, 'reconciliation line present').not.toBeNull()
        expect((m as RegExpExecArray)[1], 'total == attributed').toBe((m as RegExpExecArray)[2])
        expect(Number((m as RegExpExecArray)[1]), 'planted error counted').toBeGreaterThan(0)
      } finally {
        rmSync(file, { force: true })
      }
      expect(existsSync(file)).toBe(false)
      expect(runFixtureGate(fx).status).toBe(0)
    })

    it(
      'a compiler that hangs is INCONCLUSIVE (timeout), never PASS and never a hang',
      () => {
        const fx = fixture()
        // The gate bounds the full compile with a perl alarm (stock macOS has no
        // `timeout`). The shim answers --version/--showConfig like the real tsc and
        // hangs only on the full compile, so every earlier precondition passes and
        // the only thing under test is the timeout arm.
        const dir = scratchDir('hang')
        const real = join(fx.root, 'node_modules', '.bin', 'tsc')
        makeStub(
          dir,
          'tsc-hang',
          `#!/bin/sh\ncase "$*" in *--pretty*) exec sleep 600 ;; esac\nexec ${real} "$@"\n`
        )
        const t0 = Date.now()
        const r = runFixtureGate(fx, {
          extraEnv: {
            SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: join(dir, 'tsc-hang'),
            SKILLSMITH_TYPECHECK_SCRIPTS_TIMEOUT_SECS: '2',
          },
        })
        const elapsed = Date.now() - t0
        expect(r.out, 'RESULT').toContain('RESULT         INCONCLUSIVE')
        expect(r.out, 'cause').toMatch(/did not finish within 2s/)
        expect(r.out, 'next').toMatch(/^ {2}next: \S/m)
        expect(r.out, 'not a pass').not.toContain('VERDICT        PASS')
        expect(r.status, 'exit').not.toBe(0)
        // The alarm, not the harness's own 120s budget, ended it.
        expect(elapsed, 'bounded').toBeLessThan(60_000)
        // A bad budget value is refused rather than silently disabling the bound.
        // 4294967296 and the 20-digit value pass a naive ^[1-9][0-9]*$ check but
        // wrap (or are rejected) inside perl's alarm(), which would arm no alarm at
        // all; 86401 is the first value past the documented maximum.
        // The rest are values a lenient pattern would accept: surrounding space, a
        // trailing newline, a sign, a leading zero, and a non-ASCII digit. An EMPTY
        // value is deliberately absent: the gate reads it with `:-600`, so it is the
        // unset case and runs with the default budget rather than being refused.
        const badValues = [
          '0',
          '4294967296',
          '12345678901234567890',
          '86401',
          ' 5',
          '5 ',
          '5\n',
          '+5',
          '05',
          '\u0665',
        ]
        for (const [idx, v] of badValues.entries()) {
          const marker = join(dir, `invoked-${idx}`)
          makeStub(dir, `tsc-mark-${idx}`, markingStub(marker, real))
          const bad = runFixtureGate(fx, {
            extraEnv: {
              SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: join(dir, `tsc-mark-${idx}`),
              SKILLSMITH_TYPECHECK_SCRIPTS_TIMEOUT_SECS: v,
            },
          })
          const label = JSON.stringify(v)
          expect(bad.out, `${label}: RESULT`).toContain('RESULT         INCONCLUSIVE')
          expect(bad.out, `${label}: cause`).toContain('1..86400')
          expect(bad.out, `${label}: next`).toMatch(/^ {2}next: \S/m)
          expect(bad.status, `${label}: exit`).not.toBe(0)
          // The refusal came before any compiler call, not after a run it ignored.
          expect(existsSync(marker), `${label}: compiler never invoked`).toBe(false)
        }
      },
      gateBudget(11)
    )

    it(
      'a compiler that hangs is still INCONCLUSIVE when the parent ignores or blocks SIGALRM',
      () => {
        const fx = fixture()
        // An inherited SIG_IGN for ALRM, or an inherited blocked mask, survives
        // exec, and perl's alarm() then cannot kill the command: the bound is
        // silently lost. run_bounded resets the disposition and unblocks the
        // signal before arming. Each wrapper execs the gate with that state
        // inherited, as any parent could pass it.
        const dir = scratchDir('hang-alrm-inherited')
        const real = join(fx.root, 'node_modules', '.bin', 'tsc')
        makeStub(
          dir,
          'tsc-hang',
          `#!/bin/sh\ncase "$*" in *--pretty*) exec sleep 600 ;; esac\nexec ${real} "$@"\n`
        )
        // Fixed launch modes in the fixture library build each wrapper and put the
        // verified fixture gate path in the slot it execs; no test code builds an argv.
        const wrappers = ['ignored', 'blocked'] as const
        for (const label of wrappers) {
          const t0 = Date.now()
          // runFixtureGate throws on a signal-terminated run, so a status of
          // null can never be read here as either outcome.
          const r = runFixtureGate(fx, {
            launch: label,
            extraEnv: {
              VITEST: 'true',
              SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: join(dir, 'tsc-hang'),
              SKILLSMITH_TYPECHECK_SCRIPTS_TIMEOUT_SECS: '2',
            },
          })
          const out = r.out
          expect(r.status, `${label}: exit`).toBe(1)
          expect(out, `${label}: RESULT`).toContain('RESULT         INCONCLUSIVE')
          expect(out, `${label}: cause`).toMatch(/did not finish within 2s/)
          expect(out, `${label}: not a pass`).not.toContain('VERDICT        PASS')
          expect(Date.now() - t0, `${label}: bounded by the alarm`).toBeLessThan(30_000)
        }
        // Exact, not merely within budget: an uncounted spawn must not hide here.
        expect(gateRunsSoFar(), 'every wrapper ran the gate through spawnGate').toBe(
          wrappers.length
        )
      },
      gateBudget(2)
    )

    it('a compiler that hangs on --version or --showConfig is INCONCLUSIVE, within the bound', () => {
      const fx = fixture()
      // Only the full compile used to be bounded; these two calls ran unbounded.
      const dir = scratchDir('hang-pre')
      const real = join(fx.root, 'node_modules', '.bin', 'tsc')
      for (const call of ['--version', '--showConfig']) {
        makeStub(
          dir,
          `tsc-hang${call}`,
          `#!/bin/sh\ncase "$*" in *${call}*) exec sleep 600 ;; esac\nexec ${real} "$@"\n`
        )
        const t0 = Date.now()
        const r = runFixtureGate(fx, {
          extraEnv: {
            SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: join(dir, `tsc-hang${call}`),
            SKILLSMITH_TYPECHECK_SCRIPTS_TIMEOUT_SECS: '2',
          },
        })
        expect(r.out, `${call}: RESULT`).toContain('RESULT         INCONCLUSIVE')
        expect(r.out, `${call}: cause names the call`).toContain(
          `tsc ${call} did not finish within 2s`
        )
        expect(r.out, `${call}: next`).toMatch(/^ {2}next: \S/m)
        expect(r.out, `${call}: not a pass`).not.toContain('VERDICT        PASS')
        expect(r.status, `${call}: exit`).not.toBe(0)
        expect(Date.now() - t0, `${call}: bounded`).toBeLessThan(60_000)
      }
    })

    it('an unreadable compiled-file list is an instrument failure, not every file reported missing', () => {
      const fx = fixture()
      // If tsc's --listFiles paths share no prefix with the compiler's own
      // working directory, nothing under scripts/ is extracted. That must read
      // as "the list could not be read", not as N files tsc skipped.
      const dir = scratchDir('listfiles-empty')
      const real = join(fx.root, 'node_modules', '.bin', 'tsc')
      makeStub(
        dir,
        'tsc-nolist',
        `#!/bin/sh\ncase "$*" in *--pretty*) exit 0 ;; esac\nexec ${real} "$@"\n`
      )
      const r = runFixtureGate(fx, {
        extraEnv: { SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: join(dir, 'tsc-nolist') },
      })
      expect(r.out, 'RESULT').toContain('RESULT         INCONCLUSIVE')
      expect(r.out, 'cause').toContain('tsc --listFiles named no file under')
      expect(r.out, 'not misreported as skipped files').not.toContain('did not read')
      expect(r.out, 'next').toMatch(/^ {2}next: \S/m)
      expect(r.status, 'exit').not.toBe(0)
    })

    it("the operator's raw tail keeps tsc's own lines visible past --listFiles' absolute paths", () => {
      const fx = fixture()
      // --listFiles prints one absolute path per program file. Without filtering
      // them out, the 20-line tail shown on a shape failure is all paths and the
      // line that explains the failure is hidden.
      const dir = scratchDir('tail-listfiles')
      const real = join(fx.root, 'node_modules', '.bin', 'tsc')
      const marker = `TAIL-MARKER-${process.pid}`
      // The gate deletes its raw compiler output on exit and the tail it prints
      // has the absolute lines removed, so the printed output alone cannot show
      // the filter worked. The stub keeps its own copy of the program list here.
      const listCopy = join(dir, 'listfiles-raw.txt')
      // The compile call prints the marker, then the REAL program list (so the
      // compiled-roots check passes), then exits 2 with no 'Found' summary.
      makeStub(
        dir,
        'tsc-tail',
        `#!/bin/sh\ncase "$*" in *--pretty*) echo '${marker}'; ${real} -p tsconfig.scripts.json --listFilesOnly >'${listCopy}'; cat '${listCopy}'; exit 2 ;; esac\nexec ${real} "$@"\n`
      )
      const r = runFixtureGate(fx, {
        extraEnv: { SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: join(dir, 'tsc-tail') },
      })
      expect(r.out, 'RESULT').toContain('RESULT         INCONCLUSIVE')
      expect(r.out, 'cause').toContain("no parseable 'Found' total")
      expect(r.out, 'tail section printed').toContain('--- raw tail ---')
      const tail = r.out.split('--- raw tail ---')[1] ?? ''
      const tailLines = tail.split('\n')
      // Known-positive on the premise: the compiler really did print absolute
      // paths, so there was something for the filter to remove.
      const absolute = readFileSync(listCopy, 'utf8')
        .split('\n')
        .filter((l) => l.startsWith('/'))
      expect(absolute.length, 'the program list held absolute paths').toBeGreaterThan(0)
      expect(
        absolute.filter((l) => tailLines.includes(l)),
        'no absolute program path reached the printed tail'
      ).toEqual([])
      expect(tailLines, 'marker visible in the tail').toContain(marker)
      expect(tail, 'absolute program paths filtered from the tail').not.toMatch(/^\//m)
    })

    it('a compiler killed by a signal, or exiting 127, is INCONCLUSIVE with a named cause', () => {
      const fx = fixture()
      // --version and --showConfig pass through to the real tsc so only the full
      // compile (the --pretty call) misbehaves. A stub that exits 127 stands in
      // for "could not exec": a real exec failure on the compile call alone is
      // not reachable through the seam, because --version already exec'd the same
      // binary. The arm keys on the status, so the stub exercises it honestly.
      const dir = scratchDir('compile-status')
      const real = join(fx.root, 'node_modules', '.bin', 'tsc')
      const arms = [
        {
          name: 'kill9',
          act: 'kill -9 $$',
          cause: 'tsc was killed by a signal (exit 137 = 128+9)',
        },
        {
          name: 'exit127',
          act: 'exit 127',
          cause: 'could not exec tsc via /usr/bin/perl (exit 127)',
        },
      ]
      for (const a of arms) {
        makeStub(
          dir,
          `tsc-${a.name}`,
          `#!/bin/sh\ncase "$*" in *--pretty*) ${a.act} ;; esac\nexec ${real} "$@"\n`
        )
        const r = runFixtureGate(fx, {
          extraEnv: {
            SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: join(dir, `tsc-${a.name}`),
          },
        })
        expect(r.out, `${a.name}: RESULT`).toContain('RESULT         INCONCLUSIVE')
        expect(r.out, `${a.name}: cause`).toContain(a.cause)
        expect(r.out, `${a.name}: next`).toMatch(/^ {2}next: \S/m)
        expect(r.status, `${a.name}: exit`).not.toBe(0)
      }
    })

    it(
      'the tsc test seam is ignored outside vitest and printed when honoured',
      () => {
        const fx = fixture()
        const dir = scratchDir('seam')
        const real = join(fx.root, 'node_modules', '.bin', 'tsc')
        const marker = join(dir, 'invoked')
        makeStub(dir, 'tsc-seam', markingStub(marker, real))
        const stub = join(dir, 'tsc-seam')

        // VITEST unset in the child: the seam is ignored, the REAL tsc runs.
        const ignored = runFixtureGate(fx, {
          extraEnv: { SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: stub },
          unsetEnv: ['VITEST'],
        })
        expect(ignored.out, 'ignored line').toMatch(
          /SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST ignored: it is honoured only under vitest/
        )
        expect(existsSync(marker), 'stub never invoked').toBe(false)
        expect(ignored.out, 'no substitution printed').not.toContain('SUBSTITUTED')
        expect(ignored.out, 'real tsc ran').toMatch(/^ {2}tsc {12}Version \d+\.\d+\.\d+/m)
        expect(ignored.out, 'evaluated').toContain('RESULT         EVALUATED')

        // VITEST=true: honoured, and the substitution is visible in the output.
        const honoured = runFixtureGate(fx, {
          extraEnv: {
            VITEST: 'true',
            SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: stub,
          },
        })
        expect(existsSync(marker), 'stub invoked').toBe(true)
        expect(honoured.out, 'substitution printed').toContain(`tsc binary     ${stub}`)
        expect(honoured.out, 'substitution flagged').toContain('SUBSTITUTED')
        expect(honoured.out, 'no ignored line').not.toContain('ignored: it is honoured only')

        // Only the exact string 'true' honours it: a falsy-looking or merely
        // non-empty VITEST must not switch a stub compiler into a PASS.
        for (const v of ['false', '1']) {
          rmSync(marker, { force: true })
          const r = runFixtureGate(fx, {
            extraEnv: { VITEST: v, SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: stub },
          })
          expect(r.out, `VITEST=${v}: ignored line`).toMatch(
            /SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST ignored: it is honoured only under vitest/
          )
          expect(existsSync(marker), `VITEST=${v}: stub never invoked`).toBe(false)
          expect(r.out, `VITEST=${v}: no substitution`).not.toContain('SUBSTITUTED')
        }
      },
      gateBudget(4)
    )

    it(
      'scope regression: an emptied, non-matching, or narrowed include is INCONCLUSIVE, never PASS',
      () => {
        const fx = fixture()
        // Plan Step 5. Step 4 (a planted type error) tests the code; this tests the
        // INSTRUMENT -- an `include` that reads fewer files than intended reports
        // no errors, which is indistinguishable from a clean tree.
        //
        // Measured on tsc 5.9.3: an empty or non-matching `include` never reaches
        // the "zero roots" arm, because `tsc --showConfig` itself exits 1 with
        // TS18003 first. A NARROWED include is the only variant that reaches the
        // set-comparison arm, so it is the one that proves reconciliation works.
        const configPath = join(fx.root, 'tsconfig.scripts.json')
        const original = readFileSync(configPath)
        const includeRe = /"include":\s*\[[^\]]*\]/
        expect(includeRe.test(original.toString('utf8')), 'include array not found').toBe(true)
        const variants: Array<{ name: string; include: string; cause: string }> = [
          { name: 'emptied', include: '[]', cause: 'tsc --showConfig failed' },
          {
            name: 'non-matching',
            include: '["zz-nomatch/**/*.ts"]',
            cause: 'tsc --showConfig failed',
          },
          {
            name: 'narrowed',
            include: '["scripts/lib/**/*.ts"]',
            cause: 'disagree -- scope could not be validated',
          },
        ]
        try {
          for (const v of variants) {
            writeFileSync(
              configPath,
              original.toString('utf8').replace(includeRe, `"include": ${v.include}`)
            )
            const r = runFixtureGate(fx)
            expect(r.out, `${v.name}: RESULT`).toContain('RESULT         INCONCLUSIVE')
            expect(r.out, `${v.name}: cause`).toContain(v.cause)
            expect(r.status, `${v.name}: exit`).not.toBe(0)
            expect(r.out, `${v.name}: verdict`).not.toContain('VERDICT        PASS')
            // `checked` is documented as set only once the two derivations agree.
            expect(r.out, `${v.name}: checked`).not.toMatch(/checked\s+\d+/)
          }
        } finally {
          writeFileSync(configPath, original)
        }
        // Restored byte-for-byte, and the gate is green again.
        expect(readFileSync(configPath).equals(original)).toBe(true)
        expect(runFixtureGate(fx).status).toBe(0)
      },
      gateBudget(4)
    )

    // chmod 000 only denies a non-root reader. Under root (some containers) the
    // file stays readable, so the premise is false there and the test would
    // assert about nothing -- skipped by capability, with the probe below proving
    // the premise on every run where it does execute.
    it.skipIf(process.getuid?.() === 0)(
      'an unreadable .ts under scripts/ is INCONCLUSIVE (tsc cannot read it), never PASS',
      () => {
        const fx = fixture()
        const file = absPlant(fx.root, `zz-smi6975-unreadable-${process.pid}.ts`)
        try {
          writeFileSync(file, 'export const a: number = 1\n')
          chmodSync(file, 0o000)
          // Known-positive on the premise: the file really is unreadable here.
          expect(() => readFileSync(file)).toThrow()
          const r = runFixtureGate(fx)
          expect(r.out).toContain('RESULT         INCONCLUSIVE')
          expect(r.out).toContain('module-resolution or global configuration failure')
          expect(r.status).not.toBe(0)
          expect(r.out).not.toContain('VERDICT        PASS')
        } finally {
          chmodSync(file, 0o644)
          rmSync(file, { force: true })
        }
        expect(existsSync(file)).toBe(false)
        expect(runFixtureGate(fx).status).toBe(0)
      }
    )

    it(
      'depth: a valid file and a type error 4+ levels under scripts/ are PASS-in-scope and FAIL',
      () => {
        const fx = fixture()
        // An include of depth-limited globs (scripts/*/*/*.ts ...) agrees with an
        // equally shallow inventory and never sees a deeper file.
        const top = plantRel(`zz-smi6975-deep-${process.pid}`)
        const deep = `${top}/d1/d2/d3/d4`
        try {
          const base = /discovered\s+(\d+)/.exec(runFixtureGate(fx).out)?.[1]
          expect(base, 'baseline discovered count').toBeDefined()
          plant(fx.root, `${deep}/ok.ts`, 'export const ok: number = 1\n')
          const ok = runFixtureGate(fx)
          expect(ok.out, 'valid: RESULT').toContain('RESULT         EVALUATED')
          expect(ok.out, 'valid: VERDICT').toContain('VERDICT        PASS')
          expect(ok.status, 'valid: exit').toBe(0)
          expect(Number(/discovered\s+(\d+)/.exec(ok.out)?.[1]), 'valid: file is in scope').toBe(
            Number(base) + 1
          )
          expect(/compiler roots\s+(\d+)/.exec(ok.out)?.[1], 'valid: tsc roots agree').toBe(
            String(Number(base) + 1)
          )
          rmSync(join(fx.root, `${deep}/ok.ts`), { force: true })

          plant(fx.root, `${deep}/bad.ts`, "export const bad: number = 'not a number'\n")
          const bad = runFixtureGate(fx)
          expect(bad.out, 'error: RESULT').toContain('RESULT         EVALUATED')
          expect(bad.out, 'error: VERDICT').toContain('VERDICT        FAIL')
          expect(bad.out, 'error: names the file').toContain(`${deep}/bad.ts`)
          expect(bad.status, 'error: exit').toBe(1)
        } finally {
          rmSync(join(fx.root, top), { recursive: true, force: true })
        }
        expect(existsSync(join(fx.root, top))).toBe(false)
      },
      gateBudget(3)
    )

    it('a path containing ":" is attributed: EVALUATED/FAIL naming the file, not a false INCONCLUSIVE', () => {
      const fx = fixture()
      // A `[^:]*` path in the attribution pattern cannot span the colon, so the
      // header goes uncounted and REPORTED (1) disagrees with ATTRIB (0).
      const name = `zz-smi6975-a:b-${process.pid}.ts`
      const file = plant(fx.root, plantRel(name), "export const planted: number = 'not a number'\n")
      try {
        const r = runFixtureGate(fx)
        expect(r.out, 'RESULT').not.toContain('RESULT         INCONCLUSIVE')
        expect(r.out, 'RESULT').toContain('RESULT         EVALUATED')
        expect(r.out, 'VERDICT').toContain('VERDICT        FAIL')
        expect(r.out, 'no mismatch').not.toContain('[MISMATCH]')
        expect(r.out, 'names the whole path').toContain(plantRel(name))
        expect(r.status, 'exit').toBe(1)
      } finally {
        rmSync(file, { force: true })
      }
      expect(existsSync(file)).toBe(false)
    })

    it('a code-frame line that looks like a diagnostic is not counted as one', () => {
      const fx = fixture()
      // --pretty echoes the offending source line under each diagnostic,
      // prefixed by its line number. A source line containing text shaped like
      // `x:1:2 - error TS1:` must not be counted as a second diagnostic.
      const name = `zz-smi6975-frame-${process.pid}.ts`
      const file = plant(
        fx.root,
        plantRel(name),
        "export const planted: number = 'x:1:2 - error TS1: looks like a diagnostic'\n"
      )
      try {
        const r = runFixtureGate(fx)
        expect(r.out, 'one diagnostic, counted once').toMatch(/\b1 total \/ 1 attributed\b/)
        expect(r.out, 'no mismatch').not.toContain('[MISMATCH]')
        expect(r.out, 'RESULT').toContain('RESULT         EVALUATED')
        expect(r.out, 'VERDICT').toContain('VERDICT        FAIL')
        expect(r.status, 'exit').toBe(1)
      } finally {
        rmSync(file, { force: true })
      }
      expect(existsSync(file)).toBe(false)
    })

    it('a compiler that forks a survivor cannot hold the gate past its budget (no pipe on the compile)', () => {
      const fx = fixture()
      // The full compile's output goes to a file. Through a pipe (`| tee`), a
      // surviving child keeps the write end open after the alarm kills the
      // compiler, and the gate waits for it: here 40s instead of ~2s.
      const dir = scratchDir('fork')
      const real = join(fx.root, 'node_modules', '.bin', 'tsc')
      makeStub(
        dir,
        'tsc-fork',
        `#!/bin/sh\ncase "$*" in *--pretty*) sleep 40 & sleep 40; exit 0 ;; esac\nexec ${real} "$@"\n`
      )
      const t0 = Date.now()
      const r = runFixtureGate(fx, {
        extraEnv: {
          SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: join(dir, 'tsc-fork'),
          SKILLSMITH_TYPECHECK_SCRIPTS_TIMEOUT_SECS: '2',
        },
      })
      const elapsed = Date.now() - t0
      expect(r.out, 'RESULT').toContain('RESULT         INCONCLUSIVE')
      expect(r.out, 'cause').toMatch(/did not finish within 2s/)
      expect(r.out, 'not a pass').not.toContain('VERDICT        PASS')
      // Well under the 40s survivor, with room for a loaded host's real tsc runs.
      expect(elapsed, 'returned without waiting for the survivor').toBeLessThan(15_000)
    })

    it('a compiler that prints valid output and THEN hangs on --version or --showConfig is INCONCLUSIVE', () => {
      const fx = fixture()
      // Skipping the timeout guard whenever output is non-empty would accept these.
      const dir = scratchDir('hang-after-output')
      const real = join(fx.root, 'node_modules', '.bin', 'tsc')
      for (const [idx, call] of ['--version', '--showConfig'].entries()) {
        makeStub(
          dir,
          `tsc-late-${idx}`,
          `#!/bin/sh\ncase "$*" in *${call}*) ${real} "$@"; exec sleep 600 ;; esac\nexec ${real} "$@"\n`
        )
        const t0 = Date.now()
        const r = runFixtureGate(fx, {
          extraEnv: {
            SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: join(dir, `tsc-late-${idx}`),
            SKILLSMITH_TYPECHECK_SCRIPTS_TIMEOUT_SECS: '2',
          },
        })
        expect(r.out, `${call}: RESULT`).toContain('RESULT         INCONCLUSIVE')
        expect(r.out, `${call}: cause names the call`).toContain(
          `tsc ${call} did not finish within 2s`
        )
        expect(r.out, `${call}: next`).toMatch(/^ {2}next: \S/m)
        expect(r.out, `${call}: not a pass`).not.toContain('VERDICT        PASS')
        expect(r.status, `${call}: exit`).not.toBe(0)
        expect(Date.now() - t0, `${call}: bounded`).toBeLessThan(60_000)
      }
    })

    it('a compiler exiting 126 or 255 is INCONCLUSIVE as an unexpected status, not as a signal', () => {
      const fx = fixture()
      // 255 is not 128+127 and 126 is not a signal: only 129..192 is 128+signal.
      const dir = scratchDir('odd-status')
      const real = join(fx.root, 'node_modules', '.bin', 'tsc')
      for (const code of [126, 255]) {
        makeStub(
          dir,
          `tsc-exit${code}`,
          `#!/bin/sh\ncase "$*" in *--pretty*) exit ${code} ;; esac\nexec ${real} "$@"\n`
        )
        const r = runFixtureGate(fx, {
          extraEnv: {
            SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: join(dir, `tsc-exit${code}`),
          },
        })
        expect(r.out, `${code}: RESULT`).toContain('RESULT         INCONCLUSIVE')
        expect(r.out, `${code}: cause`).toContain(`unexpected exit status ${code}`)
        expect(r.out, `${code}: not called a signal`).not.toContain('128+')
        expect(r.out, `${code}: not called a signal`).not.toContain('killed by a signal')
        expect(r.out, `${code}: next`).toMatch(/^ {2}next: \S/m)
        expect(r.status, `${code}: exit`).not.toBe(0)
        expect(r.out, `${code}: not a pass`).not.toContain('VERDICT        PASS')
      }
    })

    it(
      'a discovered file removed between the inventory and the compile is INCONCLUSIVE',
      () => {
        const fx = fixture()
        // tsc re-expands `include` when it compiles, so a root deleted after the
        // inventory simply vanishes from the program; only the compiled-file list
        // shows it. The stub deletes the file immediately before the real compile.
        const name = `zz-smi6975-vanish-${process.pid}.ts`
        const file = absPlant(fx.root, name)
        const dir = scratchDir('vanish')
        const real = join(fx.root, 'node_modules', '.bin', 'tsc')
        makeStub(
          dir,
          'tsc-vanish',
          `#!/bin/sh\ncase "$*" in *--pretty*) rm -f '${file}' ;; esac\nexec ${real} "$@"\n`
        )
        makeStub(dir, 'tsc-keep', `#!/bin/sh\nexec ${real} "$@"\n`)
        try {
          plant(fx.root, plantRel(name), 'export const vanishing: number = 1\n')
          // Known-positive control: the same file, not deleted, is a root of an
          // EVALUATED run -- so the INCONCLUSIVE below is caused by the deletion.
          const keep = runFixtureGate(fx, {
            extraEnv: {
              SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: join(dir, 'tsc-keep'),
            },
          })
          expect(keep.out, 'control: RESULT').toContain('RESULT         EVALUATED')
          const r = runFixtureGate(fx, {
            extraEnv: {
              SKILLSMITH_TYPECHECK_SCRIPTS_TSC_TEST: join(dir, 'tsc-vanish'),
            },
          })
          expect(r.out, 'RESULT').toContain('RESULT         INCONCLUSIVE')
          expect(r.out, 'cause').toContain('tsc did not read 1 discovered file(s)')
          expect(r.out, 'names the file').toContain(plantRel(name))
          expect(r.out, 'next').toMatch(/^ {2}next: \S/m)
          expect(r.out, 'not a pass').not.toContain('VERDICT        PASS')
          expect(r.status, 'exit').not.toBe(0)
        } finally {
          rmSync(file, { force: true })
        }
        expect(existsSync(file)).toBe(false)
      },
      gateBudget(2)
    )

    it('scope regression: swapping a root for a different path with the SAME basename is INCONCLUSIVE', () => {
      const fx = fixture()
      // Same count AND same basename: only a comparison of full paths sees it. The
      // swapped-in file sits under scripts/tests/ (outside the inventory) and shares
      // its name with the root dropped from scripts/lib.
      const configPath = join(fx.root, 'tsconfig.scripts.json')
      const original = readFileSync(configPath)
      const text = original.toString('utf8')
      const dropped = readdirSync(join(fx.root, 'scripts', 'lib')).find(
        (f) => f.endsWith('.ts') && !f.endsWith('.d.ts') && !f.includes('.test.')
      )
      expect(dropped, 'no scripts/lib/*.ts to drop').toBeDefined()
      const droppedPath = `scripts/lib/${dropped}`
      const added = plantRel(`zz-smi6975-swap-${process.pid}/${dropped}`, BACKSTOP_BASE)
      expect(basename(added), 'premise: same basename').toBe(basename(droppedPath))
      expect(added, 'premise: different path').not.toBe(droppedPath)
      expect(text.includes('"exclude": ['), 'exclude array not found').toBe(true)
      const planted = plant(fx.root, added, 'export {}\n')
      try {
        writeFileSync(
          configPath,
          text
            .replace('"exclude": [', `"exclude": [\n    "${droppedPath}",`)
            .replace('"include":', `"files": ["${added}"],\n  "include":`)
        )
        const r = runFixtureGate(fx)
        const discovered = /discovered\s+(\d+)/.exec(r.out)?.[1]
        const roots = /compiler roots\s+(\d+)/.exec(r.out)?.[1]
        expect(discovered, 'discovered count printed').toBeDefined()
        expect(roots, 'premise: equal totals').toBe(discovered)
        expect(r.out, 'RESULT').toContain('RESULT         INCONCLUSIVE')
        expect(r.out, 'cause').toContain('disagree -- scope could not be validated')
        expect(r.out, 'names the dropped path').toContain(droppedPath)
        expect(r.out, 'names the swapped-in path').toContain(added)
        expect(r.status, 'exit').not.toBe(0)
        expect(r.out, 'verdict').not.toContain('VERDICT        PASS')
      } finally {
        writeFileSync(configPath, original)
        rmSync(dirname(planted), { recursive: true, force: true })
      }
      expect(readFileSync(configPath).equals(original)).toBe(true)
      expect(existsSync(planted)).toBe(false)
    })
  })
})
