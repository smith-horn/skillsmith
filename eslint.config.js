import eslint from '@eslint/js'
import tseslint from 'typescript-eslint'
import prettierConfig from 'eslint-config-prettier'
import globals from 'globals'

// Global ignores - must be separate config object with ONLY ignores property
const globalIgnores = {
  ignores: [
    '**/dist/**',
    '**/node_modules/**',
    '**/coverage/**',
    '**/*.d.ts',
    '**/*.js',
    '**/*.cjs',
    '**/*.mjs',
    '!eslint.config.js',
    // Vitest configs import from ../../vitest.preset (outside package rootDir)
    // which tsc/eslint cannot resolve. Vitest uses vite resolution at runtime.
    '**/vitest.config.ts',
    '**/vitest.config.*.ts',
    'vitest.preset.ts',
    // Website uses Astro with its own ESLint config - lint separately
    'packages/website/**',
    // TypeScript template files in .claude/templates/ should be linted
    '!.claude/templates/*.ts',
    // Git worktrees - lint separately within each worktree context.
    // Both the dot-prefix `.worktrees/` (canonical, created by create-worktree.sh)
    // and the no-dot `worktrees/` (ad-hoc parallel sessions; SMI-4777) are ignored.
    '.worktrees/**',
    'worktrees/**',
    // Supabase edge functions use Deno runtime + are git-crypt encrypted in CI
    // Deno files have incompatible module semantics; lint them with deno lint instead
    'supabase/functions/**',
    'supabase/migrations/**',
    // .claude/skills, .claude/plans, .claude/hive-mind moved to private submodule
    // smith-horn/skillsmith-strategy (per-branch refs) in SMI-4829 cutover.
    // ESLint already skips the submodule boundary (uninitialized = empty dir);
    // dependabot PRs without strategy access just see empty mount-points.
    // VS Code extension integration tests use @vscode/test-electron and Mocha globals
    // that aren't represented in the TS project graph; they're executed by the VS Code
    // test runner, not Vitest. Lint them separately if needed.
    'packages/vscode-extension/src/__tests__/integration/**',
    // VS Code extension E2E (SMI-5331): WebdriverIO specs/config under e2e/ use
    // @wdio/* globals + their own tsconfig.e2e.json — not in the package TS project
    // graph that root `eslint .` resolves via parserOptions.project, so they would
    // fail "not in any project". Mirrors the integration-tests precedent above;
    // typed-linted via `typecheck:e2e` instead.
    'packages/vscode-extension/e2e/**',
    // SMI-5456: build-time agent-pack generation script lives beside the package
    // but outside its tsconfig `include` (src/tests only), so it is not in the TS
    // project graph that typed `eslint .` resolves via parserOptions.project and
    // would fail "not in any project". It is run via tsx; its logic (the pure
    // generator) is typechecked in @skillsmith/core and covered by tests.
    'packages/mcp-server/scripts/**',
  ],
}

const tsConfig = tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  prettierConfig,
  {
    files: ['packages/**/*.ts', 'packages/**/*.tsx'],
    ignores: ['packages/website/**'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
      parserOptions: {
        // Exclude website - it uses Astro's tsconfig which requires Astro installed
        project: [
          './packages/core/tsconfig.json',
          './packages/mcp-server/tsconfig.json',
          './packages/cli/tsconfig.json',
          './packages/enterprise/tsconfig.json',
          './packages/vscode-extension/tsconfig.json',
          './packages/doc-retrieval-mcp/tsconfig.json',
        ],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
  {
    // SMI-7282: the MCP server speaks JSON-RPC on stdout, so a console method
    // that writes there (log, info, debug, dir, table, ...) corrupts the
    // protocol stream. @skillsmith/core/stdio redirects them at runtime; this rule
    // keeps new ones from being written. Use console.error/warn or the core
    // logger. The webhook servers are standalone HTTP entry points, where
    // stdout is fine.
    files: ['packages/mcp-server/src/**/*.ts'],
    ignores: [
      'packages/mcp-server/src/**/*.test.ts',
      'packages/mcp-server/src/**/__tests__/**',
      'packages/mcp-server/src/webhooks/**',
    ],
    rules: {
      'no-console': ['error', { allow: ['error', 'warn'] }],
    },
  },
  {
    // SMI-5615 (F4): `packages/core/src/logging/**` and
    // `packages/core/src/telemetry/**` intentionally form a one-directional
    // dependency (telemetry -> logging, via `logging/context.ts`). A
    // `logging/**` file importing from `telemetry/**` would reintroduce the
    // circular import the module split exists to avoid — confirmed sound at
    // plan-audit time (no `logging/*` module imported `telemetry/*`) and
    // guarded here so a future change (e.g. wiring `trackApiError` from
    // inside the logger) can't silently reintroduce the cycle. See
    // docs/internal/implementation/production-error-logging.md §1 / F4.
    files: ['packages/core/src/logging/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/telemetry/*', '**/telemetry/**', '../telemetry/*', '../../telemetry/*'],
              message:
                'packages/core/src/logging/** must not import packages/core/src/telemetry/** (SMI-5615 F4 boundary guard) — this would reintroduce a telemetry<->logging circular import. See docs/internal/implementation/production-error-logging.md.',
            },
          ],
        },
      ],
    },
  }
)

export default [globalIgnores, ...tsConfig]
