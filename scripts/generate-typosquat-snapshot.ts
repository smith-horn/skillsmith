#!/usr/bin/env npx tsx
/**
 * SMI-6033 Wave 1 (Gap 7): generate the checked-in, build-time typosquat
 * reference-name snapshot consumed by `skill_validate`
 * (`packages/mcp-server/src/tools/validate-typosquat-scan.ts`).
 *
 * `skill_validate` is fully offline by design (no network/DB import — see
 * `validate.ts`'s header) and stays that way; an edge-function cron can't
 * write into an already-published npm package, so this is a release-time
 * generator instead of a live query. Regeneration is a step in the release-prep
 * flow: `scripts/prepare-release.ts` Step 5.6 calls
 * `ensureTyposquatSnapshot()` (`scripts/lib/release-typosquat-snapshot.ts`),
 * which invokes `generateTyposquatSnapshot()` below when Supabase credentials
 * are present and otherwise HARD-FAILS the release if the checked-in snapshot
 * is empty or stale. Days-to-weeks staleness is acceptable for a warn-tier,
 * medium-capped detector whose reference set churns slowly; a permanently
 * EMPTY snapshot is not — that silently disabled the whole `skill_validate`
 * typosquat check, which is exactly the failure this wiring exists to prevent.
 *
 * Runs the SAME query as the indexer's live reference-list builder
 * (`scripts/indexer/typosquat-reference.ts`) by calling that module's
 * `fetchTyposquatReferenceSet()` directly — one query implementation, two
 * consumers (indexer batch runs vs. this one-shot release-time snapshot).
 *
 * Deviation from the plan doc's literal "Node Postgres client" wording
 * (`docs/internal/implementation/smi-6033-clawhavoc-scanner-gaps.md`, Gap 7 §
 * "Files"): the plan's own `scripts/pooler-psql.sh` reference is a raw
 * `psql`-via-Docker script, and the repo has no *working* Node Postgres
 * client dependency — `scripts/run-sql.ts` imports the `pg` npm package, but
 * `pg` is not actually present in package.json/package-lock.json (verified:
 * zero hits for `"pg"` in either), so that script cannot currently run.
 * Adding a new dependency here would need an `npm install` + lockfile
 * regen this pass cannot perform. `@supabase/supabase-js` (already an
 * installed, working dependency used throughout `scripts/indexer/`) reaches
 * the exact same `skills` table via the existing `SUPABASE_URL` +
 * `SUPABASE_SERVICE_ROLE_KEY` admin-client convention
 * (`scripts/indexer/_shared/supabase.ts`), which every other host-side
 * Supabase script in this repo (`scripts/verify-quality.ts` et al.) already
 * uses instead of a direct Postgres wire-protocol connection.
 *
 * SMI-7279 D5: the generator refuses to write a list whose size moved past the
 * guards (`checkSnapshotSizeGuards`) unless the matching count-exact override
 * (`--allow-shrink=<N>` / `--allow-growth=<N>`) is given. It also calls the
 * STRICT builder, so a failed or partial query fails the run instead of
 * shrinking the list.
 *
 * Usage (host tool — requires SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY via Varlock):
 *   varlock run -- npx tsx scripts/generate-typosquat-snapshot.ts [--output <path>] [--allow-shrink=N] [--allow-growth=N]
 */

