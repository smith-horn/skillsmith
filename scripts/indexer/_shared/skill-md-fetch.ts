/**
 * Shared GitHub SKILL.md fetch helpers
 * @module scripts/indexer/_shared/skill-md-fetch
 *
 * Extracted from `dequarantine-false-positives.ts` (SMI-5165 DRY refactor) so
 * that both the SMI-5161 sweep and the SMI-5165 stale-revalidation sweep share
 * identical URL-parsing and content-fetch logic without duplication.
 *
 * The module is intentionally narrow: URL parsing + GitHub Contents API fetch.
 * No Supabase, no scanning, no side effects.
 */

/** The pieces needed to fetch a skill's SKILL.md via the GitHub Contents API. */
export interface ParsedSkillUrl {
  owner: string
  repo: string
  /** Branch/tag; undefined => repo default branch. */
  ref?: string
  /** Directory containing SKILL.md; '' for repo root. */
  dir: string
  /** GitHub Contents API URL for the SKILL.md file. */
  apiUrl: string
}

/** Public prefix for all GitHub repo URLs indexed by Skillsmith. */
export const GITHUB_PREFIX = 'https://github.com/'

/**
 * Reconstruct the GitHub Contents API URL for a quarantined row's SKILL.md.
 *
 * Handles both stored `repo_url` shapes:
 *  - bare repo `https://github.com/owner/repo` (SKILL.md at root, default branch)
 *  - tree-path `https://github.com/owner/repo/tree/{ref}/{dir...}` (SKILL.md at {dir})
 *
 * `skill_path` is used as a fallback directory when `repo_url` is bare but a
 * path was recorded separately. The first segment after `tree/` is taken as the
 * ref; slashed branch names (rare for indexed skills) would mis-parse and simply
 * 404 → the row stays quarantined (safe; never a false clear).
 *
 * Returns null when the URL is not a parseable github.com repo URL.
 */
