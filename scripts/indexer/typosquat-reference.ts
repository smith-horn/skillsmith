/**
 * Typosquat reference-name list — live query (SMI-6033 Wave 1, Gap 7; SMI-7279)
 * @module scripts/indexer/typosquat-reference
 *
 * Builds the run-scoped `ReadonlySet<string>` consumed by
 * `packages/core/src/security/scanner/typosquat.ts`'s `scanTyposquat()` /
 * `detectTyposquat()`, via `buildTyposquatReferenceList()`
 * (`typosquat-reference-list.ts`). Sources, unioned:
 *
 *  1. Every `skills` name from a VERIFIED (owner, repo) in this indexer's own
 *     `HIGH_TRUST_AUTHORS` (`high-trust-authors.ts` — NOT core's
 *     `HIGH_TRUST_OWNERS` from `signal-of-intent.ts`; the Deno twin of this
 *     file can't import `packages/core`). Read with ONE rpc call,
 *     `typosquat_verified_repo_names(p_repo_urls)`, which matches the verified
 *     repos' base URLs exactly in the database: `author` is not proof of
 *     ownership, and a table query on `repo_url` can't finish inside
 *     PostgREST's 8 s timeout. Quarantined rows stay in: a verified repo's
 *     skill name is worth protecting even when our scanner quarantined it.
 *  2. The top 200 names by repository `stars DESC NULLS LAST` (then `id`) among
 *     `quarantined = false AND installable = true` rows, at most five skills
 *     per repository (`capPerRepository`), read down the ranking with a page
 *     ceiling.
 *  3. `PINNED_REFERENCE_NAMES` (well-known names that are deliberately never
 *     indexed) and the `BRAND_ALIASES` keys.
 *
 * The invariant (SMI-7279): the set is either COMPLETE or ABSENT, never
 * silently partial. The verified-repo rpc returns one row, so no row cap can
 * truncate it; the stars query is keyset-paged (`order stars, id`, `limit
 * 1000`) until an empty page, which is complete whatever `max_rows` is, so it
 * needs no exact count (and an exact count over `skills` times out on prod).
 * The strict builder throws on any query or rpc error, any malformed or empty
 * rpc reply and on the stars page ceiling. `fetchTyposquatReferenceSetSafe` turns a throw
 * into `undefined` plus a structured `typosquat_reference_failed` event; the
 * release-time generator calls the strict builder, so a partial list can never
 * be written.
 *
 * Built ONCE per indexer batch run, not rebuilt per skill — see the plan's
 * Shared-State Audit: the returned `ReadonlySet` is a plain run-local value,
 * never persisted to a cache table or shared across concurrent workers.
 *
 * Twin: `supabase/functions/indexer/typosquat-reference.ts`. The Deno twin
 * cannot import `packages/core`'s `buildTyposquatReferenceList`, so it
 * re-implements the union inline.
 * Parity is enforced by two tests, and only these two:
 * `scripts/tests/indexer/typosquat-reference.twin-parity.test.ts` (same rows
 * in, same requests and rpc calls out, same set out, same `capPerRepository`
 * results) and `parity.test.ts` (the stars query chain,
 * byte-identical). Nothing else compares the two files.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { HIGH_TRUST_AUTHORS } from './high-trust-authors.ts'
import type { SkillMdValidationOptions } from './skill-processor.helpers.ts'
import {
  buildTyposquatReferenceList,
  PINNED_REFERENCE_NAMES,
  type InstalledSkillEntry,
} from '../../packages/core/src/security/scanner/index.js'

/** SMI-6033 Gap 7: top-N cutoff for the stars-ranked popularity source. */
export const TOP_STARRED_REFERENCE_LIMIT = 200

/** SMI-7279 D4: at most this many skills per repository count toward the stars source. */
export const TOP_STARRED_PER_REPOSITORY = 5

/** SMI-7279 D4: page ceiling for the stars source (20 x 1,000 rows). Reaching it throws. */
export const TOP_STARRED_MAX_PAGES = 20

/** PostgREST `max_rows` (supabase/config.toml) — the keyset page size. */
export const REFERENCE_PAGE_SIZE = 1000

