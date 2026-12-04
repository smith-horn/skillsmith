# CI Reference

Detailed CI pipeline configuration, change classification, branch protection, and build orchestration.

## Change Classification (SMI-2186)

The CI system classifies changes into tiers to run appropriate checks:

| Tier | Trigger | Workflow | Jobs Run |
|------|---------|----------|----------|
| `docs` | Only `docs/**`, `*.md` | `docs-only.yml` | Secret scan, markdown lint (~30s) |
| `config` | Only config files | `ci.yml` | Validation jobs |
| `code` | `packages/**`, `supabase/**` | `ci.yml` | Full pipeline (~11 min) |
| `deps` | `package*.json` changes | `ci.yml` | Docker rebuild, security audit |

### Docs Tier Path Patterns

| Pattern | Examples |
|---------|----------|
| `docs/**` | ADRs, implementation plans, architecture docs |
| `**/*.md` | README.md, CLAUDE.md, any markdown file |
| `LICENSE` | License file changes |
| `.github/ISSUE_TEMPLATE/**` | Issue templates |
| `.github/CODEOWNERS` | Code owners file |

**Submodule gitlink bumps (SMI-5665)**: a changed submodule (e.g. `docs/internal`) is reported as a bare mount path matching none of the globs above; `classify-changes.ts` recognizes these via exact-match entries derived from `.gitmodules` (`getSubmoduleMounts()`), not prefix globs — keep this doc in sync if `.gitmodules` changes.

**Important**: Mixed commits (docs + code) trigger full CI. Docs-only commits run lightweight `docs-only.yml`. See [ADR-105](../adr/105-ci-path-filtering.md).

**`verify-implementation.ts` vs `classify-changes.ts` (SMI-4243)**: these answer different questions. `classify-changes.ts` routes a commit to the right CI workflow (tier above). `verify-implementation.ts` asks whether an SMI-referenced PR contains real implementation; its `source` set now includes root-level `*.config.{ts,mjs,cjs,js}` and `.github/workflows/*.{yml,yaml}` so legitimate infra-only PRs pass without `[skip-impl-check]`.

### CI Scripts

| Script | Purpose |
|--------|---------|
| `scripts/ci/classify-changes.ts` | Classifies commits into tiers |
| `scripts/ci/detect-affected.ts` | Detects affected packages |
| `scripts/ci/verify-implementation.ts` | Validates SMI-referenced PRs include source changes (SMI-3541, SMI-4243) |

### Git-Crypt and root vitest config (SMI-4221)

Both root configs (`vitest.config.ts`, `vitest.config.root-tests.ts`) read the
state of both encrypted trees at load through `vitest.git-crypt-excludes.ts`
(SMI-7298, ADR-186). When the trees are ciphertext they exclude
`supabase/functions/**`. On CI (`GITHUB_ACTIONS=true`) a locked tree that no
lane declared (`SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=1`, written only by
`scripts/ci/declare-git-crypt-lane.sh` and
`scripts/ci/declare-git-crypt-locked-by-design.sh`) makes config load throw, as
does a mixed or unreadable tree. Tests that read encrypted files go through
`scripts/tests/lib/git-crypt-lock.ts`. Every vitest config loads
`vitest.encrypted-read-tripwire.ts` first (SMI-7298 Wave 3): a raw read of
`supabase/functions` or `supabase/migrations` throws at the call and fails its
test file in `afterAll` even if the caller swallowed it; the guard reads through
one closed channel the tripwire publishes (no callback, no descriptor, and the
lock check stays in the guard; the final path component is never followed, a
parent-directory symlink is). It has no allowance, mode, baseline or disable
variable. It does not see child processes, worker threads, hard links,
`process.binding('fs')`, functions captured before it installed, or the module
loader, so `audit:standards` Check 80 also fails a test-side static import
into `supabase/functions` or `supabase/migrations` (use `importDecrypted`). Proof and limits:
`scripts/tests/ci/encrypted-read-tripwire.test.ts`.

| Workflow            | Unlocks git-crypt | Vitest config                     | Encrypted tests run? |
|---------------------|-------------------|-----------------------------------|----------------------|
| Pre-push (`.husky`) | Yes (dev env)     | root + per-package                | Yes                  |
| `ci.yml` PR matrix  | Yes (action step) | scoped (`scripts/tests supabase/functions`) | Yes                  |
| `post-merge-verify` | No                | root                              | No (skipped)         |

Coverage trade-off: drift in `supabase/functions/**/*.test.ts` is caught only
by the PR matrix, not by post-merge-verify. Accepted because unlocking
git-crypt in post-merge-verify would duplicate PR-matrix coverage and defeat
SMI-4211's drift-detection intent. Refs: SMI-4221, SMI-2672.

## Turborepo Build Orchestration (SMI-2196)

```bash
docker exec skillsmith-dev-1 npm run build          # Normal (Turbo, recommended)
docker exec skillsmith-dev-1 npm run build:legacy    # Manual ordering (debugging)
```

Benefits:

- Dependency-aware task scheduling (builds packages in correct order)
- Incremental builds with content hashing (10x faster on cache hit)
- Local cache in `.turbo/` directory (gitignored)

See [ADR-106](../adr/106-turborepo-build-orchestration.md).

## Branch Protection

The `main` branch is protected. Config: `.github/branch-protection.json`.

### Required Checks

**Drift correction (SMI-5485)**: this table and `.github/branch-protection.json` had drifted from the live `gh api repos/Smith-Horn/skillsmith/branches/main/protection` config -- the table listed a "Dependency Guard" row that was not then (and had never been) in `required_status_checks.contexts` (it became a required context on 2026-10-04; see the SMI-6944 promotion note below the table), and both the table and the JSON were missing `Test (mcp-server integration)` (added when `test-mcp-server-integration` landed in `ci.yml`; never back-filled here). Reconciled below against a live `gh api` read taken the same session as this edit -- 13 required contexts **as measured on 2026-07-02; the set has since grown and the table below is longer** -- no PUT performed (catch-up only; the JSON already matches what GitHub enforces, this is a config-drift fix, not a policy change).

**Promotion (SMI-5485 Wave 2, 2026-07-02)**: `Website Skills E2E Gate` added as the 14th required context -- the first non-ci.yml/docs-only.yml context, backed by the always-report gate shape described below. `scripts/chronic-red-monitor.sh` `REQUIRED_BACKING_FILES` gained `website-skills-e2e.yml` in the same PR (required-backing workflows are exempt from chronic-red alerting). **Accepted risk**: fork PRs pass the gate with a `::warning::` and zero e2e coverage (forks get no `VERCEL_TOKEN`; the identical gap existed pre-promotion when the path-filtered workflow simply never ran) -- the compensating control is maintainer review before merge; revisit with a maintainer-gated re-run mechanism if fork-sourced skills-page changes become common.

