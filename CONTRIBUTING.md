# Contributing to Skillsmith

## Code of Conduct

This project and everyone participating in it is governed by the
[Skillsmith Code of Conduct](CODE_OF_CONDUCT.md). By participating, you agree to
uphold it. Report unacceptable behavior to `support@skillsmith.app`.

## Contribution Scope

Community contributions are welcome in these packages:

| Package | Description |
|---------|-------------|
| `packages/core` | Database, repositories, services (`@skillsmith/core`) |
| `packages/mcp-server` | MCP tools — search, install, recommend, etc. (`@skillsmith/mcp-server`) |
| `packages/cli` | Command-line interface (`@skillsmith/cli`) |
| `packages/website` | Public marketing and docs site |

`packages/enterprise` is maintained internally and not open for external PRs.

Some directories are encrypted with [git-crypt](https://github.com/AGWA/git-crypt) and are only accessible to Smith Horn org members: `.claude/skills/`, `.claude/plans/`, `.claude/hive-mind/`, `supabase/functions/`, and `supabase/migrations/`. If you open one of these files and see binary content, that's expected — not a corruption issue. For bugs or suggestions in those areas, file a GitHub issue rather than a PR.

Not sure if your contribution fits? Open a [GitHub Discussion](https://github.com/smith-horn/skillsmith/discussions) before building — maintainers are happy to advise.

---

## Development Workflow

### Prerequisites

- Docker Desktop running
- Node.js >=22.22.0 (matches Docker dev container `node:22-slim`)
- `LINEAR_API_KEY` in environment (maintainers only - not required for contributors)

### Getting Started

```bash
# 1. Clone the repository (or fork first for contributions)
git clone https://github.com/smith-horn/skillsmith.git
cd skillsmith

# 2. Create your local environment file
cp .env.example .env

# 3. Start Docker container
docker compose --profile dev up -d

# 4. Install dependencies
docker exec -w /app skillsmith-dev-1 sh -c 'sh scripts/lib/node-modules-mount-gate.sh && npm install'

# 5. Run tests to verify setup
docker exec skillsmith-dev-1 npm test
```

`.env.example` is the docker-compose onboarding minimum — it defines just the two variables
`docker-compose.yml` reads from it, both of which default to empty, so they need real values only
for the features that use them. It is not a complete environment; the authoritative, full variable set (types, `@required`,
`@sensitive`) lives in `.env.schema`. `.env` is gitignored — never commit it.

### Maintainer setup (Smith Horn org members)

Smith Horn team members should additionally populate `SKILLSMITH_PROJECT_DIR_ENCODED` in `.env` so
the doc-retrieval memory bind (SMI-4677) resolves to the real host path. The generation one-liner
is documented in `.env.schema` next to the variable definition. External contributors can leave
the placeholder untouched — the dev container starts either way.

### Host-side install (SMI-4672)

`.npmrc` sets `ignore-scripts=true`, which skips lifecycle scripts (`preinstall`, `install`, `postinstall`, `prepare`) on every `npm install` — host or container. The Docker `Dockerfile` explicitly rebuilds native modules and the entrypoint validates them at startup, so the container path is fully covered. The host path needs three follow-ups after a fresh `npm install`:

```bash
# Repair host-side native packages (better-sqlite3 + rollup/esbuild prebuilts).
# Compiles the better-sqlite3 binding for the retrieval-logs writer (SMI-4549)
# and installs the host-platform rollup/esbuild prebuilt packages the pre-push
# host-fallback vitest run needs (SMI-4912). Idempotent — sub-second [skip] on
# subsequent runs.
./scripts/repair-host-native-deps.sh

# If you edit `packages/enterprise/` source locally without committing, refresh
# the Turborepo cache-invalidation sentinel before invoking `npm run build`:
npm run postinstall

# If git hooks don't fire on a fresh clone (worktrees inherit hooksPath from
# create-worktree.sh; main-repo fresh clones may not), set it once:
git config core.hooksPath .husky/_
# OR run husky's setup explicitly:
npm run prepare
```

The doc-retrieval-mcp writer no-ops without `better-sqlite3`'s native binding loaded; SessionStart instrumentation silently disappears for days if you skip the repair script (full retro: SMI-4549). Embeddings and the vector index only run inside Docker, so `onnxruntime-node` and `hnswlib-node` are not part of the host repair scope.

## Linear Integration

Skillsmith uses [Linear](https://linear.app) for issue tracking. Issue IDs follow the pattern `SMI-XXX`.

### For Contributors

External contributors **do not need Linear access**. You can contribute without any Linear API key.

**Reference issues in commits:**

```bash
# Include issue ID for traceability
git commit -m "feat(cache): implement tiered caching (SMI-644)"

# Multiple issues
git commit -m "fix(security): address vulnerabilities (SMI-683, SMI-684)"
```

**Auto-close issues when merged:**

The `Resolves:` syntax automatically closes Linear issues via GitHub webhook:

```bash
git commit -m "feat(auth): implement SSO integration

Resolves: SMI-1234"
```

| Keyword | Effect |
|---------|--------|
| `Resolves: SMI-XXX` | Auto-closes issue when merged to main |
| `Fixes: SMI-XXX` | Same (alias for bug fixes) |
| `Closes: SMI-XXX` | Same (alias) |

> **How it works**: The auto-close feature uses GitHub's webhook integration with Linear. You're not calling Linear's API directly - GitHub processes your commit message and updates Linear using the org's credentials. This means you can reference and close issues without any API access.

### For Maintainers

Maintainers with `LINEAR_API_KEY` can update issues directly:

```bash
# These commands require LINEAR_API_KEY environment variable
npm run linear:done SMI-619      # Mark as done
npm run linear:wip SMI-640       # Mark as in progress
npm run linear:check             # Check issues in recent commits
npm run linear:sync              # Auto-update from last commit
```

**Issue Status Flow:**

```text
Backlog → Todo → In Progress → Done
```

| Action | Command |
|--------|---------|
| Start work | `npm run linear:wip SMI-XXX` |
| Complete work | `npm run linear:done SMI-XXX` |
| After merge | (auto via `linear:sync`) |

## Filing Issues

External contributors file issues via GitHub — **you do not need a Linear account**.
When you click "New Issue" you will see three structured forms:

| Form | Use For |
|------|---------|
| **Bug Report** | Broken or incorrect behavior. Includes reproduction steps, version, environment, logs. |
| **Feature Request** | New functionality or enhancements. Acceptance criteria optional — maintainers add during triage. |
| **Documentation Issue** | Problems in the docs, guides, or README. |

**Security vulnerabilities** must NOT be filed as public issues. Follow
[SECURITY.md](SECURITY.md) and email `security@skillsmith.app` instead. The "New Issue"
page has a contact link that routes you there directly.

**Questions and discussion** should go to
[GitHub Discussions](https://github.com/smith-horn/skillsmith/discussions), not the
issue tracker.

**What happens after you file:** Every form applies a `needs-triage` label automatically.
Maintainers triage new issues into Linear (`SMI-XXX`), add domain labels (`core`, `mcp`,
`cli`, etc.), remove `needs-triage`, and comment the SMI link back on your GitHub issue
so you can track progress. External contributors do not need Linear access — the SMI
link is read-only reference.

## Pull Request Process

1. **Create feature branch**

   ```bash
   git checkout -b feature/smi-xxx-description
   ```

2. **Make changes** (in Docker)

   ```bash
   docker exec skillsmith-dev-1 npm run build
   docker exec skillsmith-dev-1 npm test
   ```

3. **Commit with issue reference**

   ```bash
   git commit -m "feat(module): description (SMI-XXX)"
   ```

4. **Push and create PR**

   ```bash
   git push origin feature/smi-xxx-description
   gh pr create
   ```

5. **(Maintainers only) Update Linear**

   ```bash
   npm run linear:sync           # Requires LINEAR_API_KEY
   npm run linear:done SMI-XXX   # After merge
   ```

> **For contributors**: Steps 1-4 are all you need. Use `Resolves: SMI-XXX` in your commit to auto-close issues when merged.

## Parallel Development with Worktrees

To work on multiple features simultaneously, use [git worktrees](https://git-scm.com/docs/git-worktree):

```bash
# Create a worktree for a feature branch
git worktree add ../skillsmith-my-feature -b feature/smi-xxx-description

# List active worktrees
git worktree list

# Remove a worktree after merging
git worktree remove ../skillsmith-my-feature
```

Each worktree shares the same git history but has an independent working directory and checkout.

## Git Hooks

Skillsmith uses [Husky](https://typicode.github.io/husky/) for git hooks.

### Pre-commit Hook

Runs automatically on every commit:

- Secret scanning
- TypeScript type checking
- Linting and formatting staged files

### Pre-push Hook

Runs before pushing to remote:

- Security test suite
- npm audit (high severity)
- Hardcoded secret detection
- Coverage threshold check

### Pre-rebase Hook

```text
# Example output
⚠️  WARNING: Found unmerged feature branches

  feature/my-work
    └─ 5 commit(s) ahead of main
    └─ Last commit: 2 hours ago
    └─ "feat: implement new feature..."

Consider merging or backing up important work before rebasing.

Options:
  • Merge important branches first: git merge <branch>
  • Create backup tags: git tag backup/<branch> <branch>
  • Skip this check: git rebase --no-verify
```

This hook warns about unmerged feature branches before rebasing to prevent accidental work loss.

## Code Quality

All code must pass these checks before merge:

```bash
# Run all checks (in Docker)
docker exec skillsmith-dev-1 npm run typecheck
docker exec skillsmith-dev-1 npm run lint
docker exec skillsmith-dev-1 npm test
docker exec skillsmith-dev-1 npm run audit:standards
```

Pre-commit hooks will automatically run linting and formatting.

## Releases

Skillsmith publishes four public packages to npm (`@skillsmith/core`, `@skillsmith/mcp-server`, `@skillsmith/cli`, `skillsmith-vscode`) and one private package to GitHub Packages (`@smith-horn/enterprise`).

### Cadence

- **Weekly**: an automated workflow runs every Sunday at 03:00 UTC. If `[Unreleased]` in root `CHANGELOG.md` is non-empty, it opens a version-bump PR using `scripts/prepare-release.ts --all=patch`. Humans review and merge; nothing auto-merges.
- **Threshold**: if root `CHANGELOG.md [Unreleased]` accumulates 15 or more entries mid-week, the same workflow fires early. Threshold is configurable via `UNRELEASED_THRESHOLD` and is expected to fire ~2-3×/month at current shipping velocity.

### `[Unreleased]` expectations

- Every user-visible change (feature, fix, deprecation, security patch, non-trivial perf) gets a one-line entry in root `CHANGELOG.md` under `[Unreleased]` in the matching section (`### Added`, `### Fixed`, `### Changed`, `### Security`, `### Dependencies`).
- Per-package CHANGELOGs (`packages/core/CHANGELOG.md`, etc.) get an `[Unreleased]` entry **only** if the change ships in that package. The root CHANGELOG is the monorepo-wide log; per-package CHANGELOGs are package-specific.
- Reference the Linear issue (`SMI-NNNN`) and PR number in every entry.

### GitHub Release creation

GitHub Releases are created automatically:

1. **CI publish** (the only supported path): `gh workflow run publish.yml -f dry_run=false`. Auth is **OIDC trusted-publisher — no npm token**. On success, a `create-gh-release` job extracts the version's CHANGELOG section and calls `gh release create` per package. Tag convention: `@skillsmith/<name>-v<X.Y.Z>`.
2. **Drift backstop**: a scheduled workflow (`detect-release-drift.yml`) runs hourly and creates any missing GH Releases by comparing `npm view <pkg>` against the latest GH Release tag.

**Local publish is forbidden and impossible — do not use it.** The `prepublishOnly` guard blocks it (SMI-4533); the npm token was revoked (SMI-4540, 2026-05-19); and npm dropped new authenticator/TOTP enrollment (Sept 2025), so `npm login` / `--otp` is a dead end. If CI publish fails, **fix CI** — check the package's npmjs.com Trusted Publisher config. See `.claude/development/publishing-guide.md` and `docs/internal/runbooks/publish-ci-recovery.md`. The only sanctioned manual path is the `SKILLSMITH_PUBLISH_OVERRIDE=SMI-NNNN <rationale>` break-glass in publishing-guide.md (which still requires valid OIDC/registry auth).

Reason: between the local publish and the drift detector's next tick (up to 60 min), users installing from npm see the new version without any release notes discoverable via normal channels. The drift detector is a safety net, not the primary path.

### Website changelog

[skillsmith.app/changelog](https://skillsmith.app/changelog) is generated at build time from the GitHub Releases API. No action required from contributors — releases appear on the website when Vercel rebuilds (usually within minutes of a release being published).

## Internal Documentation

Internal documentation is in a private submodule at `docs/internal/`. Access requires Smith Horn GitHub org membership. The `--recurse-submodules` flag is optional when cloning.

```bash
git submodule update --init          # Init submodule (authorized users only)
```

## Questions?

- **Ask in [GitHub Discussions](https://github.com/smith-horn/skillsmith/discussions)** — the best place for design questions, contributor help, and general discussion. Maintainers respond there.
- **Browse the public docs** at [skillsmith.app/docs](https://skillsmith.app/docs) for architecture overviews and usage guides.
- **File a Documentation Issue** via the GitHub issue form if something in the public docs is missing or wrong.