/**
 * The verified-repo rpc must match at least this share of the verified repos it
 * was asked about (a RATIO of the input, so it stays right as
 * `HIGH_TRUST_AUTHORS` grows). A key that silently stops matching most repos
 * would otherwise still return a plausible, smaller name list; a couple of
 * verified repos legitimately have no indexed rows.
 */
export const MIN_MATCHED_REPO_RATIO = 0.9

interface PageResult<T> {
  data: T[] | null | undefined
  error: { message: string } | null
}

interface IdRow {
  id: string
}

interface StarredRow extends IdRow {
  author: string | null
  name: string | null
  stars: number | null
  repo_url: string | null
}

/** What the strict builder produced, with the per-source counts the Safe wrapper logs. */
export interface TyposquatReferenceBuild {
  names: ReadonlySet<string>
  /** Distinct names from the verified-repo source. */
  highTrust: number
  /** Verified repos that had rows, as reported by the rpc. */
  matchedRepos: number
  /** Distinct names from the capped stars source. */
  stars: number
  /** Number of pinned names unioned in. */
  pinned: number
}

/**
 * The repo URL before `/tree/`, trailing slashes stripped, lowercased — the
 * same bare-URL rule as `prefetch-existing-skills.ts`.
 */
function bareRepoUrl(url: string | null): string {
  return (url ?? '').split('/tree/')[0].replace(/\/+$/, '').toLowerCase()
}

/**
 * SMI-7279 D4: take rows in the given (stars-ranked) order, at most
 * `perRepository` per bare repo URL, until `limit` distinct names are collected.
 * Returns the accepted rows (one per distinct name), so the result is never
 * longer than `limit` — core's sort-and-slice has nothing to cut.
 */
export function capPerRepository<
  T extends { id?: string; name: string | null; repo_url: string | null },
>(rows: readonly T[], perRepository: number, limit: number): T[] {
  const perRepo = new Map<string, number>()
  const names = new Set<string>()
  const accepted: T[] = []
  for (const row of rows) {
    if (accepted.length >= limit) break
    if (!row.name) continue
    const key = bareRepoUrl(row.repo_url) || `no-repo:${row.id ?? row.name}`
    const used = perRepo.get(key) ?? 0
    if (used >= perRepository) continue
    perRepo.set(key, used + 1)
    const lower = row.name.toLowerCase()
    if (names.has(lower)) continue
    names.add(lower)
    accepted.push(row)
  }
  return accepted
}

/**
 * Keyset-page one query to completion. Throws on an error reply and on the page
 * ceiling, and on an empty first page — never returns a partial read. `isDone` lets the stars source stop
 * once it has what it needs.
 *
 * Deliberately NO exact count. Keyset paging (`gt` the last row's key, `limit`
 * one page) until an EMPTY page is complete whatever PostgREST's `max_rows`
 * is: a short page cannot end the read early, only an empty one can. A count
 * would add nothing, and `count: 'exact'` over the filtered `skills` table
 * takes ~19 s on prod, past PostgREST's 8 s statement timeout.
 */
async function readPages<T extends IdRow>(opts: {
  label: string
  maxPages: number
  fetchPage: (after: T | null) => PromiseLike<PageResult<T>>
  isDone?: (rows: T[]) => boolean
}): Promise<T[]> {
  const rows: T[] = []
  let after: T | null = null
  for (let page = 0; ; page++) {
    if (page >= opts.maxPages) {
      throw new Error(
        `${opts.label}: page ceiling reached (${opts.maxPages} pages, ${rows.length} rows) before the read completed`
      )
    }
    const res: PageResult<T> = await opts.fetchPage(after)
    if (res.error) throw new Error(`${opts.label}: ${res.error.message}`)
    // A successful reply MUST carry an array. `null`/`undefined`/anything else is a
    // malformed reply, not an empty result: treating it as "end of read" would
    // return a smaller set without a throw.
    if (!Array.isArray(res.data)) {
      throw new Error(`${opts.label}: page ${page + 1} returned no data array`)
    }
    const data = res.data
    if (data.length === 0) {
      // An empty FIRST page is a broken filter, not an empty registry: throw, so the
      // stars source can't silently vanish from every run. An empty page after
      // some rows is the normal end of the read.
      if (page === 0) {
        throw new Error(`${opts.label}: no rows returned — the stars query matched nothing`)
      }
      return rows
    }
    rows.push(...data)
    after = data[data.length - 1]
    if (opts.isDone?.(rows)) return rows
  }
}

