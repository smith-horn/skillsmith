/**
 * SMI-5620: regression coverage for three bugs found and fixed in the
 * smoke-prod harness. No network calls — deterministic and fast.
 *
 * L-1 LIB ACCUMULATOR SURVIVES RE-SOURCE: scripts/smoke-prod/lib.sh is
 *     sourced once by scripts/smoke-prod.sh, then AGAIN by every per-surface
 *     module it loads (each module sources lib.sh at its own top). Before
 *     the SMOKE_LIB_SOURCED guard, every re-source unconditionally reset
 *     SMOKE_RESULTS_JSON/SMOKE_FAIL_COUNT/SMOKE_PASS_COUNT, so a multi-
 *     surface run only ever reported the last-processed surface's results —
 *     confirmed live against prod: a run with 5 real check failures across
 *     2 surfaces reported pass=1 fail=0. This test reproduces that exact
 *     shape (report → re-source → report) and asserts accumulation holds.
 *
 * L-2 NO COMMAND-SUBSTITUTION AROUND _smoke_mcp_install_once: a caller
 *     written as `install=$(_smoke_mcp_install_once ...)` forks a subshell,
 *     which silently discards the function's `report_fail` call on an
 *     install failure (report_fail mutates SMOKE_FAIL_COUNT, a shell
 *     variable — subshell mutations don't propagate to the caller). This
 *     was confirmed live: a forced install failure vanished from the JSON
 *     report entirely, even though it printed to stderr (I/O passes through
 *     subshells; variable mutations don't). Static regression guard: the
 *     dangerous call shape must never reappear in mcp-server.sh.
 *
 * L-3 ALWAYS-RUN SURFACES EXEMPT FROM THE INNER BUDGET BREAK: adversarial
 *     plan-review (SMI-5620) found the inner per-check budget break, as
 *     first researched, did not respect the always_run exemption the outer
 *     loop adds — so a canary surface's single check (health,
 *     website-homepage-canary, tier1-skill-drift-canary) could be silently
 *     skipped when the budget was already blown, with the run still exiting
 *     0. Static regression guard: the inner break must stay conditioned on
 *     the surface's always_run flag.
 *
 * SMI-6284 with_retry MATCHES ONLY THE STATUS TOKEN, NOT THE BODY: the
 *     retry predicate used to be `"$out" != *"000"*`, tested against the
 *     ENTIRE captured output (status line + body) of http_body/http_status/
 *     the *_probe helpers. A fuzzy_search_skills response containing a
 *     similarity float like 0.30000001192092896 has "000" as a body
 *     substring, so a healthy 200 response could still trip a bogus retry
 *     — confirmed live against prod smoke-report logs from 2026-08-26/27
 *     (every edge-fn-fuzzy-search check in those runs was preceded by a
 *     "transient failure, retrying in 2s..." line despite a 200 status).
 *     The fix matches only the first line (the status token http_body/
 *     http_status/the probes all emit).
 *
 * SMI-7363 NO PIPE INTO head: `printf '%s' "$out" | head -n1` under
 *     pipefail returns 141 when head exits before printf finishes writing,
 *     which killed a directly-called with_retry. Every smoke-prod script
 *     now takes the first line with a parameter expansion; one test drives
 *     with_retry with a body larger than the pipe buffer, and a static guard
 *     keeps `| head` out of the smoke-prod scripts.
 *
 * SMI-7365 NO PIPE INTO ANY EARLY-EXIT READER: the guard now uses a small
 *     shell lexer (_lib/early-exit-pipe-scanner.ts, case table in
 *     early-exit-pipe-scanner.test.ts) and also bans pipes into `grep -q/-m/-l`,
 *     `sed …q` and `awk …exit`; the 12 sites it found use here-strings. The
 *     `[skip-smoke]` decision moved into lib.sh's smoke_skip_marker_present,
 *     tested here with a fake reader that exits before reading, and the
 *     commit-message capture into smoke_head_commit_message, tested in
 *     throwaway git repositories.
 */
import { describe, it, expect } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { findEarlyExitPipes } from './_lib/early-exit-pipe-scanner.js'
import { makeFixtureEnv, makeFixtureTempDir } from './_lib/git-fixture-env.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SMOKE_PROD_DIR = resolve(__dirname, '..', 'smoke-prod')
const LIB_SH = resolve(SMOKE_PROD_DIR, 'lib.sh')
const MCP_SERVER_SH = resolve(SMOKE_PROD_DIR, 'mcp-server.sh')
const SMOKE_PROD_SH = resolve(__dirname, '..', 'smoke-prod.sh')