| Check | Workflow | Purpose |
|-------|----------|---------|
| Secret Scan | ci.yml, docs-only.yml | Detect committed credentials |
| Classify Changes | ci.yml | Categorize change type |
| Package Validation | ci.yml | Verify package.json scope |
| Build Docker Image | ci.yml | Build development container |
| Quality Checks | ci.yml | ESLint, Prettier, TypeScript type check, governance standards audit (bundled — SMI-4908) |
| Security Audit | ci.yml | production npm audit (`scripts/ci/npm-audit-gate.sh`, the single spelling shared with pre-push CHECK 2) and security tests |
| Build | ci.yml | Build all packages via Turborepo |
| Markdown Lint | docs-only.yml | Documentation quality |
| PR Validation (Node) | ci.yml | Verify PRs with SMI refs contain source changes + doc-drift (bundled — SMI-4924) |
| PR Validation (Shell) | ci.yml | Edge function structure + smoke-prod pre-ship validation + migration SQL lint (bundled — SMI-4924) |
| Test (root) | ci.yml | Root-scoped vitest suite (`scripts/tests`, `supabase/functions`) — SMI-4958 |
| Test (root colocated) | ci.yml | Colocated `packages/*/src/**/*.test.ts` suite — SMI-3502 |
| Test (mcp-server integration) | ci.yml | `packages/mcp-server` integration suite (`test-mcp-server-integration` job) |
| Website Skills E2E Gate | website-skills-e2e.yml | Skills-page e2e carve-out (SMI-5485); auto-passes via relevance skip on unrelated PRs |
| pointer-check | submodule-pointer-check.yml | `docs/internal` gitlink ancestry gate (ADR-143, SMI-6260) |
| Edge Functions Typecheck | ci.yml | deno-check ratchet over `supabase/functions` (SMI-6897); no path filter, exits 0 in-step on a non-code PR |
| Dependency Guard | ci.yml | GitHub dependency review (`fail-on-severity: high`) plus Check 4's supply-chain drift guard, including the rule that credentialed CI runs the Vercel CLI from the lockfile tree (SMI-3985, SMI-6944); gated by a job-level `if:` on `classify`'s tier |

**This table is an enumeration, which is a count.** It was missing `pointer-check` and `Edge Functions Typecheck` until 2026-10-04 — the same two contexts the JSON was missing, and it survived the edit directly below that was made *because of* that drift. A three-column table reads as more authoritative than the prose count removed from "How It Works", so the stale version was the stronger claim and the one left standing. If you add a required context, this table is the second place to change and the easier one to forget. Verify against `.github/branch-protection.json`, not against this table.