import { readFileSync, writeFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { fetchTyposquatReferenceSet } from './indexer/typosquat-reference.ts'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

/** Checked-in snapshot consumed by skill_validate's offline typosquat check. */
export const SNAPSHOT_PATH = join(
  __dirname,
  '..',
  'packages',
  'mcp-server',
  'src',
  'assets',
  'typosquat-reference-snapshot.json'
)

export interface TyposquatReferenceSnapshot {
  generatedAt: string
  source: string
  names: string[]
}

/** Env var names the generator requires (surfaced in error messages/callers). */
export const REQUIRED_ENV_VARS = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'] as const

/** The canonical way to run this generator, quoted verbatim in error messages. */
export const GENERATE_COMMAND = 'varlock run -- npx tsx scripts/generate-typosquat-snapshot.ts'

/** SMI-7279 D5: refuse when more than this fraction of the previous names would drop out. */
export const MAX_SHRINK_FRACTION = 0.05
/** SMI-7279 D5: refuse when the list's net size would grow by more than this fraction. */
export const MAX_GROWTH_FRACTION = 1
/** SMI-7279 D5: refuse a list longer than this (a lost filter returns every registry name). */
export const MAX_SNAPSHOT_NAMES = 5000

/**
 * Names in the snapshot being replaced. A MISSING file is a legitimate first run
 * (`[]`). A file that is present but unreadable, unparseable or without a string
 * `names` array THROWS: returning `[]` there would switch both size guards off
 * on exactly the corrupt input they exist to catch.
 */
function readPreviousNames(path: string): string[] {
  const fail = (cause: string): never => {
    throw new Error(`Cannot read the previous typosquat snapshot at ${path}: ${cause}`)
  }
  let raw: string
  try {
    raw = readFileSync(path, 'utf-8')
  } catch (err) {
    // Only "no such file" is a first run. existsSync() would also report false
    // for a permission error on the path, which must not switch the guards off.
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return []
    return fail(`unreadable (${err instanceof Error ? err.message : String(err)})`)
  }
  let parsed: { names?: unknown }
  try {
    parsed = JSON.parse(raw) as { names?: unknown }
  } catch (err) {
    return fail(`not valid JSON (${err instanceof Error ? err.message : String(err)})`)
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    !Array.isArray(parsed.names) ||
    !parsed.names.every((n) => typeof n === 'string')
  ) {
    return fail('`names` is not an array of strings')
  }
  return parsed.names as string[]
}

/**
 * SMI-7279 D5: compare the new name list with the one it replaces. Returns one
 * message per tripped guard that has no matching count-exact override; an empty
 * array means the write may proceed. The override passes only when the actual
 * count equals it, so a flag copied from an earlier release never silently
 * waves through a different change.
 */
export function checkSnapshotSizeGuards(
  previous: readonly string[],
  next: readonly string[],
  overrides: { allowShrink?: number; allowGrowth?: number } = {}
): string[] {
  const nextSet = new Set(next)
  const dropped = previous.filter((n) => !nextSet.has(n))
  const netGrowth = next.length - previous.length
  const problems: string[] = []

  if (previous.length > 0 && dropped.length > previous.length * MAX_SHRINK_FRACTION) {
    if (overrides.allowShrink !== dropped.length) {
      const pct = ((dropped.length / previous.length) * 100).toFixed(1)
      problems.push(
        `Shrink guard: ${dropped.length} of ${previous.length} previous names (${pct}%) would drop out ` +
          `(limit ${MAX_SHRINK_FRACTION * 100}%). Dropped, for example: ${dropped.slice(0, 8).join(', ')}. ` +
          `If that is expected, re-run with --allow-shrink=${dropped.length}.`
      )
    }
  }

  const grewTooFast = previous.length > 0 && netGrowth > previous.length * MAX_GROWTH_FRACTION
  if ((grewTooFast || next.length > MAX_SNAPSHOT_NAMES) && overrides.allowGrowth !== netGrowth) {
    problems.push(
      `Growth guard: the list would go from ${previous.length} to ${next.length} names ` +
        `(net ${netGrowth >= 0 ? '+' : ''}${netGrowth}; limits: +${MAX_GROWTH_FRACTION * 100}% and ` +
        `${MAX_SNAPSHOT_NAMES.toLocaleString('en-US')} names). A lost filter would return every registry name. ` +
        `If that is expected, re-run with --allow-growth=${netGrowth}.`
    )
  }
  return problems
}

/** Seams for tests and the release flow; every field defaults to today's behaviour. */
export interface GenerateTyposquatSnapshotOptions {
  /** Supabase client to query. Default: built from SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY. */
  client?: SupabaseClient
  /** Where to write the snapshot. Default: `SNAPSHOT_PATH`. */
  outputPath?: string
  /** Names of the list being replaced. Default: read from `previousPath`. */
  previousNames?: readonly string[]
  /** Snapshot file to read the previous names from. Default: `SNAPSHOT_PATH`. */
  previousPath?: string
  /** Scoped override: pass only when the number of dropped names equals this. */
  allowShrink?: number
  /** Scoped override: pass only when the net growth in names equals this. */
  allowGrowth?: number
}

/**
 * Query the live reference set and write the checked-in snapshot.
 *
 * Exported (rather than living only in `main()`) so `prepare-release.ts` can
 * regenerate in-process via `ensureTyposquatSnapshot()` instead of shelling
 * out — see `scripts/lib/release-typosquat-snapshot.ts`.
 *
 * @throws when SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are absent, or the
 *   query fails. Callers decide whether that is fatal.
 */
export async function generateTyposquatSnapshot(
  options: GenerateTyposquatSnapshotOptions = {}
): Promise<{
  path: string
  count: number
  generatedAt: string
}> {
  const outputPath = options.outputPath ?? SNAPSHOT_PATH
  const supabase = options.client ?? createEnvClient()

  const referenceSet = await fetchTyposquatReferenceSet(supabase)
  const names = [...referenceSet].sort()

  // Never overwrite a populated snapshot with an empty one: an empty `names`
  // array makes `scanTyposquatName()` a permanent no-op, which is precisely
  // the silent-disable bug this asset shipped with before SMI-6033. A query
  // that legitimately returns nothing is indistinguishable here from one that
  // silently degraded, so fail loudly rather than write the no-op.
  if (names.length === 0) {
    throw new Error(
      'Reference-set query returned ZERO names — refusing to write an empty snapshot ' +
        '(an empty snapshot silently disables the skill_validate typosquat check). ' +
        'Check SUPABASE_URL points at prod and that `skills` has installable, non-quarantined rows.'
    )
  }

  const problems = checkSnapshotSizeGuards(
    options.previousNames ?? readPreviousNames(options.previousPath ?? SNAPSHOT_PATH),
    names,
    {
      allowShrink: options.allowShrink,
      allowGrowth: options.allowGrowth,
    }
  )
  if (problems.length > 0) {
    throw new Error(
      `Refusing to write the typosquat snapshot (SMI-7279):\n  ${problems.join('\n  ')}`
    )
  }

  const generatedAt = new Date().toISOString()
  const snapshot: TyposquatReferenceSnapshot = {
    generatedAt,
    source: 'skills.stars+high-trust',
    names,
  }

  writeFileSync(outputPath, JSON.stringify(snapshot, null, 2) + '\n', 'utf-8')
  return { path: outputPath, count: names.length, generatedAt }
}

function createEnvClient(): SupabaseClient {
  const supabaseUrl = process.env.SUPABASE_URL
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error(
      `Missing required environment variables: ${REQUIRED_ENV_VARS.join(' and ')}. ` +
        `Run via: ${GENERATE_COMMAND}`
    )
  }

  return createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  })
}