describe('smoke-prod/lib.sh — SMOKE_LIB_SOURCED guard (L-1)', () => {
  // LIB_SH is passed via env (below), not interpolated into the script
  // string: a raw `${LIB_SH}` template-literal interpolation into a
  // double-quoted `. "..."` line doesn't escape `$`, so a checkout path
  // containing `$(...)` would be live for bash's command substitution —
  // the same defect class CodeQL #113 flagged in the sibling
  // git-crypt-remediation-strings.test.ts (SMI-5887), verified here by
  // direct reproduction even though these alerts (#110/#111) were already
  // dismissed under SMI-5652 before this was discovered.
  it('preserves SMOKE_FAIL_COUNT/SMOKE_PASS_COUNT/SMOKE_RESULTS_JSON across a re-source', () => {
    const script = `
      set -euo pipefail
      . "$LIB_SH"
      report_fail "surfaceA" "checkA" "url" "expected" "actual" "10"
      . "$LIB_SH"
      report_pass "surfaceB" "checkB" "url" "5"
      printf 'fail=%s pass=%s results=%s\\n' "$SMOKE_FAIL_COUNT" "$SMOKE_PASS_COUNT" "$SMOKE_RESULTS_JSON"
    `
    const out = execFileSync('bash', ['-c', script], {
      encoding: 'utf-8',
      env: { ...process.env, LIB_SH },
    })
    expect(out).toContain('fail=1 pass=1')
    expect(out).toContain('"surface":"surfaceA"')
    expect(out).toContain('"surface":"surfaceB"')
  })

  it('still resets accumulators on the FIRST source of a fresh process', () => {
    const script = `
      set -euo pipefail
      . "$LIB_SH"
      printf 'fail=%s pass=%s results=[%s]\\n' "$SMOKE_FAIL_COUNT" "$SMOKE_PASS_COUNT" "$SMOKE_RESULTS_JSON"
    `
    const out = execFileSync('bash', ['-c', script], {
      encoding: 'utf-8',
      env: { ...process.env, LIB_SH },
    })
    expect(out.trim()).toBe('fail=0 pass=0 results=[]')
  })
})

// Strips full-line `#` comments so regression regexes only see live code —
// the file's own header comment deliberately quotes the dangerous pattern
// as a documented "don't do this" example, which would otherwise false-
// match a naive full-source regex.
function codeOnly(src: string): string {
  return src
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n')
}

