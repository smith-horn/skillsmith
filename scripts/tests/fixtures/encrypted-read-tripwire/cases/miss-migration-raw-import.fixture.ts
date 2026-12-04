import { expect, it } from 'vitest'
import { records } from './lib/target'

// MEASURED (not assumed): the tripwire does NOT see a migration pulled in with Vite's ?raw suffix,
// because the module loader reads the file in the main process, outside the patched fs functions.
// That is why audit:standards Check 80 names a static import of either tree. The import is dynamic
// here so Check 80 does not name this fixture; the loader is the same either way.
it('KNOWN MISS (measured): a migration imported with ?raw is not seen', async () => {
  const mod = (await import('../../../../../supabase/migrations/001_initial_schema.sql?raw')) as {
    default: string
  }
  expect(mod.default.length).toBeGreaterThan(0)
  expect(records()).toHaveLength(0)
})