/** Read `--flag=<non-negative integer>`; undefined when absent. */
function countFlag(args: string[], flag: string): number | undefined {
  const arg = args.find((a) => a.startsWith(`${flag}=`))
  if (arg === undefined) return undefined
  const raw = arg.slice(flag.length + 1)
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} needs a non-negative integer, got "${raw}"`)
  return Number(raw)
}

/**
 * `--output <path>` or `--output=<path>`; undefined when absent. A flag with no
 * value throws: an unset outputPath means the checked-in asset, so a bare
 * `--output` must never fall through to overwriting it.
 */
export function parseOutputFlag(args: string[]): string | undefined {
  const missing = (): never => {
    throw new Error('--output needs a path (for example --output /tmp/snapshot.json)')
  }
  const eq = args.find((a) => a.startsWith('--output='))
  if (eq !== undefined) {
    const value = eq.slice('--output='.length)
    return value ? value : missing()
  }
  const i = args.indexOf('--output')
  if (i < 0) return undefined
  const value = args[i + 1]
  return value && !value.startsWith('--') ? value : missing()
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const { path, count } = await generateTyposquatSnapshot({
    outputPath: parseOutputFlag(args),
    allowShrink: countFlag(args, '--allow-shrink'),
    allowGrowth: countFlag(args, '--allow-growth'),
  })
  console.log(`[generate-typosquat-snapshot] wrote ${count} reference names to ${path}`)
}

// Run only when invoked directly (not when imported by prepare-release/tests).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error('[generate-typosquat-snapshot] failed:', error)
    process.exit(1)
  })
}