describe('smoke-prod/mcp-server.sh — no command-substitution around _smoke_mcp_install_once (L-2)', () => {
  it('never invokes the helper via `=$(_smoke_mcp_install_once ...)`', () => {
    const src = codeOnly(readFileSync(MCP_SERVER_SH, 'utf-8'))
    expect(src).not.toMatch(/=\s*\$\(\s*_smoke_mcp_install_once/)
  })

  it('every call site reads the shared install path from $SMOKE_MCP_INSTALL_DIR', () => {
    const src = readFileSync(MCP_SERVER_SH, 'utf-8')
    const callSites =
      src.match(/_smoke_mcp_install_once\s+"[^"]+"\s+"[^"]+"\s*\|\|\s*return 1/g) ?? []
    // Five checks share the helper (version + four audit-tool dispatch greps —
    // SMI-6343 Wave 4 added apply_manifest_reconcile's own smoke check
    // alongside the pre-existing three).
    expect(callSites.length).toBe(5)
    for (const call of callSites) {
      const idx = src.indexOf(call)
      const nextLine = src.slice(idx + call.length, idx + call.length + 200)
      expect(nextLine).toMatch(/install="\$SMOKE_MCP_INSTALL_DIR"/)
    }
  })
})

describe('smoke-prod/lib.sh — with_retry matches only the status token (SMI-6284)', () => {
  // A fake "http_body"-shaped command: prints a 200 status line followed by
  // a body containing "000" as a substring (mimicking a similarity float
  // like 0.30000001192092896). Before the fix this retried; after, it must
  // not.
  it('does not retry a 200 response whose BODY happens to contain "000"', () => {
    // 2>&1 on the with_retry call itself merges smoke_log's stderr output
    // into the captured stdout, so a regression back to whole-body matching
    // (which WOULD retry here) is actually visible to this assertion.
    const script = `
      set -euo pipefail
      . "$LIB_SH"
      fake_call() {
        printf '200\\n{"similarity":0.30000001192092896}'
      }
      with_retry fake_call 2>&1
    `
    const out = execFileSync('bash', ['-c', script], {
      encoding: 'utf-8',
      env: { ...process.env, LIB_SH },
    })
    expect(out).toContain('200')
    expect(out).not.toContain('retrying in 2s')
  })

  it('still retries once when the STATUS line itself is "000"', () => {
    // with_retry's first attempt runs inside a `$(...)` command
    // substitution (a subshell), so a plain shell-variable counter's
    // increment wouldn't survive back to the second (direct, non-subshell)
    // attempt -- use a counter FILE instead, which both invocations share.
    const counterFile = join(tmpdir(), `smi-6284-with-retry-counter-${process.pid}`)
    writeFileSync(counterFile, '0')
    try {
      const script = `
        set -euo pipefail
        . "$LIB_SH"
        fake_call() {
          attempt=$(($(cat "$COUNTER_FILE") + 1))
          printf '%s' "$attempt" > "$COUNTER_FILE"
          if [ "$attempt" -eq 1 ]; then
            printf '000\\n'
          else
            printf '200\\nok'
          fi
        }
        with_retry fake_call
      `
      const out = execFileSync('bash', ['-c', script], {
        encoding: 'utf-8',
        env: { ...process.env, LIB_SH, COUNTER_FILE: counterFile },
      })
      expect(out).toContain('200')
      expect(out).toContain('ok')
      expect(readFileSync(counterFile, 'utf-8')).toBe('2')
    } finally {
      rmSync(counterFile, { force: true })
    }
  })

  it('does not match a body-only "000" substring inside a multi-line body', () => {
    const script = `
      set -euo pipefail
      . "$LIB_SH"
      fake_call() {
        printf '200\\nline one\\nline with 000 embedded\\nline three'
      }
      with_retry fake_call 2>&1
    `
    const out = execFileSync('bash', ['-c', script], {
      encoding: 'utf-8',
      env: { ...process.env, LIB_SH },
    })
    expect(out).not.toContain('retrying in 2s')
    expect(out).toContain('line with 000 embedded')
  })

  // SMI-7363: with_retry took the status line with `printf | head -n1`.
  // Under pipefail, head exiting after line one kills printf with SIGPIPE
  // once the output outgrows the pipe buffer, and set -e ended the caller
  // with 141 and no message. A 300 KB body made that fail on every trial
  // measured; the status must come from the string itself, with no pipe.
  it('survives a body larger than the pipe buffer under set -euo pipefail', () => {
    const script = `
      set -euo pipefail
      . "$LIB_SH"
      big=$(head -c 300000 /dev/zero | tr '\\0' x)
      fake_call() {
        printf '200\\n%s\\nEND-MARKER' "$big"
      }
      # Call it directly, as the failing CI test did: inside $(...) bash
      # drops set -e (no inherit_errexit), which would hide the 141.
      with_retry fake_call
      printf '\\nRC-OK'
    `
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf-8',
      env: { ...process.env, LIB_SH },
      maxBuffer: 4 * 1024 * 1024,
    })
    expect({ status: r.status, signal: r.signal }).toEqual({ status: 0, signal: null })
    const out = r.stdout
    expect(out.length).toBe(300021)
    expect(out.endsWith('\nEND-MARKER\nRC-OK')).toBe(true)
    expect(out).not.toContain('retrying in 2s')
  })
})

describe('smoke-prod/lib.sh — smoke_trunc_bytes (SMI-7363)', () => {
  // Under a UTF-8 locale, 249 two-byte "é" fill 498 bytes, so "Skillsmith"
  // straddles byte 500: a byte cut (what `head -c 500` did) drops it, a
  // character cut keeps it. The caller's locale must survive a direct call.
  it('cuts at N bytes, not N characters, and leaves the caller locale alone', () => {
    const script = `
      set -euo pipefail
      export LC_ALL=C.UTF-8
      . "$LIB_SH"
      e=$(printf '\\303\\251'); s=""
      for ((i=0;i<249;i++)); do s+="$e"; done
      s+="Skillsmith"
      cut=$(smoke_trunc_bytes "$s" 500)
      smoke_trunc_bytes "$s" 500 > /dev/null
      printf '%s|%s|%s' "$(printf '%s' "$cut" | LC_ALL=C wc -c | tr -d ' ')" "\${cut: -2}" "$LC_ALL"
    `
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf-8',
      env: { ...process.env, LIB_SH },
    })
    expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: '' })
    expect(r.stdout).toBe('500|Sk|C.UTF-8')
  })

  it('website.sh truncates the homepage title through smoke_trunc_bytes', () => {
    const src = readFileSync(join(SMOKE_PROD_DIR, 'website.sh'), 'utf-8')
    expect(src).toMatch(/title=\$\(smoke_trunc_bytes "\$title" 500\)/)
  })
})

