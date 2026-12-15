/**
 * Paginated prefetch of existing skill rows — skip-gate + tree-hash cache seed.
 * @module scripts/indexer/prefetch-existing-skills
 *
 * SMI-4861: a single unbounded `.select()` is silently capped by PostgREST's
 * `max-rows` (1000). The indexer prefetch feeds two maps from one query — the
 * SMI-4854 `repo_updated_at` skip-gate and the SMI-4861 tree-hash cache — so
 * this walks the table in `max-rows`-sized pages.
 *
 * SMI-7358: pages are fetched by keyset (`repo_url > <last key seen>`), never
 * by `.range()`. `.range()` becomes SQL `OFFSET`, which re-walks every earlier
 * row of the index on each page, so page N costs O(N) and the walk hit
 * PostgREST's 8 s statement timeout around page 45 of a ~556k-row table
 * (OFFSET 44000 measured at 20.5 s on prod). A keyset page is a bounded index
 * range scan and costs the same at any depth (measured at 8 ms).
 *
 * The walk is deliberately bounded at MAX_PREFETCH_PAGES, about the coverage
 * the OFFSET walk reached before it timed out. A full walk of the table read
 * every row but took 412 s and 453 MB RSS (measured read-only against prod,
 * SMI-7358), and the maps' value is unmeasured: the tree-hash cache path is
 * flag-gated off. Whether to cover the whole table, or look rows up on
 * demand instead, is a separate decision tracked on SMI-7359.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import {
  treeHashCacheKey,
  type TreeHashCache,
  type TreeHashCacheEntry,
} from './high-trust-indexer.ts'

/** PostgREST `max-rows` cap — also the page size for the paginated walk. */
export const PREFETCH_PAGE_SIZE = 1000
/** Bound on the walk: 45 pages = 45,000 rows (see the module doc). Reaching it is logged. */
export const MAX_PREFETCH_PAGES = 45

interface SkillPrefetchRow {
  repo_url: string
  repo_updated_at: string | null
  skill_path: string | null
  tree_hash: string | null
  last_tree_hash_check: string | null
}

export interface PrefetchResult {
  /** repo_url → repo_updated_at, consumed by the SMI-4854 skip-gate. */
  existingRepoUpdatedAt: Map<string, string | null>
  /** (bareRepoUrl, skill_path) → tree-hash entry, consumed by Phase 1. */
  treeHashCache: TreeHashCache
  /** Rows scanned across all pages — surfaced for telemetry. */
  rowsScanned: number
}

/**
 * Load skill rows with a non-null `repo_url`, in ascending `repo_url` order,
 * up to MAX_PREFETCH_PAGES pages of PREFETCH_PAGE_SIZE rows. The result is
 * partial by design once the table is larger than that bound.
 *
 * `repo_url` is unique (`skills_repo_url_key`), so on a table that doesn't
 * change during the walk, `repo_url > lastKey` resumes exactly after the
 * previous page with no row skipped or repeated. The pages are separate
 * requests with no shared snapshot, so a row inserted (or re-keyed) behind
 * the cursor mid-walk is missed, and one re-keyed ahead of it can be seen
 * twice; either way the effect is a skip-gate or cache miss, not a wrong result.
 *
 * Prefetch failure is non-fatal: a partial result just means fewer skip-gate
 * and cache hits this run — correctness is preserved by the downstream fetch.
 */
export async function prefetchExistingSkills(
  supabase: SupabaseClient,
  requestId: string
): Promise<PrefetchResult> {
  const existingRepoUpdatedAt = new Map<string, string | null>()
  const treeHashCache: TreeHashCache = new Map<string, TreeHashCacheEntry>()
  let rowsScanned = 0
  let lastKey: string | null = null
  let complete = false

  for (let page = 0; page < MAX_PREFETCH_PAGES; page++) {
    let query = supabase
      .from('skills')
      .select('repo_url, repo_updated_at, skill_path, tree_hash, last_tree_hash_check')
      .not('repo_url', 'is', null)
    if (lastKey !== null) query = query.gt('repo_url', lastKey)
    const { data, error } = await query
      .order('repo_url', { ascending: true })
      .limit(PREFETCH_PAGE_SIZE)

    if (error) {
      console.error(
        JSON.stringify({
          event: 'repo_updated_at_prefetch_failed',
          error: error.message,
          request_id: requestId,
          page,
          rows_scanned: rowsScanned,
        })
      )
      return { existingRepoUpdatedAt, treeHashCache, rowsScanned }
    }

    const rows = (data ?? []) as SkillPrefetchRow[]
    for (const row of rows) {
      if (!row.repo_url) continue
      existingRepoUpdatedAt.set(row.repo_url, row.repo_updated_at ?? null)
      if (row.tree_hash) {
        // skills.repo_url stores the per-skill URL `…/tree/<branch>/<skillPath>`
        // for multi-skill repos; Phase 1 lookups key on the bare repo URL +
        // skill_path tuple, so strip the suffix here for round-trip parity.
        const bareRepoUrl = row.repo_url.split('/tree/')[0]
        treeHashCache.set(treeHashCacheKey(bareRepoUrl, row.skill_path ?? ''), {
          tree_hash: row.tree_hash,
          last_tree_hash_check: row.last_tree_hash_check,
        })
      }
    }
    rowsScanned += rows.length
    if (rows.length < PREFETCH_PAGE_SIZE) {
      complete = true
      break
    }
    lastKey = rows[rows.length - 1].repo_url
  }

  if (!complete) {
    // Expected while the table exceeds the bound; informational, not an error.
    console.log(
      JSON.stringify({
        event: 'repo_updated_at_prefetch_bounded',
        request_id: requestId,
        max_pages: MAX_PREFETCH_PAGES,
        rows_scanned: rowsScanned,
      })
    )
  }

  return { existingRepoUpdatedAt, treeHashCache, rowsScanned }
}
