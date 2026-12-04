import { join, relative } from 'node:path'
import { expect, it } from 'vitest'
import { lockedSkipReason, readDecrypted } from '../../../lib/git-crypt-lock'
import { TARGET_DIR, records } from './lib/target'

// MEASURED (not assumed): the tripwire does NOT see a migration pulled in with Vite's ?raw suffix,
// because the module loader reads the file in the main process, outside the patched fs functions.
// That is why audit:standards Check 80 names a static import of either tree. The import is dynamic
// here so Check 80 does not name this fixture; the loader is the same either way.
//
// The target is declared ONCE, here, independent of the import expression (Vite needs a literal
// there), and the assertions prove the import loaded exactly this file.
const MIGRATION = join(TARGET_DIR, '001_initial_schema.sql')

it('KNOWN MISS (measured): a migration imported with ?raw is not seen', async (ctx) => {
  const reason = lockedSkipReason(MIGRATION)
  if (reason !== null) return ctx.skip(reason)
  expect(relative(process.cwd(), MIGRATION).startsWith(join('supabase', 'migrations') + '/')).toBe(
    true
  )
  const mod = (await import('../../../../../supabase/migrations/001_initial_schema.sql?raw')) as {
    default: string
  }
  expect(mod.default.length).toBeGreaterThan(0)
  expect(mod.default).toBe(readDecrypted(MIGRATION))
  expect(records()).toHaveLength(0)
})