/**
 * Names from every verified (owner, repo): ONE rpc call, no paging.
 *
 * No PostgREST table query can read these rows both completely and inside the
 * 8 s statement timeout (a `repo_url ILIKE` prefix is a seq scan, ~7 s per repo),
 * so the exact match runs in the database: `typosquat_verified_repo_names`
 * (migration 20261129000000) matches the trigger-maintained `repo_url_canonical`
 * base URL and returns ONE row, `{ names, row_count, matched_repos }`, so `max_rows` cannot
 * truncate it. Any other reply shape is a throw, never a smaller set; so is
 * `row_count = 0` (a wrong key or a lost filter matches nothing) and for
 * `matched_repos` below `MIN_MATCHED_REPO_RATIO` of the repos asked about.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchHighTrustNames(sb: any): Promise<{ names: string[]; matchedRepos: number }> {
  const repoUrls = [
    ...new Set(
      HIGH_TRUST_AUTHORS.map((a) => `https://github.com/${a.owner}/${a.repo}`.toLowerCase())
    ),
  ]
  const label = 'typosquat reference (verified repos rpc)'
  const res: { data: unknown; error: { message: string } | null } = await sb.rpc(
    'typosquat_verified_repo_names',
    { p_repo_urls: repoUrls }
  )
  if (res.error) throw new Error(`${label}: ${res.error.message}`)
  if (!Array.isArray(res.data) || res.data.length !== 1) {
    const got = Array.isArray(res.data) ? `${res.data.length} rows` : typeof res.data
    throw new Error(`${label}: expected exactly one row, got ${got}`)
  }
  const row = res.data[0] as {
    names?: unknown
    row_count?: unknown
    matched_repos?: unknown
  } | null
  if (!row || !Array.isArray(row.names) || !row.names.every((n) => typeof n === 'string')) {
    throw new Error(`${label}: names is not an array of strings`)
  }
  if (typeof row.row_count !== 'number') throw new Error(`${label}: row_count is not a number`)
  if (row.row_count === 0) {
    throw new Error(`${label}: row_count is 0 — no verified-repo rows matched`)
  }
  if (row.names.length === 0) {
    throw new Error(
      `${label}: row_count is ${row.row_count} but names is empty — no names returned`
    )
  }
  if (typeof row.matched_repos !== 'number') {
    throw new Error(`${label}: matched_repos is not a number`)
  }
  const floor = Math.ceil(MIN_MATCHED_REPO_RATIO * repoUrls.length)
  if (row.matched_repos < floor) {
    throw new Error(
      `${label}: only ${row.matched_repos} of ${repoUrls.length} verified repos matched (need at least ${floor})`
    )
  }
  return { names: row.names as string[], matchedRepos: row.matched_repos }
}

/** Rows down the stars ranking until 200 names fill under the per-repository cap. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchStarredRows(sb: any): Promise<StarredRow[]> {
  const rows = await readPages<StarredRow>({
    label: 'typosquat reference (top starred)',
    maxPages: TOP_STARRED_MAX_PAGES,
    isDone: (collected) =>
      capPerRepository(collected, TOP_STARRED_PER_REPOSITORY, TOP_STARRED_REFERENCE_LIMIT).length >=
      TOP_STARRED_REFERENCE_LIMIT,
    fetchPage: (after) => {
      let query = sb
        .from('skills')
        .select('id, author, name, stars, repo_url')
        .eq('quarantined', false)
        .eq('installable', true)
        .not('stars', 'is', null)
        .order('stars', { ascending: false, nullsFirst: false })
        .order('id', { ascending: true })
        .limit(REFERENCE_PAGE_SIZE)
      if (after && after.stars !== null) {
        query = query.or(`stars.lt.${after.stars},and(stars.eq.${after.stars},id.gt.${after.id})`)
      }
      return query
    },
  })
  return capPerRepository(rows, TOP_STARRED_PER_REPOSITORY, TOP_STARRED_REFERENCE_LIMIT)
}

/**
 * Query `skills` for the reference-list source sets and build the combined
 * typosquat reference set, with the per-source counts. STRICT: throws on any
 * query or rpc error, malformed rpc reply or page ceiling. Call ONCE per indexer batch run.
 */
