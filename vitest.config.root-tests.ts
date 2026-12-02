// SMI-3502: Config for tests that aren't in any workspace's vitest.config.ts.
// Used by pre-push hook to run root-level tests and colocated src/ tests
// without re-running workspace tests/ directories.
// Colocated src/ tests are here (not in package configs) because adding them
// to core's config caused CI OOM (147 files vs 120 with memory benchmarks).
import { defineConfig } from 'vitest/config'
import { sharedTestConfig } from './vitest.preset'
import { encryptedTestExcludes } from './vitest.git-crypt-excludes'

// SMI-4221 / SMI-7298: whether supabase/functions/** is ciphertext is decided in ONE place,
// vitest.git-crypt-excludes.ts, shared with vitest.config.ts. A vanilla CI checkout without the
// git-crypt key (post-merge-verify.yml, validate-publish-verify.yml) is locked by design and
// declares it through scripts/ci/declare-git-crypt-locked-by-design.sh; pre-push and the ci.yml PR
// matrix unlock first. A CI run that is locked and did NOT declare it throws at config load.
// Ref: SMI-4221, SMI-2672.
const encryptedPathsExcluded = encryptedTestExcludes()

export default defineConfig({
  test: {
    ...sharedTestConfig,
    include: [
      // Root-level tests
      'scripts/tests/**/*.test.ts',
      'supabase/functions/**/*.test.ts',
      // Colocated package tests (src/**/*.test.ts, src/**/*.spec.ts)
      // These are in root config but not in per-package configs
      'packages/*/src/**/*.test.ts',
      'packages/*/src/**/*.spec.ts',
    ],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      // SMI-4777: exclude git-worktree directories. Both forms (dot and no-dot).
      '.worktrees/**',
      'worktrees/**',
      // SMI-4958: the static `supabase/functions/indexer/**` exclude was
      // removed — those tests now run. The gitCryptLocked() guard below still
      // skips all of supabase/functions/** on locked CI checkouts.
      // In locked CI checkouts, supabase/** is git-crypt ciphertext.
      // Pre-push and ci.yml matrix decrypt. Refs: SMI-4221, SMI-2672.
      ...encryptedPathsExcluded,
      // Website tests require Astro tsconfig
      'packages/website/**',
      // VS Code integration tests require the `vscode` module — run via @vscode/test-electron
      'packages/vscode-extension/src/__tests__/integration/**',
    ],
  },
})