// A known pipe appended as the file's last line must come back as the only
// hit, on that line. A lexer desync that lasts to the end of the file (an
// apostrophe in an unrecognised heredoc opening a '...' run that never
// closes) swallows it, so the file's own zero count is not trusted blindly.
const END_PROBE = 'zz | head -n1'
function endProbe(src: string): { hits: ReturnType<typeof findEarlyExitPipes>; line: number } {
  const probed = `${src}${src.endsWith('\n') ? '' : '\n'}${END_PROBE}\n`
  return { hits: findEarlyExitPipes(probed), line: probed.split('\n').length - 1 }
}

describe('smoke-prod scripts never pipe into an early-exit reader (SMI-7363, SMI-7365)', () => {
  // The scanner is a small shell lexer plus per-reader argv rules; its case
  // table is early-exit-pipe-scanner.test.ts. It is a text scanner, not a
  // shell: the behaviour tests cover with_retry (above) and
  // smoke_skip_marker_present (below); the other here-string sites rest on
  // measured equivalence (SMI-7365). This keeps known shapes out.
  it('finds none in scripts/smoke-prod.sh or scripts/smoke-prod/*.sh', () => {
    const files = [
      SMOKE_PROD_SH,
      ...readdirSync(SMOKE_PROD_DIR)
        .filter((f) => f.endsWith('.sh'))
        .map((f) => join(SMOKE_PROD_DIR, f)),
    ]
    // Presence controls: the scanned set is the whole smoke tree, not an
    // empty or wrong directory, and the scanner flags a known shape in this run.
    // The floor is the count of smoke files today (smoke-prod.sh plus 13 in
    // scripts/smoke-prod/): lower it when a smoke file is removed, raise it
    // when one is added. Every script surfaces.json runs must be scanned too.
    expect(files.length).toBeGreaterThanOrEqual(14)
    expect(files).toContain(SMOKE_PROD_SH)
    expect(files).toContain(LIB_SH)
    const manifest = JSON.parse(readFileSync(join(SMOKE_PROD_DIR, 'surfaces.json'), 'utf-8')) as {
      surfaces: { script: string }[]
    }
    const surfaceScripts = [...new Set(manifest.surfaces.map((s) => s.script))]
    expect(surfaceScripts.length).toBeGreaterThan(0)
    for (const s of surfaceScripts) expect(files).toContain(resolve(__dirname, '..', '..', s))
    expect(findEarlyExitPipes(`x=$(printf '%s' "$b" | grep -q y)`)).toHaveLength(1)
    const offenders = files.flatMap((f) => {
      const src = readFileSync(f, 'utf-8')
      const lines = src.split('\n')
      const own = findEarlyExitPipes(src)
      const out = own.map((h) => `${f}:${h.line}: ${h.reader}: ${(lines[h.line - 1] ?? '').trim()}`)
      // Per-file control (gate F1): the appended pipe is the one extra hit.
      const probe = endProbe(src)
      const want = [...own, { line: probe.line, reader: 'head' }]
      if (JSON.stringify(probe.hits) !== JSON.stringify(want)) {
        out.push(
          `${f}: end probe expected ${JSON.stringify(want)}, got ${JSON.stringify(probe.hits)}`
        )
      }
      return out
    })
    expect(offenders.join('\n')).toBe('')
  })

  it('the end probe catches a lexer desync that lasts to the end of a file', () => {
    // Known positive: a heredoc whose digit-led delimiter the lexer does not
    // recognise (a residual), so the apostrophe in its body opens a '...' run
    // that never closes. The pipe after it is hidden, and so is the probe.
    const desync = `cat <<1\nit's\n1\nx | head -n1\n`
    expect(findEarlyExitPipes(desync)).toEqual([])
    expect(endProbe(desync).hits).toEqual([])
    // Known negative: the recognised heredoc form keeps both visible.
    const clean = `cat <<EOF\nit's\nEOF\nx | head -n1\n`
    expect(findEarlyExitPipes(clean)).toEqual([{ line: 4, reader: 'head' }])
    expect(endProbe(clean)).toEqual({
      hits: [
        { line: 4, reader: 'head' },
        { line: 5, reader: 'head' },
      ],
      line: 5,
    })
  })
})

