/**
 * SMI-7338 D-1: `--target <name>` is a build stage name for the docker build
 * subcommands only (`docker build`, `docker buildx|image|builder build`),
 * read at argv[1]/argv[2]. Plan: docs/internal/implementation/
 * smi-7338-ruflo-host-guard-container-confined.md § 1 (option 1b).
 *
 * Before D-1, `checkBareNameInversion` (H4b) denied `docker build --target
 * ruflo …` because the bare `ruflo` token followed a flag it did not know
 * took a value, while `--target=ruflo` (one token) was allowed. Each row
 * asserts the action AND the predicate, so a deny that moves to a different
 * predicate fails its row.
 */
import { describe, expect, it } from 'vitest'

import { decide } from '../ruflo-host-guard.mjs'

function verdictOf(command: string): { action: string; label: string | null } {
  const result = decide({ tool_name: 'Bash', tool_input: { command } }, {})
  const reason = result.json?.hookSpecificOutput?.permissionDecisionReason ?? ''
  return {
    action: result.action,
    label: result.action === 'deny' ? (/\] ([A-Za-z0-9-]+):/.exec(reason)?.[1] ?? '?') : null,
  }
}

const IMG = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

const CASES: Array<[string, 'allow' | 'deny', string | null, string]> = [
  // --- D-1 allows: the build subcommands ---
  ['B1 build --target ruflo', 'allow', null, 'docker build --target ruflo --iidfile /tmp/a.iid .'],
  ['B2 build --target=ruflo', 'allow', null, 'docker build --target=ruflo --iidfile /tmp/a.iid .'],
  [
    'B3 buildx build --target ruflo',
    'allow',
    null,
    'docker buildx build --target ruflo --load --iidfile /tmp/a.iid .',
  ],
  ['B4 image build --target ruflo', 'allow', null, 'docker image build --target ruflo .'],
  [
    'B5 build -f Dockerfile --target ruflo',
    'allow',
    null,
    'docker build -f Dockerfile --target ruflo --iidfile /tmp/a.iid .',
  ],
  [
    'B6 the re-audit 1b form with || exit 1',
    'allow',
    null,
    'docker build --target ruflo --iidfile /tmp/a.iid . || exit 1',
  ],
  ['B7 builder build --target ruflo', 'allow', null, 'docker builder build --target ruflo .'],
  // --- `--target` outside a build subcommand stays a bare-name denial ---
  ['P34 run --target ruflo', 'deny', 'H4b', `docker run --target ruflo ${IMG}`],
  ['P34b buildx bake --target ruflo', 'deny', 'H4b', 'docker buildx bake --target ruflo'],
  ['P34c image ls --target ruflo', 'deny', 'H4b', 'docker image ls --target ruflo'],
  [
    'P34e docker-compose build --target ruflo',
    'deny',
    'H4b',
    'docker-compose build --target ruflo',
  ],
  [
    'P34f docker compose build --target ruflo',
    'deny',
    'H4b',
    'docker compose build --target ruflo',
  ],
  ['P34g buildx b alias --target ruflo', 'deny', 'H4b', 'docker buildx b --target ruflo .'],
  [
    'P34d container run --target ruflo',
    'deny',
    'H4b',
    `docker container run --target ruflo ${IMG}`,
  ],
  // --- a docker global option before the subcommand falls through (plan § 1, 1b) ---
  ['P47 --context before build', 'deny', 'H4b', 'docker --context other build --target ruflo .'],
  ['P47b -H before build', 'deny', 'H4b', 'docker -H unix:///x build --target ruflo .'],
  // --- only the --target VALUE is exempt; other bare names in a build still deny ---
  ['C1 build --tag ruflo', 'deny', 'H4b', 'docker build --tag ruflo .'],
  ['C2 build -t ruflo', 'deny', 'H4b', 'docker build -t ruflo .'],
  ['C3 build context dir named ruflo', 'deny', 'H4b', 'docker build --target ruflo ruflo'],
  [
    'C4 build --build-arg X=ruflo (H8, SMI-7048)',
    'deny',
    'H8',
    'docker build --build-arg X=ruflo --target ruflo .',
  ],
  // --- controls ---
  ['C5 npx ruflo', 'deny', 'H5', 'npx ruflo --version'],
  ['C6 docker run image ruflo', 'deny', 'H4b', 'docker run --rm image ruflo memory store'],
  ['P35 build then ; npx ruflo', 'deny', 'H5', 'docker build --target ruflo . ; npx ruflo'],
  [
    'C7 compose --profile ruflo (existing label flag)',
    'allow',
    null,
    'docker compose --profile ruflo up -d',
  ],
]

describe('SMI-7338 D-1: --target is a build stage name for build subcommands only', () => {
  it.each(CASES)('%s -> %s %s', (_id, action, label, command) => {
    expect(verdictOf(command)).toEqual({ action, label })
  })
})
