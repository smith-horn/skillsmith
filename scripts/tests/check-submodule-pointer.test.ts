/**
 * SMI-6260 Wave 1 — scripts/ci/check-submodule-pointer.sh test suite.
 *
 * One case per rule (R0-R11 + R-FETCH) from the plan's binding accept/reject
 * table, using small local bare-repo git fixtures with REAL commits forming
 * real ancestor/descendant/diverged/orphaned graphs — never mocked git
 * command output. This is exactly the "SQL/graph-correctness-shaped logic"
 * CLAUDE.md's SMI-6015 lesson warns gets reviewed but never tested if
 * coverage is skipped.
 *
 * Every fixture follows the same shape: a bare "sub-remote.git" (the
 * submodule's own upstream), a "seed" working clone used to create
 * additional commits/branches on that remote, a "parent" repo (a tiny
 * stand-in for skillsmith itself) with a .gitmodules registering
 * docs/internal, and docs/internal itself as a real clone of sub-remote.git
 * inside parent — i.e. a genuinely initialized submodule checkout, not a
 * simulated one. check-submodule-pointer.sh is invoked as a real child
 * process (spawnSync) against the parent fixture, exactly as CI/pre-push
 * would invoke it.
 */

import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeFixtureEnv, makeFixtureTempDir } from './_lib/git-fixture-env.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..')
const SCRIPT = join(REPO_ROOT, 'scripts', 'ci', 'check-submodule-pointer.sh')

const FAKE_SHA_1 = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
const FAKE_SHA_2 = 'cafef00d'.repeat(5) // 40 hex chars

// ---------------------------------------------------------------------------
// Fixture plumbing
// ---------------------------------------------------------------------------

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: makeFixtureEnv() }).trim()
}

function initRepo(dir: string, branch: string): void {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', branch)
  git(dir, 'config', 'commit.gpgsign', 'false')
}

function commitFile(dir: string, relPath: string, content: string, message: string): string {
  writeFileSync(join(dir, relPath), content)
  git(dir, 'add', relPath)
  git(dir, 'commit', '-q', '-m', message)
  return git(dir, 'rev-parse', 'HEAD')
}

interface Fixture {
  root: string
  subRemoteDir: string
  seedDir: string
  parentDir: string
  mountDir: string
  branch: string
  /** The seed commit BEFORE T — a valid, resolvable ancestor of everything below. */
  base: string
  /** The submodule's upstream tip at fixture-build time. */
  T: string
}

/**
 * Build the standard fixture: a bare sub-remote with two commits on
 * `branch` (base -> T, both pushed), a "seed" working clone of it (for
 * creating further branches/commits per-test), and a "parent" repo with
 * docs/internal already a real, initialized clone of sub-remote — i.e. the
 * mount's local checkout has already fetched `base` and `T` by construction.
 */
function buildFixture(branch = 'main'): Fixture {
  const root = makeFixtureTempDir('csp-fixture')
  const subRemoteDir = join(root, 'sub-remote.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', branch, subRemoteDir], {
    env: makeFixtureEnv(),
  })

  const seedDir = join(root, 'seed')
  initRepo(seedDir, branch)
  const base = commitFile(seedDir, 'f0.txt', 'base\n', 'base commit')
  git(seedDir, 'remote', 'add', 'origin', subRemoteDir)
  git(seedDir, 'push', '-q', 'origin', branch)
  const T = commitFile(seedDir, 'f1.txt', 'tip\n', 'T commit')
  git(seedDir, 'push', '-q', 'origin', branch)

  const parentDir = join(root, 'parent')
  initRepo(parentDir, 'main')
  writeFileSync(
    join(parentDir, '.gitmodules'),
    `[submodule "docs/internal"]\n\tpath = docs/internal\n\turl = ${subRemoteDir}\n\tbranch = ${branch}\n`
  )
  git(parentDir, 'add', '.gitmodules')
  git(parentDir, 'commit', '-q', '-m', 'init (no gitlink yet)')

  const mountDir = join(parentDir, 'docs', 'internal')
  execFileSync('git', ['clone', '-q', subRemoteDir, mountDir], { env: makeFixtureEnv() })

  return { root, subRemoteDir, seedDir, parentDir, mountDir, branch, base, T }
}

/** Register `sha` as docs/internal's gitlink in a new commit on `parentDir`. */
function commitGitlink(parentDir: string, sha: string, message: string): string {
  git(parentDir, 'update-index', '--add', '--cacheinfo', `160000,${sha},docs/internal`)
  git(parentDir, 'commit', '-q', '-m', message)
  return git(parentDir, 'rev-parse', 'HEAD')
}

/** A commit touching an unrelated file only (never touches the mount — R0/R9 fixtures). */
function commitUnrelated(parentDir: string, message = 'unrelated change'): string {
  return commitFile(parentDir, `unrelated-${Date.now()}-${Math.random()}.txt`, 'x\n', message)
}

interface RunResult {
  status: number
  stdout: string
  stderr: string
}

/**
 * `envOverrides` exists for the SMI-6569 case, which must inject an absolute
 * GIT_DIR — the one thing `makeFixtureEnv()` deliberately does not set,
 * because every other test needs a clean environment.
 */
function runScript(
  parentDir: string,
  args: string[],
  envOverrides: NodeJS.ProcessEnv = {}
): RunResult {
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd: parentDir,
    encoding: 'utf8',
    env: { ...makeFixtureEnv(), ...envOverrides },
  })
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

const createdRoots: string[] = []
function track(f: Fixture): Fixture {
  createdRoots.push(f.root)
  return f
}