describe('smoke-prod/lib.sh — smoke_skip_marker_present (SMI-7365)', () => {
  const runLib = (body: string, env: Record<string, string> = {}) =>
    spawnSync('bash', ['-c', body], {
      encoding: 'utf-8',
      env: { ...process.env, LIB_SH, ...env },
      maxBuffer: 4 * 1024 * 1024,
    })

  it('returns 0 only when the text holds the literal [skip-smoke] marker', () => {
    const r = runLib(`
      set -euo pipefail
      . "$LIB_SH"
      for t in "$(printf 'fix: thing\\n\\n[skip-smoke] docs only')" "[skip-smoke]" \\
               "skip-smoke" "[skip smoke]" "s" ""; do
        if smoke_skip_marker_present "$t"; then printf '1'; else printf '0'; fi
      done
    `)
    expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: '' })
    expect(r.stdout).toBe('110000')
  })

  // Deterministic red test. A fake grep (a shell function, so no PATH lookup
  // or hash table is involved) returns 0 at once without reading stdin. With
  // a 1 MB argument the pipe form's writer always blocks on the full pipe
  // and then takes EPIPE, so under pipefail the pipe form returns 141; the
  // here-string form has no writer process and returns the reader's own 0.
  // The inline pipe form is the instrument's own known-positive control.
  it("returns the reader's own status when the reader exits before reading", () => {
    const r = runLib(`
      set -euo pipefail
      . "$LIB_SH"
      big=$(head -c 1000000 /dev/zero | tr '\\0' x)
      grep() { return 0; }
      set +e
      printf '%s' "$big" | grep -q '\\[skip-smoke\\]'
      pipe=$?
      smoke_skip_marker_present "$big"
      helper=$?
      set -e
      printf 'pipe=%s helper=%s' "$pipe" "$helper"
    `)
    expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: '' })
    expect(r.stdout).toBe('pipe=141 helper=0')
  })

  // Stress evidence only, not the red proof (SIGPIPE timing can let the old
  // form pass on some platforms): a 300 KB multi-line body with the marker
  // on line 1, real grep, 10 runs.
  it('finds the marker on line 1 of a 300 KB body on every run', () => {
    const r = runLib(`
      set -euo pipefail
      . "$LIB_SH"
      filler=$(head -c 300000 /dev/zero | tr '\\0' x | fold -w 100)
      body="[skip-smoke] first line"$'\\n'"$filler"
      hits=0
      for _ in 1 2 3 4 5 6 7 8 9 10; do
        if smoke_skip_marker_present "$body"; then hits=$((hits + 1)); fi
      done
      printf 'lines=%s hits=%s' "$(printf '%s\\n' "$body" | wc -l | tr -d ' ')" "$hits"
    `)
    expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: '' })
    expect(r.stdout).toBe('lines=3001 hits=10')
  })

  it('smoke-prod.sh decides both skip checks through the helper', () => {
    const src = codeOnly(readFileSync(SMOKE_PROD_SH, 'utf-8'))
    expect(src.match(/smoke_skip_marker_present "\$SMOKE_PR_BODY"/g) ?? []).toHaveLength(1)
    expect(src.match(/smoke_skip_marker_present "\$msg"/g) ?? []).toHaveLength(1)
    expect(src).not.toMatch(/skip-smoke\\\]'/)
    // The commit-message check reads the helper's output, on the line before
    // it (smoke_head_commit_message's behaviour is tested below; running
    // smoke-prod.sh itself would reach prod).
    expect(src).toContain(
      'msg=$(smoke_head_commit_message)\nif smoke_skip_marker_present "$msg"; then\n'
    )
    expect(src.match(/^msg=/gm) ?? []).toHaveLength(1)
  })
})