**Accepted risk, recorded at promotion (2026-10-04)**: `pointer-check` hard-fails on a fork PR that touches a submodule mount — a fork gets no `STRATEGY_SUBMODULE_PAT`, so the check routes to R8 by design (see `submodule-pointer-check.yml`'s header). Now that the context is *required*, an external contributor's PR touching `docs/internal` is structurally unmergeable without `--admin`. Same shape as the `Website Skills E2E Gate` fork risk above, same compensating control (maintainer review), and internal PRs are unaffected — `STRATEGY_SUBMODULE_PAT` is provisioned and recent `pointer-check` runs are green.

**Promotion note (SMI-6944, 2026-10-04)**: `Dependency Guard` was promoted from a non-required job to a required context. Before promoting, two failure modes were checked:

- **It cannot hang a PR.** Its gate is a job-level `if:`, and `ci.yml` has no `paths:` filter, so a skipped job still produces a check-run concluded `skipped`, which satisfies protection. In 5 of 5 recent runs where Classify Changes failed, Dependency Guard had a completed `skipped` check-run.
- **Fork PRs are tolerated by construction but untested live.** Its only secret-dependent step, the git-crypt unlock, is skipped when the key is absent, and the drift guard passes on a locked tree with a coverage-skipped warning (measured: 363 encrypted files, 0 scanned, exit 0). No fork PR has ever run it.

It was applied to live protection **before** this change merged, so the JSON never lists a context live lacks: a `PATCH` to `branches/main/protection/required_status_checks` wrote back the existing `checks` entries plus `{context: "Dependency Guard", app_id: 15368}`, and a full-depth diff of the protection object before and after showed only that one added entry, every check still pinned to app_id 15368. That is the pattern for the next promotion: apply live through `checks` first, then record it here; never let the file get ahead of live, because the validator then points at `--fix`, a whole-object PUT that cannot pin an app_id (SMI-6968). `scripts/chronic-red-monitor.sh` needs no change: its allowlist is keyed by workflow file, and `ci.yml` is already on it.

### How It Works

- **Code PRs**: every context in `required_status_checks.contexts` must pass. **The count is deliberately not restated here** — `.github/branch-protection.json` is the declared set. `scripts/validate-branch-protection.sh --dry-run` is the arbiter **for the contexts set and four booleans, and nothing else**; calling it "the arbiter" unqualified overstates a five-field comparator (see below)
- **Docs-only PRs**: Only Secret Scan + Markdown Lint (from `docs-only.yml`) — plus `Website Skills E2E Gate`, which reports on every PR and auto-passes in seconds when no skills-page paths changed
- **Mixed PRs**: Full CI runs

#### What the branch-protection IaC file does and does not guarantee (SMI-6897 / SMI-6968)

This section carries what used to be a 2,000-character narrative inside the JSON's own `_comment`. It was moved here because that comment is **PUT to GitHub on every `--fix`** — a config payload is the worst place for a dated factual story, since it has no reader who can tell which claims have gone stale.

**`--fix` applies the FILE to GitHub, not the reverse.** It runs `gh api … -X PUT --input <file>`, and a `PUT` replaces the **whole** protection object. A stale file therefore *removes* protection rather than adding it. Measured 2026-10-03: the file had drifted two contexts behind live (`pointer-check`, `Edge Functions Typecheck`), so running `--fix` would have deleted two required checks. The validator is **not wired into CI**, which is why that drift survived unnoticed.

**`--dry-run` compares five fields; `--fix` overwrites eleven.** It checks `contexts`, `strict`, `enforce_admins`, `allow_force_pushes`, `allow_deletions` — and nothing else. So enable a setting in the GitHub UI and the validator reports clean while the next `--fix` silently switches it off. Five previously-absent settings (`required_linear_history`, `block_creations`, `required_conversation_resolution`, `lock_branch`, `allow_fork_syncing`) are now declared at their live values to make a `--fix` idempotent; do not delete them as redundant defaults, because being written down is the point.

Widening that comparison set is an **ADR-109** change (`scripts/`), so it needs SPARC + plan-review before implementation — it cannot be done as a drive-by fix alongside a data-file edit. Tracked in SMI-6968.

**Two live fields the file still does not declare**, both found by the 2026-10-04 cross-review and tracked in SMI-6968:

- **`required_status_checks.checks`** — live pins **every** context to `app_id: 15368` (GitHub Actions); the count is omitted deliberately, since the mechanism survives a promotion and a tally does not. The file declares only the deprecated `contexts` array, so after a `--fix` the app binding is **re-derived by GitHub's own heuristic from recent status history rather than declared**. Where that heuristic does not reproduce `15368` — a renamed job, a quiet period, a freshly promoted context — the context can land unpinned, at which point a hand-posted commit status via the Statuses API satisfies a required check instead of a real Actions run. Unverified whether the heuristic would in fact preserve `15368` for all 16 today; settling it needs a mutating PUT, and this endpoint has no dry-run, so it belongs on a throwaway repo rather than `main`.
- **`required_signatures`** — live-but-absent, and that is correct: GitHub lists it only in this endpoint's *response* schema and manages it through separate `/protection/required_signatures` endpoints, so a PUT cannot express it and its omission cannot disable signature enforcement. This is the one documented exception to "every live setting must be declared here."

There is **no `$schema` on the file**: the URL it used to carry (`json.schemastore.org/github-branch-protection-rule.json`) 404s as of 2026-10-04, and SchemaStore's catalog has no GitHub branch-protection schema. Nothing validates this file's shape — do not cite a schema as a check.

### Path-Filtered Workflows Cannot Be Required Checks (SMI-5485)

A workflow triggered by `on.pull_request.paths` produces **no check-run at all** on a PR that doesn't touch the listed paths — not a skipped check, an *unreported* one. If that workflow's job is ever added to `required_status_checks.contexts`, every unrelated PR gets stuck on "Expected — waiting for status" forever, because GitHub has nothing to reconcile the requirement against. (Contrast a job that *runs but is conditionally skipped inside* an always-triggered workflow — e.g. a code-tier job in `ci.yml` on a docs-only PR — which GitHub correctly treats as a passed required check.)

The only shape that can be promoted to a required check is **always-report gate**: the workflow triggers on every PR (no `paths` filter), a cheap first job (`changes`) detects relevant changes, a second job (`e2e`) runs conditionally on that output, and a third job (`gate`) `needs: [changes, e2e]` with `if: !cancelled()` and unconditionally reports success or failure — real result when the conditional job ran, success when it was legitimately skipped. See `.github/workflows/website-skills-e2e.yml` (`Website Skills E2E Gate`) for the canonical implementation, including the fail-closed evaluation order (fork PR → Dependabot → changes-job-failure → e2e-success → e2e-legitimately-skipped → else-red) and why the gate job uses `if: !cancelled()` rather than `if: always()` (the latter would report a spurious red during concurrency-cancellation on every force-push, polluting the promotion streak).

### Dependabot Actor Guard (SMI-5485)

Any PR job that depends on repository secrets must exclude `github.actor == 'dependabot[bot]'`. Dependabot PRs are same-repo branches, so they pass the ordinary fork guard (`github.event.pull_request.head.repo.full_name == github.repository`) — but Dependabot-triggered runs receive **no repository secrets**, so a `VERCEL_TOKEN`/`STAGING_SUPABASE_*`-dependent step fails under `set -eu` on every monthly `github-actions` grouped bump. Without this guard and without `continue-on-error`, that failure is a real, misleading red run; with the pre-SMI-5485 `continue-on-error: true` shadow pattern it was worse — a masked invisible-skip that inflated the promotion streak.

Two guard forms, chosen by trigger surface:

- **Bare form** (`github.actor != 'dependabot[bot]'`) — safe only for workflows with **no `schedule:` trigger** (e.g. `website-skills-e2e.yml`, `website-account-e2e.yml`), where the only non-`pull_request` event is `workflow_dispatch` (always a human actor).
- **Event-scoped form** (`github.event_name != 'pull_request' || github.actor != 'dependabot[bot]'`) — **required** for any workflow with a `schedule:` trigger (e.g. `device-login-roundtrip.yml`, `cross-harness-inventory-e2e.yml`). On a scheduled run, `github.actor` is attributed to the last person who edited the workflow file, which can legitimately be `dependabot[bot]` after a merged `github-actions` version bump — a bare actor check would then silently skip the nightly burn-in run, the exact invisible-skip failure class this convention exists to prevent.

### Emergency Bypass

If required checks are stuck or GitHub Actions is down:

1. Verify urgency (production deployment or critical security fix?)
2. Check [GitHub Status](https://www.githubstatus.com/)
3. Navigate to PR, select "Merge without waiting for requirements to be met"
4. Add comment explaining bypass reason

`enforce_admins: false` allows admin bypass during emergencies.

### Troubleshooting

**"Required checks not found"**: Someone renamed a job without updating branch protection. Fix: update `.github/branch-protection.json` and re-apply.

**All PRs blocked after workflow changes**: Required check name no longer exists. Use emergency bypass, then update config.

### Configuration Drift Detection

```bash
./scripts/validate-branch-protection.sh
```

### Applying Changes

```bash
gh api repos/Smith-Horn/skillsmith/branches/main/protection -X PUT --input .github/branch-protection.json
```

## Pure-JS Carve-Out (SMI-4647)

One CI job runs on the host runner instead of inside the Docker image: `quality-checks` (Quality Checks — bundles ESLint, Prettier, `tsc`, and `audit:standards` since SMI-4908). It is exempt from the project-wide Docker-first directive because its import closure contains zero native bindings. A second carved-out job, `code-review`, was retired in SMI-7174.

### Why

`Build Docker Image` adds ~5 min to first-feedback wall-clock. Pre-carve-out, these jobs all gated on `needs: docker-build` despite never loading `better-sqlite3` / `onnxruntime-node`. Dropping the gate lets them start at T+0 alongside `secret-scan` and `package-validation`.

### Pattern (must match exactly)

```yaml
quality-checks:
  name: Quality Checks
  # audit:carveout-pure-js — see docs/internal/implementation/smi-4647-pure-js-carveout-and-drift-check.md
  needs: [classify, detect-changes]          # NO docker-build
  steps:
    - uses: actions/checkout@<sha>
      with:
        fetch-depth: 0                        # SMI-4764: audit:standards check 45 diff
    - name: Unlock git-crypt
      ...
    - uses: actions/setup-node@<sha>
      with:
        node-version: ${{ env.NODE_VERSION }}
        cache: 'npm'
    - run: npm ci --ignore-scripts            # skips native postinstall
    - run: npm run lint                       # then format:check / typecheck / audit:standards
```

The audit step runs `bash scripts/ci-code-review.sh audit-report.json` (SMI-7174), which exits with the audit's own exit code and writes the SMI-1826 report. Two report-only steps follow, both `continue-on-error` so they can't fail this required job: the `audit-report` artifact (renamed from `code-review-report`, 7 days) and a job-page summary table. The report's counts come from a file the audit writes (`AUDIT_SUMMARY_FILE`), never from log text, because the log carries PR-description text. `audit:standards` Check 78 fails the job if its checkout can't resolve the PR's merge-base.

The `code-review` job, which ran the same audit on a locked tree after `quality-checks` and the package tests, was retired in SMI-7174. CI now has no locked-tree audit run; locked trees remain local runs and fork PRs.

Convention precedent: `release-cadence.yml:84` and the `package-validation` job in `ci.yml`. New carve-out jobs MUST match the same `setup-node` SHA, `cache: 'npm'`, and `--ignore-scripts` flag.

### CI graph after carve-out

```mermaid
graph LR
  detect-changes --> classify
  detect-changes --> secret-scan
  detect-changes --> package-validation

  classify --> docker-build
  secret-scan --> docker-build
  package-validation --> docker-build

  classify -.no docker.-> quality-checks

  docker-build --> test
  docker-build --> test-root
  docker-build --> security
  docker-build --> website-build
  docker-build --> build
  docker-build --> fresh-install-test

```

### Drift prevention (Check 38 in `audit-standards.mjs`)

`audit:standards` enforces two invariants:

1. Every job with `needs: docker-build` either invokes `docker run skillsmith-ci:` OR carries the `# audit:carveout-pure-js` marker comment.
2. Every job carrying the marker that invokes `npm run audit:standards` does NOT pass `--only <flag>` for any flag in the native-loading deny-list (initial: `retro-frontmatter`).

Both invariants block CI on violation. The deny-list updates in lockstep when a new `--only` subset adds a lazy import of a native module.

### Branch protection compatibility

SMI-4908 folded the three former carve-out jobs (`Lint`, `Type Check`, `Standards Compliance`) into one `Quality Checks` status check. `.github/branch-protection.json` lists `Quality Checks` in `required_status_checks.contexts` (replacing the three old names). When renaming or re-bundling a required job, update `branch-protection.json` and re-apply via `gh api ... -X PUT` — there is a brief window where merges need admin bypass until the new context name is applied.

## `continue-on-error` Audit (SMI-3217)

Check 21 in `audit-standards.mjs` flags `continue-on-error: true` steps that lack downstream outcome checks — the pattern that caused 18 days of silent zero-data in the now-decommissioned `ab-results.yml` workflow.

### Rules

A step with `continue-on-error: true` must either:

1. Have an `id:` field **and** that id must be referenced downstream via `steps.<id>.outcome`, `steps.<id>.outputs`, or `steps.<id>.conclusion`
2. Be explicitly exempted with `# audit:allow-continue-on-error`

### Exemption Syntax

Add the comment inline or within 3 lines above the `continue-on-error` directive:

```yaml
# Inline (preferred)
continue-on-error: true # audit:allow-continue-on-error — reason

# Above the directive
# audit:allow-continue-on-error — reason
continue-on-error: true
```

Steps with `|| true` in their `run:` block are auto-exempted (intent is clear).

### When to Exempt

- Artifact uploads/downloads (storage quota or missing artifacts)
- Cosmetic PR comments or report generation
- Best-effort cache downloads with npm install fallback

### When NOT to Exempt

- Data-fetching steps where zero/empty results would go unnoticed
- Steps whose failure should change downstream behavior
- API calls without HTTP status or error message checking

## Wave Merge CI Polling (SMI-3010)

When monitoring CI between sequential wave merges, always use `${VAR:-0}` not `$VAR` for `jq | length` results:

```bash
# WRONG — returns "" when statusCheckRollup is empty (checks not yet started)
FAILED=$(gh pr view $PR --json statusCheckRollup \
  --jq '[.statusCheckRollup[] | select(.conclusion == "FAILURE")] | length')
[ "$FAILED" != "0" ] && echo "FAILED"  # "" != "0" is TRUE → false FAILURE

# CORRECT — defaults to 0 when jq returns empty string
FAILED=$(gh pr view $PR --json statusCheckRollup \
  --jq '[.statusCheckRollup[] | select(.conclusion == "FAILURE")] | length')
[ "${FAILED:-0}" != "0" ] && echo "FAILED"
```

**Rule**: Always wait for Wave N CI to show green before starting Wave N+1 rebase. Starting early saves <30s but risks a reflog recovery if Wave N's checks later fail.

## Dependabot Batch Merge Process (SMI-3772, SMI-3773, SMI-3775)

When merging multiple Dependabot PRs in a single session, follow this process to avoid lockfile drift and wasted CI cycles.

### Merge Pacing (SMI-3772)

**Rule**: After every 3–4 PR merges, pause and let pending PRs rebase before continuing.

Dependabot PRs are generated from different lockfile snapshots. Merging them sequentially without pauses accumulates transitive dependency conflicts — particularly in `@smithy/*` chains. The 2026-04-02 batch (14 PRs) required 3 manual lockfile refresh commits because merges outpaced rebases.

**Merge order** (by risk, not PR number):

1. **Wave 1 — GitHub Actions**: No lockfile impact, merge freely
2. **Wave 2 — Safe npm devDeps**: Types-only, minor/patch bumps. Pause after 3–4 merges for rebase cycle
3. **Wave 3 — Medium/high-risk majors**: One at a time, preflight between each

**Lockfile refresh pattern** (when `npm ci` fails after a batch):

```bash
# SMI-6614 (ADR-158; round-2b): print the full ordered refresh sequence
# rather than jumping straight to one step of it — never an ungated
# container `npm install`, which would silently write
# into the HOST tree if any node_modules path isn't mounted with a
# volume-shaped root (SMI-6516/SMI-6520).
( cd <main-checkout-path> && sh scripts/lib/print-deps-refresh-advice.sh <main-checkout-path> )
# then follow the printed steps (includes ./scripts/regen-lockfile.sh)
git add package-lock.json && git commit -m "chore: refresh lockfile after Dependabot batch"
git push
```

**Reference**: [2026-04-02 Dependabot batch merge retro](../../docs/internal/retros/2026-04-02-dependabot-batch-merge-retro.md)

### @smithy/* Lockfile Drift (SMI-3773)

`@smithy/types`, `@smithy/util-*`, and `aws-sdk-client-mock` descendants are transitive dependencies of `@aws-sdk/*` packages in the enterprise package. They cause lockfile conflicts when Dependabot PRs are merged sequentially because:

1. PR A merges → lockfile updated with new `@smithy/*` resolutions
2. PR B (generated before A merged) has a lockfile based on a prior `@smithy/*` snapshot
3. `@dependabot rebase` uses merge-based update — it does NOT regenerate lockfiles for transitive drift
4. Manual lockfile refresh is required

**Pre-batch check** — assess version spread before starting:

```bash
docker exec skillsmith-dev-1 npm ls @smithy/types 2>&1 | head -20
```

If multiple versions appear across dependency chains, expect lockfile conflicts after every 2–3 merges.

### Edge Function Isolation — Dependabot Triage (SMI-3775)

`@supabase/supabase-js` npm bumps do **NOT** affect Supabase Edge Functions.

Edge functions import from Deno ESM URLs pinned at specific versions (e.g., `esm.sh/@supabase/supabase-js@2.47.0`). They are completely independent of the npm lockfile.

**Affected by npm bumps** (test these):

- `packages/core` — caret dep (`^2.78.0`)
- `packages/website` — exact pin (`2.90.1` — verify if Dependabot PR bumps it)
- `tests/e2e/`, `scripts/`

**NOT affected** (skip during triage):

- `supabase/functions/` — Deno ESM, independent of npm

See [edge-function-patterns.md](edge-function-patterns.md) §Third-Party Library Imports for the pinning convention.

### Dependabot lockfile regen — the `jose` optional-peer anchor (SMI-5272)

For a period after the June 2026 triage (SMI-5266), **every** Dependabot recreate failed `npm ci` with `Missing: jose@5.10.0 from lock file`, forcing all dep bumps (#1421/#1423/#1385/#1424 + 8 routine PRs) to be manual consolidated bumps.

**Root cause:** `npm explain jose@5.10.0` → `dev optional peer`. The only edge to that node was `peerOptional jose@^5.0.0 from fastmcp@3.35.0`, reachable solely through optional edges (`ruflo → @claude-flow/cli → agentic-flow → fastmcp`). A full `npm install` speculatively places the optional peer; Dependabot's lockfile regen drops it; `npm ci` then fails. (The tree also carries `jose@6.2.x` at top for `@smith-horn/enterprise` + `@modelcontextprotocol/sdk`, and `jose@5.9.6` under `vercel`.)

**Fix:** a root direct `devDependency` `"jose": "5.10.0"` in `package.json`. This creates a *regular* root edge, so npm hoists `jose@5.10.0` to the top and the `@claude-flow` optional peer dedupes to it — a regular edge that lockfile regen (incl. `npm install --package-lock-only`, Dependabot's mechanism) **cannot** drop. The `6.x` consumers keep a nested `jose@6.2.x` (the v5/v6 split is preserved). Verified: `--package-lock-only` recompute keeps `jose@5.10.0` and `npm ci` stays clean.

**Do not remove the anchor.** `audit:standards` guards it (see the "Dependency anchor: jose" check). Note the related caret-allowlist entry for `jose` (`scripts/audit-standards.mjs` `CARET_RANGE_ALLOWLIST`).

**Why scoped `overrides` were NOT used:** npm `overrides` rewrite *regular* dependency edges and do not reliably reach an optional-peer-only edge (the same class of override-resistance seen with `@astrojs/vercel`'s nested esbuild, SMI-5270). `npm update <pkg>` collapses *hoisted* duplicates but not workspace-nested/optional-peer copies.

**Manual-consolidated-bump fallback** (if the anchor is ever lost or a new optional-peer drift appears): Dependabot recreate can't produce a valid lockfile, so bump the target dep(s) in `package.json` directly, run an **incremental** `npm install` (never a blind `rm package-lock.json` regen — that re-resolves floating `@claude-flow` alpha deps like `agentdb`/`@huggingface/transformers`/`onnxruntime` and diverges), verify `npm ci` clean + `npm audit --omit=dev --audit-level=high` = 0, and open a single consolidated PR with `[skip-impl-check]`.

## Docker BuildKit Cache Policy (SMI-3531, SMI-3539, SMI-3653, SMI-4927)

Three workflows build Docker images with a BuildKit registry cache hosted in
GHCR. All Docker build jobs have a **20-minute timeout** to accommodate cold
builds (~15 min for native module compilation).

**SMI-4927**: the BuildKit cache was migrated from `type=gha` to `type=registry`
(GHCR). The `type=gha` backend shared the 10 GB per-repo Actions cache budget;
its blobs accumulated without bound and LRU-evicted the useful `docker-image-*`
tarball cache. GHCR cache lives outside that budget. Its **tagged** versions are
bounded by overwrite-in-place (each main push moves the tag to a fresh version);
the prior version is left **untagged, not deleted**, so untagged orphans
accumulate and are pruned weekly by `ghcr-cache-prune.yml` (SMI-4933). See
[ci-cache-pressure-fix-v2.md](../../docs/internal/implementation/ci-cache-pressure-fix-v2.md)
and [ghcr-cache-retention.md](../../docs/internal/implementation/ghcr-cache-retention.md).

| Workflow | GHCR cache ref | Mode | Timeout | Purpose |
|----------|----------------|------|---------|---------|
| `ci.yml` | `ghcr.io/smith-horn/skillsmith-buildcache:ci` | `mode=min` | 20 min | PR and push CI |
| `e2e-tests.yml` | `ghcr.io/smith-horn/skillsmith-buildcache:e2e` | `mode=min` | 20 min | End-to-end tests |
| `publish.yml` | `ghcr.io/smith-horn/skillsmith-buildcache:publish` | `mode=min` | 20 min | npm publish |

**Cache lifecycle** (SMI-3653, SMI-4927):

| Trigger | `cache-from` (read) | `cache-to` (write) |
|---------|---------------------|---------------------|
| Push to main | Yes | Yes |
| Pull request (same-repo) | Yes (reads GHCR cache) | **No** |
| Pull request (fork) | No — GHCR login skipped, cold build | No |
| `workflow_dispatch` from main | Yes | Yes |
| `workflow_dispatch` from branch | Yes | No |

Only main-branch pushes write the GHCR cache. PR branches read it via
`cache-from` but never write. `cache-to` is gated main-only via an env-var
(`CACHE_TO`) set conditionally in a prior step (SMI-3653 pattern, preserved).

**Fork PRs**: the `Log in to ghcr.io` step is guarded with
`github.event.pull_request.head.repo.fork != true` — fork PRs run with a
read-only `GITHUB_TOKEN` that has no `packages:` scope. With the login skipped,
`cache-from: type=registry` against the private package is a non-fatal cache
miss and the fork PR cold-builds.

**Latency note**: the first PR opened after a lockfile change merges to main —
but before main's post-merge CI build completes (~6 min) — may see a longer
Docker build because the GHCR cache is stale.

**Dual-layer cache architecture** (ci.yml only):

ci.yml uses two cache mechanisms in sequence:

1. **Mechanism 1** (`actions/cache@v5`): keyed on a hash of `Dockerfile`,
   `package-lock.json`, `.dockerignore`, and `.nvmrc`. On hit, loads a pre-built
   image tarball and skips the Docker build entirely. On miss, falls through to
   mechanism 2. This tarball cache stays in the GHA cache budget.
2. **Mechanism 2** (`build-push-action` with the GHCR BuildKit registry cache):
   runs the full Docker build using the GHCR layer cache.

E2E and publish workflows only use mechanism 2 (no `actions/cache` tarball
layer). E2E PR builds therefore rely entirely on the GHCR BuildKit cache — if
it is stale, E2E gets a cold build (~6 min).

**Key decisions**:

- One GHCR package (`skillsmith-buildcache`), three tags (`ci`/`e2e`/`publish`)
  isolate each workflow's cache. Each main push moves its tag to a fresh
  version, so the **tagged** set stays at ~3 layer-sets regardless of run count.
  The prior version is left untagged (not deleted), so untagged orphans
  accumulate — `ghcr-cache-prune.yml` (SMI-4933) prunes them weekly.
- All workflows use `mode=min` (final image layers only). `mode=max` was
  trialed for CI in PR #344 (SMI-3539) but rolled back in SMI-3547 after 72h
  verification showed cache pressure. The marginal benefit (~3–5 min on ~1–2
  lockfile-change builds/week) did not justify the eviction risk.
- `cache-to` carries `image-manifest=true,oci-mediatypes=true` (export-side
  only) — GHCR requires an OCI image manifest for the cache artifact.

**GHCR package linking**: a package created by a workflow's `GITHUB_TOKEN` (as
`cache-to` does on the first main push) is **auto-linked** to the source repo —
GitHub sets the package's `repository` to `smith-horn/skillsmith` and the repo's
Actions inherit access, so same-repo PR `cache-from` resolves with no manual
step. The package is private; that is expected and fine for same-repo CI.
Verified for `skillsmith-buildcache` on 2026-05-16 (SMI-4927). Manual linking is
only a **fallback**: if `cache-from` ever 401s, open
`github.com/orgs/smith-horn/packages/container/skillsmith-buildcache/settings`
→ "Manage Actions access" → add `smith-horn/skillsmith` with the **Write** role.

**GHCR cache troubleshooting**:

| Symptom | Cause | Fix |
|---------|-------|-----|
| `401 Unauthorized` on `cache-from` | GHCR package not linked to the repo, or wrong visibility | Link the package (see "GHCR package linking" above) |
| `cache-to` denied / `403` | Job missing `packages: write` permission | Add `packages: write` to the build job's `permissions:` block |
| Fork PR always cold-builds | Expected — GHCR login is skipped on fork PRs | None; this is by design |
| Untagged version count growing past ~3 | Weekly prune disabled, never ran, or 403 on missing Admin role | Check `ghcr-cache-prune.yml` Actions history; confirm the package's "Manage Actions access" grants `smith-horn/skillsmith` the Admin role; re-run via `workflow_dispatch` |

**Monitoring commands**:

```bash
# Total GHA Actions cache usage (post-SMI-4927: BuildKit blobs no longer here)
gh api repos/smith-horn/skillsmith/actions/cache/usage

# GHA cache breakdown — should show only docker-image-*, pkg-builds-*, npm caches
gh api "repos/smith-horn/skillsmith/actions/caches?per_page=100" --paginate \
  --jq '[.actions_caches[] | {prefix: (.key | split("-")[0:2] | join("-")), size: .size_in_bytes}] | group_by(.prefix) | map({prefix: .[0].prefix, count: length, total_gb: ([.[].size] | add / 1073741824 * 100 | floor / 100)}) | sort_by(-.total_gb) | .[]'

# GHCR BuildKit cache package — versions/tags and size
gh api orgs/smith-horn/packages/container/skillsmith-buildcache/versions \
  --jq '.[] | {tags: .metadata.container.tags, updated: .updated_at}'

# Untagged-orphan count — should stay bounded (ghcr-cache-prune.yml, SMI-4933).
# A count growing past min-versions-to-keep means the weekly prune is not running.
gh api orgs/smith-horn/packages/container/skillsmith-buildcache/versions --paginate \
  --jq '[.[] | select(.metadata.container.tags == [])] | length'

# One-time GHA BuildKit purge (post-migration only — run when no CI in progress).
# IMPORTANT: purge indexes alongside blobs — orphaned indexes create poisoned
# references → "blob sha256:... not found" build failures.
gh api repos/smith-horn/skillsmith/actions/caches --paginate \
  --jq '.actions_caches[] | select(.key | startswith("buildkit-blob") or startswith("index-")) | .id' \
  | xargs -I{} gh api -X DELETE repos/smith-horn/skillsmith/actions/caches/{}
```

- **Cache-status Step Summary** (SMI-3539, SMI-4927): ci.yml and e2e-tests.yml
  docker-build write cache hit/miss and GHCR login status to
  `$GITHUB_STEP_SUMMARY` so PR authors know when a cold build is expected and
  can diagnose a GHCR registry-pull failure.

## Artifact Retention Policy (SMI-3531)

| Artifact Type | Retention | Rationale |
|---------------|-----------|-----------|
| CI Docker image + node_modules | 1 day | Same-run only; rebuilt each CI run |
| Test results (unit, E2E) | 7 days | Debugging window for flaky tests |
| Security scan reports | 14 days | Forensic timeline; SARIF in GitHub Code Scanning is permanent |
| Publish artifacts | 1 day | Same-run only |

## CodeQL Scope (SMI-3531)

CodeQL runs on push/PR to main with the same `paths-ignore` as `ci.yml` (docs, templates, markdown, LICENSE, issue templates). Weekly scheduled scan (Monday 2 AM UTC) runs unconditionally on all paths — no security coverage regression.

## npm Overrides (Transitive Vulnerability Fixes)

Extracted from CLAUDE.md (SMI-4828). Authoritative guidance on transitive vulnerability fixes via root `package.json` overrides.

- **A flat override does replace an exact-pinned transitive version.** Whether the consumer writes `1.5.2` or `^1.5.2` makes no difference to a transitive edge. What a flat override **cannot** do is conflict with a dependency the **root** `package.json` declares directly: that fails with `EOVERRIDE`, for a caret range as well as an exact pin. The fixture evidence, on npm 10.9.7 and 11.9.0, is in SMI-6891; it measured the root manifest only, and a workspace package declaring a compatible spec does not trigger it (the root override `esbuild ^0.28.1` resolves while `packages/cli` declares `0.28.1` as a devDependency); a workspace declaring an incompatible spec is untested. After regenerating, confirm the vulnerable copy is gone from `package-lock.json` itself. Don't trust `npm ls` for this from a worktree, whose symlinked `node_modules` reports everything as extraneous.
- **A flat override can force consumers outside their own declared range, including down, with no warning.** In the fixture it always did. This repo holds one counterexample whose cause is not established: astro kept `vite` 8.x under a global `vite ^7.3.5` before any nested `astro` entry existed (lockfile at `52e44e243^`). So list the consumers whose declared range excludes the pin, record each crossing in `.github/dependency-registry.json`, and read the regenerated lockfile rather than assuming the override applied.
- **A nested override object without a `"."` key shadows the global override of the same name inside its scope.** A fixture shows this (SMI-6891). Deleting or adding a nested block can therefore change resolution for packages it never names, so re-resolve and diff the lockfile when you touch one.
- **Raising a floor the locked version already meets does not move it, and deleting an override may not move anything either.** `npm install --package-lock-only` can even keep a locked entry that no longer satisfies a consumer's range: deleting the `@aws-sdk/xml-builder` override left 3.972.39 under nine consumers declaring `^3.972.40` (SMI-6943). To pull one forward, run `npm update <pkg> --package-lock-only` and read the lockfile diff.
- **Every override needs an entry in `.github/dependency-registry.json`** (SMI-6943): why it exists, the advisory it addresses, any major crossing, and a removal condition (`removeWhen`, recorded prose: Check 76 only requires it to be present and non-empty, it never evaluates whether it holds). Accepted dev-scope advisories live in the same file, each with a tier, owner and expiry. `audit:standards` Check 76 enforces it (SMI-6949, ADR-176): every override needs an entry whose `pin` matches `package.json`, every acceptance's package must be in `package-lock.json` with every install `dev: true` (one production install fails it, and a `devOptional` entry without `dev` counts as production), and an expired acceptance fails CI on and after its expiry date with no opt-out. It does not enforce the owner rules that need live advisory data (fix-now when a patch exists, never accepting R1 with outside input, removing an unused R4 dependency). Check 76 only runs on code PRs, so `.github/workflows/dependency-registry-expiry.yml` re-runs it daily (09:17 UTC, `workflow_dispatch` too) and keeps one `dependency-registry-expiry`-labelled issue open while Check 76 fails or an acceptance is inside its 14-day warn window (the standing R4 "unpinned" warnings are not listed); it closes the issue when clean. The same run reconciles the acceptances against `npm audit --json --package-lock-only` (`node scripts/check-dependency-registry.mjs --reconcile-audit <audit.json>`): an acceptance whose advisory is absent, belongs to another package or has another severity is a failure. An audit advisory with no acceptance is a failure too, unless an install npm reports as **affected** by it is a production install (not `dev: true`; a `devOptional` install without `dev` is production, because the gate's `--omit=dev` audits it): the reconcile takes the affected installs from the report's `nodes` (lockfile paths) and looks each one up in `package-lock.json`, never the package name, because a production copy npm does not report as affected is invisible to the production gate. Such an advisory is printed as informational, naming the production path, and left to the production audit gate, which fails only at high or above (`--audit-level=high`); below-high production advisories appear in the open daily issue's "Informational" section (an informational-only run keeps the issue open without failing the job) and are enforced by no gate. Affected installs that cannot be determined fail closed: no usable `nodes`, a path missing from the lockfile, an unusable lockfile, or dev and production installs under a package whose `via` lists several causes (`nodes` is per package, so it cannot say which installs this advisory affects). An audit report that is missing or unparseable fails too, never reads as clean.
- **A seed lockfile is a separate root, with its own overrides and its own registry section** (SMI-6954, ADR-176 § 6). `scripts/ruflo-seed/package-lock.json` is the only tracked lockfile besides the root one. The Dockerfile's `ruflo` stage builds it from the seed's own `package.json` and lockfile alone, so **no root override applies to it**: measured 2026-10-04, the seed resolves undici 6.28.1 and 7.29.1 against the root's `^7.30.0` pin, and picomatch 2.3.2 against the root's `^4.0.4`. The seed fixes advisories with the `overrides` in its own `package.json`, and each one needs an entry under `seeds["scripts/ruflo-seed/package-lock.json"].overrides` in `.github/dependency-registry.json`, in the same shape as a root entry. Its accepted advisories go under that section's `acceptances` with `scope: "seed"` and tier R3 (90 days), or R4 (180 days) with `pinnedBy`; Check 76 rejects R1 and R2 there, and a seed R4 with only `tracking` fails instead of warning. A seed acceptance's package only has to be in the seed lockfile, at any install scope. Check 76 also fails when any tracked `package-lock.json` other than the root has no `seeds` entry. It finds them with `git ls-files`. Where git can't list them, as in a worktree dev container, it falls back to a file scan (skipping only `node_modules`, `.git` and `.worktrees`, so it finds a superset of what git lists apart from those directories; git mode, which CI runs, fails any tracked lockfile under `node_modules/` or `.worktrees/`, and any seeds key containing a control character, as not permitted) and says so in its output; it reports NOT EVALUATED only when both fail. A scan also finds untracked lockfiles, which then need a `seeds` entry too. The daily `dependency-registry-expiry.yml` job audits each seed inside its own directory and reconciles it with `--seed`. Any unaccepted seed advisory fails that job, at any severity and install scope, because no other blocking gate or scheduled npm audit job evaluates the standing seed tree (Dependency Guard checks only the seed dependencies a PR adds or changes, at high or above); it doesn't block PRs (owner decision 4). Dependabot version updates deliberately do not cover the seed (owner decision 3, recorded in `.github/dependabot.yml`); the daily reconcile is the blocking detector; Dependabot alerts also cover the seed manifest, as non-blocking detection (ADR-176 § 6). Every seed override change moves `scripts/ruflo-seed/SEED-MANIFEST.sha256`, which is regenerated on arm64 (`ruflo-seed-digest.yml`). Day-to-day steps: § Operating the seed section below.
- **An override only reaches binaries run from the lockfile tree** (SMI-6944): a global `npm i -g` has no root `package.json`, so none of the root overrides apply to it. Tools in credentialed CI steps run from the lockfile copy after `npm ci`, never from a global install; `scripts/ci/use-lockfile-vercel.sh` is the pattern, and Check 4's `workflow-global-root-dep-install` rule refuses a global install of any repo dependency.
- `ajv`: scoped overrides only (`"parent": { "ajv": "^8.18.0" }`). A global override breaks ESLint (`ajv@6.x` → `8.x` API incompatible).
- `brace-expansion`: a **global** override is correct here, and it deliberately crosses two majors — eleven nested `minimatch` copies declare `^1.1.7`, `^2.0.1` or `^2.0.2` (under `eslint`, `@eslint/eslintrc`, `@ts-morph/common`, `mocha`, `@wdio/config`, `archiver-utils`, `@fastify/static`, `filelist`, `readdir-glob`) and all are forced to 5.x. That is safe because the package's whole public surface is one exported `expand()` function, and ESLint exercises it through `minimatch` on every lint run, so a break would fail `Quality Checks` rather than hide. **So the rule beside `ajv` is not "never global" — it is: before a global override, check whether the consumer uses an API surface the new major changed.** Opposite answers for the two packages, same question.
- **Raise an override's floor, never only the lockfile.** When an advisory lands on a version your caret range already permits, editing the lockfile alone is silently undone by the next regeneration, because the floor still admits the vulnerable version. Five occurrences in 24 hours share this shape — `undici`, `brace-expansion`, `fast-uri`, `ip-address`, `@grpc/grpc-js`; see SMI-6883. Corollary when triaging: `npm audit` reads a live advisory database, so a byte-identical lockfile can pass and then fail hours later with no diff to explain it. A red Security Audit on an untouched lockfile is this, not your branch.
- **After raising a floor, verify the lockfile actually moved — it may not.** Raising `@grpc/grpc-js` from `^1.14.4` to `^1.14.5` and re-running `npm install --package-lock-only --ignore-scripts` left the entry at the vulnerable `1.14.4`, with a single dependent declaring a plain caret `^1.14.3` and no exact pin anywhere. `brace-expansion` re-resolved in the same kind of pass, so the behaviour is not predictable from the edit. Remedy: `npm update <pkg>` (one version change, nothing added or removed), then re-read the lockfile. **A raised floor with an unmoved lockfile passes review and fails the audit** — check `node -e` against `package-lock.json`, never the `package.json` edit alone.
- **Read the advisory's own range, not `npm view <pkg> version`.** `fast-uri`'s dist-tag is `4.2.1`, so "bump to latest" crosses a major and lands in the `ajv` hazard above. The advisory range was `>=3.0.0 <3.1.8` and `3.1.8` exists, so the fix was a patch inside major 3.
- **The recurrence is driven by where the LOCKFILE sits, not by how high the floor is — and a low floor does not protect you.** The decisive case: on `main`, `ip-address` had floor `^10.3.1`, which permitted `10.7.2`, while the lockfile sat at `10.4.0` — three minor versions of unused headroom — and it was vulnerable anyway, because `10.4.0` falls inside the advisory range `<=10.7.0`. npm keeps the locked version on a regeneration rather than re-resolving to the newest the range allows, so a lockfile entry drifts arbitrarily far behind its own caret. **So "raise the floor" is the right remedy for the pin, and it is not a defence against the next advisory: nothing routinely pulls a lockfile entry forward within its range.** That is what Dependabot is for, and it is why this shape recurs despite the ranges already permitting every fix. Sweep pattern: intersect the flat `overrides` keys with `npm audit --json`, and separately list every override whose lockfile version is behind the newest version its own range permits — the second list is the leading indicator, and *lockfile equals floor* is not (it merely means the range was written at today's version).
- `typescript-eslint` is a meta-package — always update `typescript-eslint`, `@typescript-eslint/parser`, and `@typescript-eslint/eslint-plugin` together (they share internal version locks). Dependabot groups them automatically (see `.github/dependabot.yml`).

### When the production audit gate blocks on an advisory

`npm audit` reads a live advisory database, so an unchanged tree can turn red overnight. Take these steps in order and stop at the first that applies. SMI-6942 Wave 2 (owner decision, 2026-10-03) chose this runbook over a production acceptance mechanism. Git history shows 15 repo-wide blocks between 2026-06-11 and 2026-10-02, and in every one either a fixed version existed or the package was build-time.

1. **Reproduce with the gate's own command:** `bash scripts/ci/npm-audit-gate.sh`, not a bare `npm audit`. The helper pins the scope (`--omit=dev`) and neutralises ambient npm config. A dev-inclusive run reports advisories the gate never sees.
2. **If a fixed version exists, fix it. It cannot be accepted (ADR-176 § 2).** Read the advisory's own vulnerable range. If the fix is inside the consumer's declared range, run `npm update <pkg> --package-lock-only` and confirm the lockfile moved. If an override floor admits the vulnerable version, raise the floor. Record the change in `.github/dependency-registry.json`.
3. **If no fixed version exists, find who needs the package:** `npm ls <pkg> --omit=dev --all`. Apply the four-way runtime test (`docs/internal/implementation/smi-6942-security-audit-gate-recurrence.md`, § The runtime question, verified) to each top-level declarer. If every path is build-time, move the declarer to `devDependencies` (SMI-6942 Wave 1, and the `@astrojs/*` move under SMI-6943). Regenerate the lockfile on the host.
4. **If the package is genuinely runtime with no fix, this is the uncovered case.** Remove or replace the dependency. If that can't happen the same day, ask the owner for **named** consent to admin-merge each blocked PR, and cite the GHSA in each PR body. Then open the issue that implements SMI-6942 Wave 2 option B. That design is already written and pre-approved in `docs/internal/implementation/smi-6942-wave2-decision.md`.
5. **Never** run `npm audit fix --force` (in SMI-6942 it installed a five-major astro downgrade). Never push with `--no-verify` without the owner's named consent. Never mutate dependencies inside a worktree container (SMI-6378).

### Operating the seed section

These steps cover the `seeds` section of `.github/dependency-registry.json` (SMI-6954). A failing seed reconcile turns the daily `dependency-registry-expiry` job red and is listed in its issue under "Failing seed reconcile". It does not block PRs. An expired or incoherent seed entry is a Check 76 failure, and that does fail every code PR.

- **Re-run the audit:** `(cd scripts/<seed> && npm audit --json --package-lock-only --offline=false --prefer-offline=false --registry=https://registry.npmjs.org --userconfig=/dev/null) > A.json`, then `node scripts/check-dependency-registry.mjs --reconcile-audit A.json --seed scripts/<seed>/package-lock.json`. `node scripts/check-dependency-registry.mjs --list-seeds` prints the seed keys. Run the audit inside the seed directory: a report from anywhere else fails as "not for" that lockfile.
- **Renew an acceptance:** re-triage it. If it is still unfixed, set a new `accepted` date and an `expires` within the tier ceiling (R3 90 days, R4 180 days with `pinnedBy`). If it is fixed, delete the acceptance.
- **Fix with an override:** add it to the seed's own `package.json` `overrides`, and add its `seeds[...].overrides` entry in the same change. Then regenerate the seed lockfile and `SEED-MANIFEST.sha256` on arm64 (`ruflo-seed-digest.yml`). Root overrides never reach the seed.
- **After regenerating the seed lockfile for any reason:** re-run the audit and reconcile above before merging. Check 76 re-checks the override pins, and checks that every acceptance's package is still in the lockfile.

## Release-PR `Package Validation` (SMI-4530, SMI-4778; corrected by SMI-4920)

**`Package Validation` passes on a release PR and needs no carve-out.** Earlier text here said it "fails by design on `chore/release-*` branches" and that `gh pr merge --admin` was "the correct path". Both halves were wrong, and the second was the dangerous one — it pre-authorised a privilege escalation nobody needs. Evidence lives in SMI-4920 rather than here, so this cannot rot the same way.

The check verifies that every `@skillsmith/<pkg>` dep range is satisfied by an already-published npm version, which is why a release PR once could not pass it. **SMI-4920 fixed that at the source**: the script determines which packages are being released in *this* PR by diffing each `package.json` against the base ref, then accepts a range pointing at a version not yet on npm, logging `not yet on npm, accepted (released in this PR)`.

Two consequences, and the second is the one that bites:

- **Nothing gates on the PR's own branch name.** The script never inspects the head branch — `GITHUB_HEAD_REF`, `GITHUB_REF`, `branch --show-current` and `rev-parse --abbrev-ref` all appear zero times. The one ref it *does* read is `GITHUB_BASE_REF` (the base, defaulting to `main`), purely as the thing to diff against. So the `chore/release-*` pattern described a mechanism that never existed, and naming a branch to match it trips no exemption.
- **A red `Package Validation` on a release PR is a real failure, not an expected one.** The old text invited you to read it as the cost of releasing and reach for `--admin`. Read the step's own log instead: if it is *not* logging `not yet on npm, accepted (released in this PR)` for your bumped packages, something is genuinely wrong — most likely the base-ref diff found no version change, meaning the bump is not where the script is looking.

If you still conclude an admin merge is warranted, that is a **named bypass requiring explicit per-instance consent** — it is not pre-authorised by this file. Do not admin-bypass other failing checks; that is how the SMI-4647 / SMI-4767 incidents started.

## Vitest Split Rationale

**SMI-3502 split rationale**: colocated `packages/*/src/**/*.test.ts` tests run only in `vitest.config.root-tests.ts` (post-merge-verify). Per-package configs use `tests/**/*.test.ts` only — including `src/**` everywhere previously caused CI OOM at 147 files (vs 120 with memory benchmarks excluded).

**SMI-4557 carve-out**: `packages/core/src/analysis/tree-sitter/**/*.test.ts` is included in `packages/core/vitest.config.ts` so PR matrix catches dependabot bumps to `web-tree-sitter` / `tree-sitter-*` deps before merge. Subtree is small (~4 files) and well below SMI-3502's 147-file OOM threshold. Driven by SMI-4556 — 0.26.x bump merged green and broke `post-merge-verify` for ~14 commits before detection.

**SMI-4958 — indexer edge-function tests in `Test (root)`**: the `Test (root)` job runs `npx vitest run scripts/tests supabase/functions` and so already covered `supabase/functions/_shared/**`. The `supabase/functions/indexer/**` exclude in `vitest.config.ts` / `vitest.config.root-tests.ts` previously hid the 24 indexer test files (462 tests) — they ran nowhere in CI and bit-rotted (10 failures discovered locally). SMI-4958 removed that exclude; the indexer suite now runs in `Test (root)` (git-crypt unlocked, Docker). Total `Test (root)` scope is ~128 files / ~2090 tests — under SMI-3502's 147-file OOM ceiling, so no invocation split was needed. `Test (root)` and `Test (root colocated)` were added to `branch-protection.json` `required_status_checks` so the suite blocks merge. The `gitCryptLocked()` guard in `root-tests.ts` still skips all of `supabase/functions/**` on locked CI checkouts (post-merge-verify, fork PRs without the key).

## Docker-First CI Carve-out (SMI-4647)

One pure-JS job runs on the host runner via `actions/setup-node@v7.1.0` + `npm ci --ignore-scripts` + direct execution: `quality-checks` (Quality Checks — bundles ESLint, Prettier, `tsc`, `audit-standards.mjs` since SMI-4908, run through `ci-code-review.sh` for the `audit-report` artifact since SMI-7174, which retired the second carved-out job, `code-review`). It is exempt because its import closure contains zero native bindings. The carve-out lets this job start at T+0 instead of waiting ~5 min on `Build Docker Image`. All other jobs (`test`, `test-root`, `security`, `build`, `website-build`, `fresh-install-test`) remain Docker-bound. New jobs default to Docker; opting into the carve-out requires a `# audit:carveout-pure-js` marker comment, which `audit:standards` Check 38 enforces. Plan: [smi-4647-pure-js-carveout-and-drift-check.md](../../docs/internal/implementation/smi-4647-pure-js-carveout-and-drift-check.md).