export async function buildTyposquatReference(
  supabase: SupabaseClient
): Promise<TyposquatReferenceBuild> {
  // SMI-4852 convention: the query builder is cast through `any` at the call
  // boundary only (the chained builder type is far narrower than the helpers need).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabaseAny: any = supabase
  const { names: highTrustNames, matchedRepos } = await fetchHighTrustNames(supabaseAny)
  const starredRows = await fetchStarredRows(supabaseAny)
  const installedSkills: InstalledSkillEntry[] = starredRows
    .filter((r): r is StarredRow & { name: string } => Boolean(r.name))
    .map((r) => ({ author: r.author ?? '', name: r.name, installCount: r.stars ?? 0 }))
  const names = buildTyposquatReferenceList({
    highTrustOwnerSkills: highTrustNames.map((name) => ({ author: 'verified-repo', name })),
    installedSkills,
    topInstalledLimit: TOP_STARRED_REFERENCE_LIMIT,
    pinnedNames: PINNED_REFERENCE_NAMES,
  })
  return {
    names,
    highTrust: highTrustNames.length,
    matchedRepos,
    stars: new Set(installedSkills.map((e) => e.name.toLowerCase())).size,
    pinned: PINNED_REFERENCE_NAMES.length,
  }
}

/**
 * Strict builder: the complete reference set, or a throw. The release-time
 * snapshot generator calls this directly.
 */
export async function fetchTyposquatReferenceSet(
  supabase: SupabaseClient
): Promise<ReadonlySet<string>> {
  return (await buildTyposquatReference(supabase)).names
}

/**
 * Fail-soft wrapper around the strict builder for run entrypoints. Call ONCE
 * per run; returns `undefined` (⇒ no typosquat check) instead of throwing.
 *
 * Deliberately fail-soft: typosquat is warn-tier/advisory (SMI-595 `warn` mode
 * caps severity at medium and it can never quarantine alone — see the plan's
 * §9 reconciliation table), so a reference-list query failure must degrade to
 * "no typosquat findings" rather than abort an otherwise-healthy indexer run
 * whose primary job is discovery and quarantine of real threats. The
 * degradation is never silent: a structured event is emitted either way.
 */
export async function fetchTyposquatReferenceSetSafe(
  supabase: SupabaseClient,
  label = 'run'
): Promise<ReadonlySet<string> | undefined> {
  try {
    const built = await buildTyposquatReference(supabase)
    console.log(
      JSON.stringify({
        event: 'typosquat_reference_built',
        label,
        names: built.names.size,
        high_trust: built.highTrust,
        matched_repos: built.matchedRepos,
        stars: built.stars,
        pinned: built.pinned,
      })
    )
    return built.names
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Unknown'
    console.error(JSON.stringify({ event: 'typosquat_reference_failed', label, reason }))
    console.warn(
      `[Typosquat] reference-set build failed — continuing without the typosquat check: ${reason}`
    )
    return undefined
  }
}
/**
 * Merge a run-scoped typosquat reference set into the discovery
 * `validationOptions` bag, in ONE call at the top of a run.
 *
 * This is the single seam that makes the detector actually execute: the scan
 * happens inside `validateSkillMd` -> `scanSkillBundle`, reached from every
 * discovery phase via `checkSkillMdExists`, and all of them forward this same
 * options object. (`runUpsertPhase` only reads the already-populated
 * `validationCache`, so wiring typosquat there would never have run it.)
 *
 * Fail-soft via `fetchTyposquatReferenceSetSafe` — a failed reference-list
 * query yields `undefined` (⇒ no typosquat check), never a thrown run.
 */
export async function withTyposquatReferenceNames(
  supabase: SupabaseClient,
  base: SkillMdValidationOptions
): Promise<SkillMdValidationOptions> {
  return { ...base, typosquatReferenceNames: await fetchTyposquatReferenceSetSafe(supabase) }
}