describe('smoke-prod/lib.sh — smoke_head_commit_message (SMI-7365 gate F2)', () => {
  // Each repository is a fresh temp directory (SMI-4693: makeFixtureTempDir and
  // makeFixtureEnv, which drop inherited git-discovery and config-injection
  // variables). GIT_CEILING_DIRECTORIES stops git from finding an enclosing
  // repository (this checkout) above the temp root.
  const gitEnv = (ceiling: string): NodeJS.ProcessEnv =>
    makeFixtureEnv({ LIB_SH, GIT_CEILING_DIRECTORIES: ceiling })
  // No identity, hooks or signing from the user's global config.
  const GIT_ISOLATION = [
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.invalid',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'commit.gpgsign=false',
  ]
  // Under set -euo pipefail, as smoke-prod.sh runs: the helper's output, then
  // the skip decision on it.
  const decide = `
    set -euo pipefail
    . "$LIB_SH"
    msg=$(smoke_head_commit_message)
    if smoke_skip_marker_present "$msg"; then printf 'skip'; else printf 'run'; fi
    printf '|%s' "$msg"
  `
  const withRepo = (message: string | null): ReturnType<typeof spawnSync> => {
    const root = makeFixtureTempDir('smi-7365-head-msg')
    try {
      const env = gitEnv(root)
      const dir = join(root, 'repo')
      if (message !== null) {
        const git = (...a: string[]) =>
          execFileSync('git', [...GIT_ISOLATION, ...a], { cwd: dir, env })
        execFileSync('git', ['init', '-q', dir], { env })
        writeFileSync(join(dir, 'f'), 'x')
        git('add', 'f')
        git('commit', '-q', '--no-verify', '--no-gpg-sign', '-m', message)
      } else {
        mkdirSync(dir)
      }
      return spawnSync('bash', ['-c', decide], { cwd: dir, encoding: 'utf-8', env })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it('finds the marker in the commit BODY, not only the subject', () => {
    const r = withRepo('fix: a thing\n\nDocs only.\n[skip-smoke]')
    expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: '' })
    expect(r.stdout).toBe('skip|fix: a thing\n\nDocs only.\n[skip-smoke]')
  })

  it('does not skip when the message has no marker', () => {
    const r = withRepo('fix: a thing\n\nskip-smoke is not the marker')
    expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: '' })
    expect(r.stdout).toBe('run|fix: a thing\n\nskip-smoke is not the marker')
  })

  it('prints nothing and does not fail outside a git repository', () => {
    const r = withRepo(null)
    expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: '' })
    expect(r.stdout).toBe('run|')
  })
})

describe('smoke-prod.sh — inner budget break respects always_run (L-3)', () => {
  it('gates the per-check budget break on the surface not being always_run', () => {
    const src = readFileSync(SMOKE_PROD_SH, 'utf-8')
    // The inner per-check loop's budget break must be conditioned on
    // `$always` (or equivalent) so an always_run surface's single check can
    // never be short-circuited by a blown budget.
    const innerLoopMatch = src.match(/while IFS= read -r fn;[\s\S]*?done < <\(jq[^\n]*\)/)
    expect(
      innerLoopMatch,
      'could not locate the inner per-check loop in smoke-prod.sh'
    ).toBeTruthy()
    const innerLoop = innerLoopMatch![0]
    expect(innerLoop).toMatch(/SECONDS.*SMOKE_BUDGET_SEC/)
    expect(innerLoop).toMatch(/\$always/)
  })

  it('reports budget_exceeded in the JSON report and keys exit purely on SMOKE_FAIL_COUNT', () => {
    const src = readFileSync(SMOKE_PROD_SH, 'utf-8')
    // The JSON report object must carry the observability field...
    expect(src).toMatch(/budget_exceeded:\s*\(\s*\$budget_exceeded\s*==\s*1\s*\)/)
    // ...and the exit-code decision must reference SMOKE_FAIL_COUNT alone,
    // never SMOKE_BUDGET_EXCEEDED — a budget-exceeded run with zero real
    // failures must exit 0 (this is the entire point of SMI-5620).
    const exitBlockMatch = src.match(/if \[ "\$SMOKE_FAIL_COUNT" -gt 0 \];[\s\S]*?\nexit 0\n?$/)
    expect(
      exitBlockMatch,
      'could not locate the final exit-code block in smoke-prod.sh'
    ).toBeTruthy()
    expect(exitBlockMatch![0]).not.toMatch(/if.*SMOKE_BUDGET_EXCEEDED.*exit 1/)
  })
})