afterEach(() => {
  while (createdRoots.length > 0) {
    const dir = createdRoots.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// R0-R11 + R-FETCH
// ---------------------------------------------------------------------------

describe('check-submodule-pointer.sh — R0-R11 + R-FETCH', () => {
  it('R0: diff does not touch the mount -> SKIP-PASS, exit 0', () => {
    const f = track(buildFixture())
    const c1 = commitGitlink(f.parentDir, f.T, 'bump to T')
    commitUnrelated(f.parentDir)
    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('SKIP-PASS (R0)')
  })

  it('R1: S object absent after full fetch -> FAIL, exit 1 (block mode)', () => {
    const f = track(buildFixture())
    const c1 = commitGitlink(f.parentDir, f.base, 'base bump (target)')
    commitGitlink(f.parentDir, FAKE_SHA_1, 'S = never-pushed SHA')
    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('R1:')
    expect(r.stdout).toContain(FAKE_SHA_1)
    expect(r.stdout).toContain('was never pushed')
  })

  it('R2: S === T -> PASS (T-axis), exit 0', () => {
    const f = track(buildFixture())
    // target registers `base` (an ancestor of T, still resolvable) as B, so
    // this exercises R2 with B genuinely available (not entangled with R10).
    const c1 = commitGitlink(f.parentDir, f.base, 'B = base (target)')
    commitGitlink(f.parentDir, f.T, 'S = T')
    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('PASS [docs/internal]')
    expect(r.stdout).not.toMatch(/R[3-7]:/)
  })

  it('R3: S is a strict ancestor of T -> FAIL (stale), exit 1', () => {
    const f = track(buildFixture())
    const c1 = commitGitlink(f.parentDir, f.base, 'base bump (target)')
    commitGitlink(f.parentDir, f.T, 'S = T (stale once remote advances)')
    // Advance the remote AFTER the pointer was set — the script's own full
    // fetch must observe this and classify S as behind.
    commitFile(f.seedDir, 'f2.txt', 'advance\n', 'remote advances past T')
    git(f.seedDir, 'push', '-q', 'origin', f.branch)

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('R3:')
    expect(r.stdout).toContain('stale')
    expect(r.stdout).toContain('by 1 commits')
  })

  it('SMI-6569: an absolute inherited GIT_DIR does not fabricate R1 or suppress the true verdict', () => {
    // `git -C <dir>` does NOT override an absolute GIT_DIR — -C changes the
    // cwd, but GIT_DIR still wins over repo discovery, so every submodule-
    // directed call in the helpers ran against the OUTER repo instead. Git
    // exports an absolute GIT_DIR into hooks on a push FROM A LINKED
    // WORKTREE, which is this repo's default workspace, so `.husky/pre-push`
    // hit this on every run.
    //
    // The damage was in two directions at once: R1 ("was never pushed") is
    // FABRICATED for a commit that is pushed and reachable, AND because R1 is
    // a Layer-1 precondition it short-circuits Layer 2, SUPPRESSING the real
    // verdict. This fixture is the R3 case above, so the true answer is known
    // and the suppression is observable rather than merely asserted-absent.
    //
    // A relative GIT_DIR (".git") re-resolves against -C's cwd and is
    // harmless; only an absolute one redirects. Hence the absolute path here.
    const f = track(buildFixture())
    const c1 = commitGitlink(f.parentDir, f.base, 'base bump (target)')
    commitGitlink(f.parentDir, f.T, 'S = T (stale once remote advances)')
    const advanced = commitFile(f.seedDir, 'f2.txt', 'advance\n', 'remote advances past T')
    git(f.seedDir, 'push', '-q', 'origin', f.branch)

    const args = ['--mode=block', '--ref=HEAD', `--target=${c1}`]
    const clean = runScript(f.parentDir, args)

    // GIT_DIR is the var git actually exports into hooks and the one that
    // caused the reported bug. GIT_COMMON_DIR and GIT_OBJECT_DIRECTORY are
    // included because they redirect identically and survive a GIT_DIR-only
    // unset — measured, each producing exit 128 on the same `cat-file -e`
    // call under `env -u GIT_DIR -u GIT_WORK_TREE`. Git exports neither into
    // hooks, so they are a hardened class rather than a live trigger; the
    // first version of this fix unset only GIT_DIR and claimed to have closed
    // the class, which was false.
    // Real ancestry-rewriting payloads. The boundary must be the ADVANCED
    // commit (the new upstream tip), not `T`: shallow and graft files cut a
    // commit's PARENTS, so detaching `T` leaves `T -> advanced` intact and
    // changes nothing. Cutting `advanced`'s parents is what makes `T`
    // unreachable from the tip, flipping `merge-base --is-ancestor` and the
    // `rev-list --count` that R3's "behind by N" is built from.
    //
    // An earlier version of this test pointed both at /dev/null, which flips
    // `rev-parse --is-shallow-repository` to true but lists no boundary and
    // truncates nothing — it passed against the bug. Caught by removing the
    // two vars from the sanitizer and watching the test still pass.
    const shallowFile = join(f.root, 'poison-shallow')
    writeFileSync(shallowFile, `${advanced}\n`)
    const graftFile = join(f.root, 'poison-graft')
    writeFileSync(graftFile, `${advanced}\n`)

    const poisons: { name: string; value: string; why: string }[] = [
      {
        name: 'GIT_DIR',
        value: join(f.parentDir, '.git'),
        why: 'the var git actually exports into hooks; the reported bug',
      },
      {
        name: 'GIT_COMMON_DIR',
        value: join(f.parentDir, '.git'),
        why: 'redirects identically and survives a GIT_DIR-only unset (measured exit 128)',
      },
      {
        name: 'GIT_OBJECT_DIRECTORY',
        value: join(f.parentDir, '.git', 'objects'),
        why: 'same — survives a GIT_DIR-only unset',
      },
      {
        // The counterexample that broke the "outer-repo calls are safe because
        // an inherited worktree GIT_DIR already names the outer repo" claim.
        // Pointing GIT_DIR at a DIFFERENT valid repository made the outer
        // `ls-tree HEAD -- docs/internal` return EMPTY with exit 0, which
        // evaluate_mount reads as "no gitlink entry … nothing to check" and
        // reports as PASS — a wrong answer delivered as a pass.
        name: 'GIT_DIR',
        value: join(f.mountDir, '.git'),
        why: 'points at the SUBMODULE repo, poisoning the OUTER calls too',
      },
      {
        // Not a discovery variable at all — it rewrites ancestry. The file
        // must name a REAL boundary commit to bite: an empty or /dev/null
        // shallow file flips `rev-parse --is-shallow-repository` to true but
        // truncates nothing, so a test using it would pass against the bug.
        // With `T` listed as a boundary, T loses its parents, so
        // `merge-base --is-ancestor <base> <T>` flips 0 -> 1 and
        // `rev-list --count` drops — which is exactly what R3-R7 decide on.
        name: 'GIT_SHALLOW_FILE',
        value: shallowFile,
        why: 'rewrites ancestry rather than redirecting discovery',
      },
      {
        // Same class: a graft line naming a commit with no parents detaches
        // it from its history.
        name: 'GIT_GRAFT_FILE',
        value: graftFile,
        why: 'rewrites parentage, same class as GIT_SHALLOW_FILE',
      },
    ]

    for (const p of poisons) {
      const contaminated = runScript(f.parentDir, args, { [p.name]: p.value })
      assertVerdictUnchanged(`${p.name} (${p.why})`, clean, contaminated)
    }
  })

  /**
   * The SMI-6569 invariant: a git-discovery environment variable must not
   * change this check's verdict. Asserted as full stdout + exit-status
   * equality rather than by symptom name — see the caller for why naming a
   * symptom would let the test pass against the bug in this fixture.
   */
  function assertVerdictUnchanged(
    varName: string,
    clean: RunResult,
    contaminated: RunResult
  ): void {
    // The real verdict survives contamination.
    expect(contaminated.stdout, `${varName}: true verdict lost`).toContain('R3:')
    expect(contaminated.stdout, `${varName}: true verdict lost`).toContain('stale')

    // Neither contamination symptom is produced. Which one appears without
    // the fix depends on whether the OUTER repo has an `origin` remote:
    //   - production (outer repo HAS origin): the misdirected fetch succeeds
    //     against the wrong repo, so the failure surfaces later as a
    //     fabricated R1 — the reported SMI-6569 symptom.
    //   - this fixture (parent has NO origin): the misdirected fetch itself
    //     fails, so it surfaces earlier as R-FETCH.
    // Both are the same defect. Asserting only R1 here would make this test
    // pass against the bug in the fixture, which is why the invariant below
    // is the load-bearing assertion rather than either symptom name.
    expect(contaminated.stdout, `${varName}: fabricated R1`).not.toContain('R1:')
    expect(contaminated.stdout, `${varName}: fabricated R-FETCH`).not.toContain('R-FETCH:')

    // The invariant, and the strongest form of it: the variable must not
    // change the verdict at all, exit status included.
    expect(contaminated.status, `${varName}: exit status changed`).toBe(clean.status)
    expect(contaminated.stdout, `${varName}: stdout changed`).toBe(clean.stdout)
  }

  it('R4: S is a strict descendant of T and lives on a live remote branch -> PASS + warning', () => {
    const f = track(buildFixture())
    git(f.seedDir, 'checkout', '-q', '-b', 'later')
    const sDesc = commitFile(f.seedDir, 'f2.txt', 'later\n', 'S: descendant of T on a live branch')
    git(f.seedDir, 'push', '-q', 'origin', 'later')

    const c1 = commitGitlink(f.parentDir, f.base, 'B = base (target)')
    commitGitlink(f.parentDir, sDesc, 'S = descendant of T')

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('PASS-WARN (R4)')
    expect(r.stdout).toContain('live remote branch')
    // SMI-6260 review fix: a pure R4 case (no independent B-axis R7 match)
    // must emit exactly ONE result line for the mount -- R4's own verdict is
    // "PASS + warning annotation", a single line, not that line followed by
    // a second, redundant generic "PASS: ... OK relative to ..." line for
    // the same mount. Confirmed live before the fix: both lines printed.
    const resultLines = r.stdout.split('\n').filter((line) => line.includes('[docs/internal]'))
    expect(resultLines).toHaveLength(1)
  })

  it('R5: S is a strict descendant of T but contained in no remote branch -> FAIL (orphaned)', () => {
    const f = track(buildFixture())
    git(f.seedDir, 'checkout', '-q', '-b', 'throwaway')
    const orphanSha = commitFile(f.seedDir, 'f2.txt', 'orphan\n', 'S: will be orphaned')
    git(f.seedDir, 'push', '-q', 'origin', 'throwaway')
    // Prime the mount's local object store with the SHA while the branch
    // still exists remotely — mirrors the real-world SMI-5823 scenario
    // (a pointer set when the branch was live; the branch is force-pushed
    // or deleted AFTER, but the mount's own store still has the object).
    git(f.mountDir, 'fetch', 'origin', '--prune', '--quiet')
    git(f.seedDir, 'push', '-q', 'origin', '--delete', 'throwaway')

    const c1 = commitGitlink(f.parentDir, f.base, 'B = base (target)')
    commitGitlink(f.parentDir, orphanSha, 'S = now-orphaned descendant')

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('R5:')
    expect(r.stdout).toContain('orphaned tip')
    expect(r.stdout).toContain('force-pushed or deleted')
  })

  it('R6: S is neither an ancestor nor a descendant of T -> FAIL (diverged)', () => {
    const f = track(buildFixture())
    git(f.seedDir, 'checkout', '-q', '--orphan', 'diverged-root')
    execFileSync('git', ['rm', '-rf', '--quiet', '.'], { cwd: f.seedDir, env: makeFixtureEnv() })
    const divergedSha = commitFile(
      f.seedDir,
      'fz.txt',
      'diverged\n',
      'S: unrelated root, diverged from T'
    )
    git(f.seedDir, 'push', '-q', 'origin', 'diverged-root')

    const c1 = commitGitlink(f.parentDir, f.base, 'B = base (target)')
    commitGitlink(f.parentDir, divergedSha, 'S = diverged commit')

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('R6:')
    expect(r.stdout).toContain('diverged')
  })

  it('R7: S is a strict ancestor of B -> FAIL (backward regression)', () => {
    const f = track(buildFixture())
    const bSha = commitFile(f.seedDir, 'f2.txt', 'further\n', 'B: descendant of T, still on main')
    git(f.seedDir, 'push', '-q', 'origin', f.branch)

    const c1 = commitGitlink(f.parentDir, bSha, 'B = further-than-T (target)')
    commitGitlink(f.parentDir, f.T, 'S = T (strict ancestor of B)')

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('R7:')
    expect(r.stdout).toContain('backward regression')
    expect(r.stdout).toContain(bSha)
  })

  it('R8: PAT unavailable and diff touches the mount -> FAIL', () => {
    const f = track(buildFixture())
    const c1 = commitGitlink(f.parentDir, f.base, 'B = base (target)')
    commitGitlink(f.parentDir, f.T, 'S = T')
    const r = runScript(f.parentDir, [
      '--mode=block',
      '--ref=HEAD',
      `--target=${c1}`,
      '--pat-available=false',
    ])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('R8:')
    expect(r.stdout).toContain('external contributors cannot bump')
  })

  it('R9: PAT unavailable and diff does not touch the mount -> SKIP-PASS', () => {
    const f = track(buildFixture())
    const c1 = commitGitlink(f.parentDir, f.T, 'bump to T')
    commitUnrelated(f.parentDir)
    const r = runScript(f.parentDir, [
      '--mode=block',
      '--ref=HEAD',
      `--target=${c1}`,
      '--pat-available=false',
    ])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('SKIP-PASS (R9)')
  })

  it('R10: B absent from the tree entirely -> R7 not evaluated, T-axis still resolves', () => {
    const f = track(buildFixture())
    // The `init` commit inside buildFixture() has NO gitlink entry at all —
    // use it directly as the diff base so B is genuinely absent, not merely
    // unresolvable (that's R11).
    const initCommit = git(f.parentDir, 'rev-parse', 'HEAD')
    commitGitlink(f.parentDir, f.T, 'first-ever registration of docs/internal')

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${initCommit}`])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('PASS [docs/internal]')
    expect(r.stdout).not.toContain('R7:')
    expect(r.stdout).not.toContain('R11:')
  })

  it('R11: B present in the tree but unresolvable -> FAIL, distinct "not caused by this PR" message', () => {
    const f = track(buildFixture())
    const c1 = commitGitlink(f.parentDir, FAKE_SHA_2, 'B = dangling/never-pushed SHA')
    commitGitlink(f.parentDir, f.T, 'S = T (real, resolvable)')

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('R11:')
    expect(r.stdout).toContain(FAKE_SHA_2)
    expect(r.stdout).toContain('predates this PR/push and was not caused by it')
    expect(r.stdout).toContain('ADR-143')
  })

  it('R-FETCH: the fetch itself fails -> distinct infra message, not R1/R11; retries once in block mode', () => {
    const f = track(buildFixture())
    const c1 = commitGitlink(f.parentDir, f.base, 'B = base (target)')
    commitGitlink(f.parentDir, f.T, 'S = T')
    // Point the mount's own remote at a nonexistent path so every fetch
    // attempt fails — simulates a network/auth failure, not a content
    // problem with S or B.
    git(f.mountDir, 'remote', 'set-url', 'origin', '/nonexistent/path/does-not-exist.git')

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('R-FETCH:')
    expect(r.stdout).toContain('infra: fetch failed, not a content problem')
    expect(r.stdout).not.toContain('R1:')
    expect(r.stdout).not.toContain('R11:')
  })
})

// ---------------------------------------------------------------------------
// Evaluation-order / combination semantics, precondition gating, mode
// behavior, --before honoring, and the PR #2609 regression replay.
// ---------------------------------------------------------------------------

describe('check-submodule-pointer.sh — evaluation order, gating, and mode semantics', () => {
  it('combined state T < S < B: R4 (T-axis PASS) does not mask R7 (B-axis FAIL) — overall FAIL', () => {
    const f = track(buildFixture())
    git(f.seedDir, 'checkout', '-q', '-b', 'later')
    const sSha = commitFile(f.seedDir, 'f2.txt', 'later\n', 'S: descendant of T, on live branch')
    git(f.seedDir, 'push', '-q', 'origin', 'later')
    const bSha = commitFile(
      f.seedDir,
      'f3.txt',
      'even-later\n',
      'B: further descendant, still live'
    )
    git(f.seedDir, 'push', '-q', 'origin', 'later')

    const c1 = commitGitlink(f.parentDir, bSha, 'B = further descendant (target)')
    commitGitlink(f.parentDir, sSha, 'S = descendant of T, ancestor of B')

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    // A naive first-match implementation would stop at R4's PASS. The
    // binding evaluation-order semantics require the overall verdict to be
    // FAIL because R7 also independently matches.
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('PASS-WARN (R4)')
    expect(r.stdout).toContain('R7:')
    expect(r.stdout).toContain('backward regression')
  })

  it('dedicated evaluation-order case: R2 (T-axis PASS, S===T) does not mask R7 (B-axis FAIL) — overall FAIL', () => {
    const f = track(buildFixture())
    git(f.seedDir, 'checkout', '-q', '-b', 'future')
    const bSha = commitFile(
      f.seedDir,
      'f2.txt',
      'future\n',
      'B: child of T, on a separate branch (main stays at T)'
    )
    git(f.seedDir, 'push', '-q', 'origin', 'future')

    const c1 = commitGitlink(f.parentDir, bSha, 'B = future (target)')
    commitGitlink(f.parentDir, f.T, 'S = T (===fetched tip; R2 on the T-axis)')

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    // R2 (S===T) is a silent pass on the T-axis — unlike R4, it has no
    // message of its own, so the mount's single-line verdict is driven
    // entirely by R7's FAIL. The key assertion is that R2 being satisfied
    // does NOT suppress R7 (a naive first-match implementation would never
    // reach the B-axis check at all once the T-axis matched R2).
    expect(r.status).toBe(1)
    expect(r.stdout).not.toContain('PASS-WARN')
    expect(r.stdout).toContain('FAIL [docs/internal]')
    expect(r.stdout).toContain('R7:')
  })

  it('precondition gating: R1 present short-circuits Layer 2 — no R2-R7 comparison attempted, no crash', () => {
    const f = track(buildFixture())
    const c1 = commitGitlink(f.parentDir, f.base, 'B = base (target)')
    commitGitlink(f.parentDir, FAKE_SHA_1, 'S = never-pushed SHA')

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('R1:')
    expect(r.stdout).not.toMatch(/R[2-7]:/)
    expect(r.stderr).not.toMatch(/unbound variable|command not found|syntax error/i)
  })

  it('precondition gating: R11 present short-circuits Layer 2 even though S alone would resolve cleanly', () => {
    const f = track(buildFixture())
    const c1 = commitGitlink(f.parentDir, FAKE_SHA_2, 'B = dangling SHA')
    commitGitlink(f.parentDir, f.T, 'S = T (would otherwise cleanly PASS R2)')

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('R11:')
    expect(r.stdout).not.toMatch(/R[2-7]:/)
    expect(r.stdout).not.toContain('PASS')
    expect(r.stderr).not.toMatch(/unbound variable|command not found|syntax error/i)
  })

  it('--mode=warn prints the same FAIL verdict as --mode=block but always exits 0', () => {
    const f = track(buildFixture())
    const c1 = commitGitlink(f.parentDir, f.base, 'B = base (target)')
    commitGitlink(f.parentDir, f.T, 'S = T (stale once remote advances)')
    commitFile(f.seedDir, 'f2.txt', 'advance\n', 'remote advances past T')
    git(f.seedDir, 'push', '-q', 'origin', f.branch)

    const warnResult = runScript(f.parentDir, ['--mode=warn', '--ref=HEAD', `--target=${c1}`])
    expect(warnResult.status).toBe(0)
    expect(warnResult.stdout).toContain('R3:')

    const blockResult = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(blockResult.status).toBe(1)
    expect(blockResult.stdout).toContain('R3:')
  })

  it('BLOCKING_MOUNTS gating: a FAIL on a non-blocking mount is downgraded to WARN and never blocks --mode=block', () => {
    const f = track(buildFixture())
    // Second mount, not docs/internal — must be warn-only even under
    // --mode=block per the plan's v1 scope-boundary decision.
    const strategyRemote = join(f.root, 'strategy-remote.git')
    execFileSync('git', ['init', '-q', '--bare', '-b', 'skills', strategyRemote], {
      env: makeFixtureEnv(),
    })
    const strategySeed = join(f.root, 'strategy-seed')
    initRepo(strategySeed, 'skills')
    commitFile(strategySeed, 'g.txt', 'g\n', 'strategy seed commit')
    git(strategySeed, 'remote', 'add', 'origin', strategyRemote)
    git(strategySeed, 'push', '-q', 'origin', 'skills')

    // Register the second mount in .gitmodules and give it an unresolvable
    // (R1-triggering) gitlink — a real FAIL, but on a non-blocking mount.
    const gitmodulesPath = join(f.parentDir, '.gitmodules')
    const existing = readFileSync(gitmodulesPath, 'utf8')
    writeFileSync(
      gitmodulesPath,
      `${existing}\n[submodule ".claude/skills"]\n\tpath = .claude/skills\n\turl = ${strategyRemote}\n\tbranch = skills\n`
    )
    git(f.parentDir, 'add', '.gitmodules')
    execFileSync('git', ['clone', '-q', strategyRemote, join(f.parentDir, '.claude', 'skills')], {
      env: makeFixtureEnv(),
    })
    git(f.parentDir, 'add', '.claude/skills')
    git(f.parentDir, 'commit', '-q', '-m', 'add strategy mount')
    const c1 = commitGitlink(f.parentDir, f.base, 'B(docs/internal) = base (target)')

    // Bump docs/internal cleanly (S===T) AND the strategy mount to an
    // unresolvable SHA (R1) in the same commit.
    git(f.parentDir, 'update-index', '--add', '--cacheinfo', `160000,${f.T},docs/internal`)
    git(f.parentDir, 'update-index', '--add', '--cacheinfo', `160000,${FAKE_SHA_1},.claude/skills`)
    git(f.parentDir, 'commit', '-q', '-m', 'docs/internal clean, .claude/skills R1')

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('WARN (non-blocking mount) [.claude/skills]')
    expect(r.stdout).toContain('R1:')
    expect(r.stdout).not.toContain('FAIL [.claude/skills]')
  })

  it('not-initialized local checkout is skipped gracefully, never blocks (advisory even under --mode=block)', () => {
    const f = track(buildFixture())
    const c1 = commitGitlink(f.parentDir, f.base, 'B = base (target)')
    rmSync(f.mountDir, { recursive: true, force: true })
    mkdirSync(f.mountDir, { recursive: true })
    git(f.parentDir, 'update-index', '--add', '--cacheinfo', `160000,${f.T},docs/internal`)
    git(f.parentDir, 'commit', '-q', '-m', 'bump while mount uninitialized on disk')

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('SKIP [docs/internal]')
    expect(r.stdout).toContain('not initialized')
  })

  // SMI-7345: CI passes --require-initialized when its fetch step decided to
  // fetch, so a missing checkout can never read as a pass.
  describe('--require-initialized (SMI-7345)', () => {
    const R_UNINIT_MESSAGE =
      'FAIL [docs/internal]: R-UNINIT: docs/internal is not checked out, but this run was expected to fetch it. Check the fetch step above.'

    function uninitializedBump(): { f: Fixture; c1: string } {
      const f = track(buildFixture())
      const c1 = commitGitlink(f.parentDir, f.base, 'B = base (target)')
      rmSync(f.mountDir, { recursive: true, force: true })
      mkdirSync(f.mountDir, { recursive: true })
      git(f.parentDir, 'update-index', '--add', '--cacheinfo', `160000,${f.T},docs/internal`)
      git(f.parentDir, 'commit', '-q', '-m', 'bump while mount uninitialized on disk')
      return { f, c1 }
    }

    it('touched and not initialized: exit 1 with the exact R-UNINIT message; without the flag it is the existing SKIP', () => {
      const { f, c1 } = uninitializedBump()
      const base = ['--mode=block', '--ref=HEAD', `--target=${c1}`]

      const control = runScript(f.parentDir, base)
      expect(control.status).toBe(0)
      expect(control.stdout).toContain('SKIP [docs/internal]')
      expect(control.stdout).not.toContain('R-UNINIT')

      const r = runScript(f.parentDir, [...base, '--require-initialized'])
      expect(r.status).toBe(1)
      expect(r.stdout.split('\n')).toContain(R_UNINIT_MESSAGE)
      expect(r.stdout).not.toContain('SKIP [docs/internal]')
    })

    it('an initialized mount is evaluated as usual with the flag', () => {
      const f = track(buildFixture())
      const c1 = commitGitlink(f.parentDir, f.base, 'B = base (target)')
      commitGitlink(f.parentDir, f.T, 'S = T')
      const r = runScript(f.parentDir, [
        '--mode=block',
        '--ref=HEAD',
        `--target=${c1}`,
        '--require-initialized',
      ])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('PASS [docs/internal]')
      expect(r.stdout).not.toContain('R-UNINIT')
    })

    it('an untouched mount that is not initialized is still R0, not R-UNINIT', () => {
      const { f } = uninitializedBump()
      const head = git(f.parentDir, 'rev-parse', 'HEAD')
      commitUnrelated(f.parentDir)
      const r = runScript(f.parentDir, [
        '--mode=block',
        '--ref=HEAD',
        `--target=${head}`,
        '--require-initialized',
      ])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('SKIP-PASS (R0)')
      expect(r.stdout).not.toContain('R-UNINIT')
    })

    it('a non-blocking mount prints WARN and exits 0 with the flag, as for every other rule', () => {
      const f = track(buildFixture())
      const gitmodulesPath = join(f.parentDir, '.gitmodules')
      writeFileSync(
        gitmodulesPath,
        `${readFileSync(gitmodulesPath, 'utf8')}\n[submodule ".claude/skills"]\n\tpath = .claude/skills\n\turl = https://example.invalid/s.git\n\tbranch = skills\n`
      )
      git(f.parentDir, 'add', '.gitmodules')
      git(f.parentDir, 'commit', '-q', '-m', 'register strategy mount')
      const c1 = git(f.parentDir, 'rev-parse', 'HEAD')
      git(
        f.parentDir,
        'update-index',
        '--add',
        '--cacheinfo',
        `160000,${FAKE_SHA_1},.claude/skills`
      )
      git(f.parentDir, 'commit', '-q', '-m', 'bump an uninitialized non-blocking mount')

      const r = runScript(f.parentDir, [
        '--mode=block',
        '--ref=HEAD',
        `--target=${c1}`,
        '--require-initialized',
      ])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain(
        'WARN (non-blocking mount) [.claude/skills]: R-UNINIT: .claude/skills is not checked out'
      )
      // Presence control: the blocking mount takes the FAIL path for the same shape.
      expect(r.stdout).not.toContain('FAIL [.claude/skills]')
    })
  })

  it('--before overrides --target as the source of B (post-merge B_prev reconstruction, Wave 2 usage)', () => {
    const f = track(buildFixture())
    // --target points at a commit registering an UNRESOLVABLE B (would
    // trigger R11 if used) — --before must win instead, pointing at a
    // commit registering a valid, resolvable B.
    const wrongTarget = commitGitlink(f.parentDir, FAKE_SHA_2, 'wrong target: unresolvable B')
    const rightBefore = commitGitlink(f.parentDir, f.base, 'right before: resolvable B = base')
    commitGitlink(f.parentDir, f.T, 'S = T (descendant of base, so R7 does not fire either)')

    const r = runScript(f.parentDir, [
      '--mode=block',
      '--ref=HEAD',
      `--target=${wrongTarget}`,
      `--before=${rightBefore}`,
    ])
    expect(r.status).toBe(0)
    expect(r.stdout).not.toContain('R11:')
    expect(r.stdout).toContain('PASS [docs/internal]')
  })

  // Regression test for the confirmed root-cause incident (PR #2609,
  // SMI-6205 Wave 4): the squash commit 21ec0139c moved the docs/internal
  // gitlink e89c8fd -> 928fc96e7, a forward bump relative to the PR
  // branch's own prior pointer — parent-side history looked clean. But
  // 928fc96 ("SMI-6205 PR #2609 pre-merge review report") is a strict
  // ancestor of cadbd29 ("SMI-6205 PR #2609 post-merge governance retro"),
  // which had ALREADY landed on docs/internal's own origin/main before
  // #2609 merged — the merge silently regressed the registered pointer
  // backward relative to docs/internal's own mainline (an R3 case: S stale
  // relative to T). Replaying the literal real SHAs isn't practical in an
  // isolated fixture (they're private-submodule commits, unreachable from
  // a throwaway bare repo) — this fixture mirrors the exact same shape
  // (S ahead-looking-but-actually-behind-T) with synthetic commits instead.
  it('PR #2609 regression replay (synthetic 928fc96/cadbd29-shaped fixture) -> R3-FAIL', () => {
    const f = track(buildFixture())
    // S: the "pre-merge review report"-equivalent commit (928fc96).
    const preMergeReportSha = f.T
    const c1 = commitGitlink(f.parentDir, f.base, 'B = base (target)')
    commitGitlink(
      f.parentDir,
      preMergeReportSha,
      'gitlink bump: e89c8fd-equivalent -> 928fc96-equivalent'
    )
    // T advances past S: the "post-merge governance retro"-equivalent
    // commit (cadbd29) lands on docs/internal's own origin/main before the
    // parent-repo PR merges.
    commitFile(f.seedDir, 'retro.txt', 'retro\n', 'cadbd29-equivalent: post-merge governance retro')
    git(f.seedDir, 'push', '-q', 'origin', f.branch)

    const r = runScript(f.parentDir, ['--mode=block', '--ref=HEAD', `--target=${c1}`])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('R3:')
    expect(r.stdout).toContain('stale')
  })
})