export function parseSkillMdUrl(
  repoUrl: string | null,
  skillPath: string | null
): ParsedSkillUrl | null {
  if (!repoUrl || !repoUrl.startsWith(GITHUB_PREFIX)) return null

  const rest = repoUrl.slice(GITHUB_PREFIX.length).replace(/\/+$/, '')
  const segs = rest.split('/').filter(Boolean)
  if (segs.length < 2) return null

  const [owner, repo, ...tail] = segs
  let ref: string | undefined
  let dir = ''

  if (tail[0] === 'tree' && tail.length >= 2) {
    ref = tail[1]
    dir = tail.slice(2).join('/')
  } else if (tail.length === 0 && skillPath) {
    // Bare repo URL but a separate skill_path was recorded.
    dir = skillPath.replace(/^\/+|\/+$/g, '')
  }

  const filePath = dir ? `${dir}/SKILL.md` : 'SKILL.md'

  // Defense-in-depth: a `.`/`..` path segment would let WHATWG URL
  // normalization collapse the path and escape the `/repos/{owner}/{repo}/
  // contents/` prefix, turning a benign-looking repo_url into a request against
  // an arbitrary api.github.com endpoint. GitHub-derived values cannot contain
  // these, so reject (→ parse-failed, row stays quarantined — never a misfetch).
  const segments = `${owner}/${repo}/${filePath}`.split('/')
  if (segments.some((s) => s === '.' || s === '..')) return null

  const query = ref ? `?ref=${encodeURIComponent(ref)}` : ''
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}${query}`

  return { owner, repo, ref, dir, apiUrl }
}

/**
 * Why a 200/403 answer is a file Skillsmith cannot read as SKILL.md content.
 * These are DETERMINISTIC properties of what the repo holds at that path, not
 * rate-limit blips, so they are never `transient` (SMI-7325). `unreadable` is
 * not proof the skill is gone either: callers defer it, they never quarantine.
 */
export type SkillMdUnreadableReason = 'symlink' | 'submodule' | 'dir' | 'not-a-file' | 'too-large'

/**
 * Outcome of a SKILL.md fetch. Callers MUST distinguish `not-found` (a genuine
 * 404 — the file is gone) from `transient` (403 secondary-rate-limit, 429, 5xx,
 * network error, or an unexpected 200 body). A `transient` result must NEVER be
 * treated as "repo gone": doing so would let a rate-limit blip re-tag a live
 * skill as deleted and feed it to the destructive purge (SMI-5165 review).
 *
 * SMI-7325 adds two deterministic kinds, both returned on the FIRST attempt:
 *  - `unreadable`: GitHub answered, but the path is a symlink, submodule,
 *    directory, other non-file entry, or a file over the Contents API's 1 MB
 *    limit (`encoding: "none"` on a 200, or a 403 whose `errors[].code` is
 *    `too_large`).
 *  - `unavailable`: HTTP 451 (blocked for legal reasons). Not a rate limit, so
 *    it is not retried; not proof of deletion either.
 */
export type SkillMdFetch =
  | { kind: 'content'; content: string }
  | { kind: 'not-found' }
  | { kind: 'transient'; status: number }
  | { kind: 'unreadable'; reason: SkillMdUnreadableReason; status: 200 | 403; detail?: string }
  | { kind: 'unavailable'; status: 451 }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Map a non-`file` Contents API `type` (or an array body) to its unreadable reason. */
function unreadableReason(type: string): SkillMdUnreadableReason {
  return type === 'symlink' || type === 'submodule' || type === 'dir' ? type : 'not-a-file'
}

/** True when a 403 body is GitHub's "file too large" error rather than a rate limit. */
function isTooLarge403(body: unknown): boolean {
  const errors = (body as { errors?: unknown } | null)?.errors
  return (
    Array.isArray(errors) &&
    errors.some((e) => (e as { code?: unknown } | null)?.code === 'too_large')
  )
}

/**
 * Classify a 200 body that is NOT a base64 file: array → directory listing;
 * `type !== 'file'` → unreadable/<type> (with `target` / `submodule_git_url` as
 * detail); `type: 'file'` + `encoding: 'none'` → too large. Returns null when
 * the body is a base64 file (or an unrecognised shape, which the caller treats
 * as transient).
 */
function classifyNonContent200(body: unknown): SkillMdFetch | null {
  if (Array.isArray(body)) return { kind: 'unreadable', reason: 'dir', status: 200 }
  if (body === null || typeof body !== 'object') return null
  const b = body as {
    type?: unknown
    encoding?: unknown
    target?: unknown
    submodule_git_url?: unknown
  }
  if (typeof b.type === 'string' && b.type !== 'file') {
    const detail =
      b.type === 'symlink' && typeof b.target === 'string'
        ? b.target
        : b.type === 'submodule' && typeof b.submodule_git_url === 'string'
          ? b.submodule_git_url
          : undefined
    return { kind: 'unreadable', reason: unreadableReason(b.type), status: 200, detail }
  }
  if (b.type === 'file' && b.encoding === 'none') {
    return { kind: 'unreadable', reason: 'too-large', status: 200 }
  }
  return null
}

/**
 * Fetch and decode a skill's SKILL.md via the GitHub Contents API, classifying
 * the result so callers can act safely on rate limits vs genuine 404s.
 *
 * - `200` + valid base64 body → `content`.
 * - `404` → `not-found` (genuinely gone).
 * - `200` + non-file entry or `encoding: "none"` → `unreadable` (SMI-7325), 1 attempt.
 * - `403` with `errors[].code === 'too_large'` → `unreadable/too-large`, 1 attempt.
 * - `451` → `unavailable` (SMI-7325), 1 attempt.
 * - other `403`/`429`/`5xx`/network error → `transient`, retried up to `retries`
 *   times with backoff (honoring `Retry-After` when present). An unexpected 200
 *   body shape is `transient` on the FIRST attempt (never retried).
 *
 * GitHub's secondary rate limit returns `403` *without* consuming core quota, so
 * a large sweep can see many `403`s even with quota remaining — hence the
 * explicit `transient` classification.
 */
export async function fetchSkillMd(
  parsed: ParsedSkillUrl,
  headers: Record<string, string>,
  retries = 2
): Promise<SkillMdFetch> {
  for (let attempt = 0; ; attempt++) {
    let res: Response
    try {
      res = await fetch(parsed.apiUrl, { headers })
    } catch {
      if (attempt < retries) {
        await sleep(500 * 2 ** attempt)
        continue
      }
      return { kind: 'transient', status: 0 } // network error
    }

    if (res.status === 404) return { kind: 'not-found' }

    // SMI-7325: 451 is neither a rate limit nor a deletion. Checked before the
    // retry branch so it is not retried (3 attempts per row, every run).
    if (res.status === 451) return { kind: 'unavailable', status: 451 }

    if (res.status === 200) {
      const raw: unknown = await res.json()
      const deterministic = classifyNonContent200(raw)
      if (deterministic) return deterministic
      const body = (raw ?? {}) as { content?: string; encoding?: string }
      if (typeof body.content !== 'string' || body.encoding !== 'base64') {
        // Unexpected 200 shape — treat as transient (never a false "gone").
        return { kind: 'transient', status: 200 }
      }
      // Contents API base64 payloads are newline-wrapped.
      return {
        kind: 'content',
        content: Buffer.from(body.content.replace(/\n/g, ''), 'base64').toString('utf-8'),
      }
    }

    // SMI-7325: a 403 whose body says `too_large` is the Contents API refusing a
    // file over 1 MB — deterministic, so not retried. Every other 403 is a rate
    // limit. The body read is best-effort: a non-JSON or body-less 403 is a rate limit.
    if (res.status === 403) {
      try {
        if (isTooLarge403(await res.json())) {
          return { kind: 'unreadable', reason: 'too-large', status: 403 }
        }
      } catch {
        // not JSON — fall through to the transient/retry path
      }
    }

    // 403 / 429 / 5xx — transient; back off and retry.
    if (attempt < retries) {
      const retryAfter = Number(res.headers.get('retry-after'))
      await sleep(
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt
      )
      continue
    }
    return { kind: 'transient', status: res.status }
  }
}
