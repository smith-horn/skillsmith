// SMI-7298 Wave 3: config for the SPAWNED vitest that runs cases/*.fixture.ts with the REAL shared
// preset (so the production setup-file install path is what is under test). Spawned by
// scripts/tests/ci/encrypted-read-tripwire.test.ts, never collected by a normal run (the files are
// not named *.test.ts and live outside every include glob).
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { sharedTestConfig } from '../../../../vitest.preset'

export default defineConfig({
  root: fileURLToPath(new URL('../../../..', import.meta.url)),
  test: {
    ...sharedTestConfig,
    retry: 0,
    include: ['scripts/tests/fixtures/encrypted-read-tripwire/cases/*.fixture.ts'],
  },
})