// ---------------------------------------------------------------------------
// SMI-6598 — dependency integrity of the shared sanitizer
// ---------------------------------------------------------------------------

describe('check-submodule-pointer.sh — sanitizer dependency integrity (SMI-6598)', () => {
  /**
   * Copy the entry point and rule engine into a scratch dir, optionally
   * writing a `git-env-sanitize.sh` alongside them. Omitting it, or writing a
   * broken one, is what these tests exercise: the script resolves its sources
   * relative to its own location, so a copy without the dependency reproduces
   * a missing/corrupt deploy exactly.
   */
  function stageScripts(sanitizeContent: string | null): string {
    const dir = makeFixtureTempDir('spa-dep-')
    createdRoots.push(dir)
    for (const f of ['check-submodule-pointer.sh', 'check-submodule-pointer.helpers.sh']) {
      copyFileSync(join(REPO_ROOT, 'scripts', 'ci', f), join(dir, f))
    }
    if (sanitizeContent !== null) {
      writeFileSync(join(dir, 'git-env-sanitize.sh'), sanitizeContent)
    }
    return dir
  }

  function runStaged(dir: string, cwd: string, env: NodeJS.ProcessEnv = {}): RunResult {
    const result = spawnSync(
      'bash',
      [
        join(dir, 'check-submodule-pointer.sh'),
        '--mode=block',
        '--ref=HEAD',
        '--target=origin/main',
      ],
      { cwd, encoding: 'utf8', env: { ...makeFixtureEnv(), ...env } }
    )
    return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }

  it('a MISSING git-env-sanitize.sh fails closed instead of reporting a clean pass', () => {
    // Neither entry point uses `set -e` (this one sets `set -u` only), so a
    // failed `source` does not halt the script and the subsequent call to the
    // undefined `sanitize_git_env` is only "command not found" — also
    // non-fatal. Before the fix, with GIT_DIR poisoned, REPO_ROOT resolved to
    // the submodule (the bare `git rev-parse --show-toplevel` has no -C by
    // design), .gitmodules was not found there, and the guard printed
    // "nothing to check" and exited 0. A silent clean pass — worse than the
    // SMI-6569 bug it replaced, which was at least loud.
    const f = track(buildFixture())
    const dir = stageScripts(null)
    const r = runStaged(dir, f.parentDir, { GIT_DIR: join(f.mountDir, '.git') })

    expect(r.status).toBe(2)
    expect(r.stderr).toContain('cannot source git-env-sanitize.sh')
    expect(r.stdout).not.toContain('nothing to check')
  })

  it('a SYNTACTICALLY BROKEN git-env-sanitize.sh fails closed', () => {
    // Honest note: this case passes WITH OR WITHOUT the guard, because bash
    // aborts a non-interactive shell on a syntax error while parsing a sourced
    // file, and that abort happens to exit 2. Confirmed by reverting the guard
    // and watching this test still pass, unlike its two siblings.
    //
    // Kept because it pins behaviour that is currently incidental: if a future
    // bash, or a wrapper, stopped aborting here, this would start failing and
    // point at a real hole. It documents a load-bearing accident rather than
    // demonstrating the guard. The `declare -F` test below is the one that
    // actually exercises the guard — valid bash, zero status, no function.
    const f = track(buildFixture())
    const dir = stageScripts('this is not valid bash (((\n')
    const r = runStaged(dir, f.parentDir)

    expect(r.status).toBe(2)
    expect(r.stdout).not.toContain('nothing to check')
  })

  it('a sanitize_git_env that sources cleanly but defines nothing fails closed', () => {
    // The exact partial-contract case: valid bash, zero exit status, no
    // function. `||` alone passes this through.
    const f = track(buildFixture())
    const dir = stageScripts('# valid bash, defines nothing\ntrue\n')
    const r = runStaged(dir, f.parentDir)

    expect(r.status).toBe(2)
    expect(r.stderr).toContain('contract helper is undefined')
    expect(r.stdout).not.toContain('nothing to check')
  })

  it('a STALE sanitizer that defines the function but has an old list is rejected', () => {
    // `declare -F sanitize_git_env` proves the function EXISTS, not that it
    // covers what this caller needs. A mixed deployment -- an older copy of
    // git-env-sanitize.sh beside newer entry points -- defines it with a
    // shorter list and sails through an existence check. Demonstrated: a stub
    // defining only `unset GIT_DIR` satisfied `declare -F` while
    // GIT_CONFIG_COUNT stayed live through "sanitization".
    //
    // A postcondition check alone could not catch this either, because it
    // would probe the function against the stale file's own (short) list.
    // Hence the contract VERSION, which is what this exercises.
    const f = track(buildFixture())
    const dir = stageScripts(
      [
        'SKILLSMITH_GIT_VERDICT_VARS=(GIT_DIR)',
        'SKILLSMITH_GIT_SANITIZE_CONTRACT=1',
        'assert_git_env_sanitize_contract() {',
        '    [ "${SKILLSMITH_GIT_SANITIZE_CONTRACT:-0}" -lt "$1" ] && { echo "stale v1"; return 1; }',
        '    return 0',
        '}',
        'sanitize_git_env() { unset GIT_DIR; }',
        'git_sanitized() { git "$@"; }',
        '',
      ].join('\n')
    )
    const r = runStaged(dir, f.parentDir)

    expect(r.status).toBe(2)
    expect(r.stderr).toContain('failed its contract')
    expect(r.stdout).not.toContain('nothing to check')
  })

  it('the real dependency present still evaluates normally', () => {
    // Guards against the fix over-firing — the three cases above must not be
    // achievable by simply making the script refuse to run.
    const f = track(buildFixture())
    const c1 = commitGitlink(f.parentDir, f.base, 'base bump (target)')
    commitGitlink(f.parentDir, f.T, 'S = T')
    const real = join(REPO_ROOT, 'scripts', 'ci', 'git-env-sanitize.sh')
    const dir = stageScripts(null)
    copyFileSync(real, join(dir, 'git-env-sanitize.sh'))

    const result = spawnSync(
      'bash',
      [join(dir, 'check-submodule-pointer.sh'), '--mode=block', '--ref=HEAD', `--target=${c1}`],
      { cwd: f.parentDir, encoding: 'utf8', env: makeFixtureEnv() }
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('PASS [docs/internal]')
  })
})
// ---------------------------------------------------------------------------
// SMI-6598 — the sanitizer's own coverage contract
// ---------------------------------------------------------------------------

describe('git-env-sanitize.sh — coverage contract (SMI-6598)', () => {
  /**
   * Every variable this guard's verdict can depend on. Asserted DIRECTLY
   * rather than through an end-to-end fixture, deliberately.
   *
   * Three attempts at end-to-end poisoning in this suite were decorative
   * before being caught by a revert run: `/dev/null` as a shallow file lists
   * no boundary, `GIT_CONFIG_GLOBAL=/dev/null` is what makeFixtureEnv already
   * sets, and a replacement-ref variable does nothing in a fixture that has no
   * replacement refs. Each LOOKED like a poison and changed nothing.
   *
   * The mechanism for each is established by measurement recorded in
   * git-env-sanitize.sh's own comments (e.g. a real shallow boundary flips
   * is-ancestor 0 -> 1 and rev-list --count 3 -> 1). What this test adds is
   * the thing an end-to-end case kept failing to provide: it fails the moment
   * an entry leaves the list, which is the regression actually worth guarding.
   */
  const REQUIRED = [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR',
    'GIT_NAMESPACE',
    'GIT_PREFIX',
    'GIT_CEILING_DIRECTORIES',
    'GIT_DISCOVERY_ACROSS_FILESYSTEM',
    'GIT_SHALLOW_FILE',
    'GIT_GRAFT_FILE',
    'GIT_REPLACE_REF_BASE',
    'GIT_NO_REPLACE_OBJECTS',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS',
  ]

  it('sanitize_git_env clears every verdict-affecting variable', () => {
    const sanitizer = join(REPO_ROOT, 'scripts', 'ci', 'git-env-sanitize.sh')
    const script = [
      `source "${sanitizer}"`,
      ...REQUIRED.map((v) => `export ${v}=probe`),
      'sanitize_git_env',
      ...REQUIRED.map((v) => `[ -n "\${${v}+set}" ] && printf '%s ' ${v}`),
      'exit 0',
    ].join('\n')

    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: makeFixtureEnv() })
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('')
  })

  it('the contract version is at least what the entry points require', () => {
    // Both entry points call `assert_git_env_sanitize_contract 4`. If someone
    // adds a variable without bumping the version, a stale deployment would
    // still be accepted — this pins the two together.
    const sanitizer = join(REPO_ROOT, 'scripts', 'ci', 'git-env-sanitize.sh')
    const r = spawnSync(
      'bash',
      ['-c', `source "${sanitizer}"; assert_git_env_sanitize_contract 4`],
      { encoding: 'utf8', env: makeFixtureEnv() }
    )
    expect(r.status).toBe(0)
  })
})
