/**
 * @fileoverview SMI-7337: classify a failed registry search call and say so in
 * the response, instead of answering from the local DB as if nothing happened.
 *
 * Split from search.ts to keep it under the 500-line gate.
 */

import {
  SkillsmithError,
  ErrorCodes,
  type MCPSearchApiErrorClass as SearchApiErrorClass,
} from '@skillsmith/core'

/**
 * Map an error thrown by `apiClient.search()` to a coarse class.
 *
 * Duck-typed rather than `instanceof`, so a second copy of @skillsmith/core in
 * the dependency tree can't turn every error into `unknown`.
 * - ApiClientError carries `statusCode`.
 * - SkillsmithError carries `code` (quota and invalid-response cases).
 * - The client's timeout is an `AbortError`.
 * - Node's fetch reports a network failure as `TypeError: fetch failed` (refused
 *   connection and DNS failure both, measured on Node 22 against a local
 *   closed port and an unresolvable host; in that probe only the DNS failure
 *   set `cause.code`). Any other TypeError is a bug, not a network problem,
 *   so it stays `unknown`.
 */
const NETWORK_CAUSE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
])

export function classifySearchApiError(error: unknown): SearchApiErrorClass {
  if (!error || typeof error !== 'object') return 'unknown'
  const e = error as {
    code?: unknown
    statusCode?: unknown
    name?: unknown
    message?: unknown
    cause?: { code?: unknown }
  }

  if (e.code === ErrorCodes.NETWORK_QUOTA_EXCEEDED) return 'quota_exceeded'
  if (e.code === ErrorCodes.NETWORK_INVALID_RESPONSE) return 'invalid_response'

  if (typeof e.statusCode === 'number') {
    const status = e.statusCode
    if (status === 401 || status === 403) return 'unauthorized'
    if (status === 429) return 'rate_limited'
    if (status >= 500) return 'server'
    if (status >= 400) return 'client_error'
  }

  // A body that isn't JSON (a captive portal or proxy answering 200 with HTML)
  // reaches here as the SyntaxError from response.json().
  if (e.name === 'SyntaxError') return 'invalid_response'
  if (e.name === 'AbortError') return 'network'
  if (e.name === 'TypeError' && e.message === 'fetch failed') return 'network'
  if (typeof e.cause?.code === 'string' && NETWORK_CAUSE_CODES.has(e.cause.code)) return 'network'
  return 'unknown'
}

const CAUSE_TEXT: Record<SearchApiErrorClass, string> = {
  unauthorized:
    "the registry rejected this client's credentials (HTTP 401/403). If SKILLSMITH_API_KEY " +
    'is set, fix or unset it (it takes precedence over a login); otherwise run ' +
    '`skillsmith login`. Then restart or reconnect the Skillsmith MCP server.',
  rate_limited: 'the registry rate-limited this client (HTTP 429). Wait a minute and retry.',
  quota_exceeded:
    "this account's monthly API quota is used up. See https://skillsmith.app/pricing, or retry after the quota resets.",
  network:
    'the registry could not be reached (network error or timeout). Check the connection and retry.',
  server: 'the registry returned a server error (HTTP 5xx). Retry shortly.',
  invalid_response:
    'the registry returned a response this client could not read. Updating Skillsmith may fix this.',
  client_error: 'the registry rejected the request (HTTP 4xx).',
  unknown: 'the registry call failed for an unclassified reason.',
}

/**
 * Suggestion for a response answered from the local DB because the API call
 * failed. Always set, even with results: the results are a partial local copy,
 * and the agent must not read an empty list as "no such skill exists".
 */
export function buildFallbackSuggestion(
  errorClass: SearchApiErrorClass,
  context: { discoveryOnlyHidden?: number }
): string {
  const lines = [
    `Registry search failed, so these results come only from the local database, ` +
      `which is a partial copy and may be missing skills the registry has. Cause: ${CAUSE_TEXT[errorClass]}`,
  ]
  if (context.discoveryOnlyHidden) {
    lines.push(
      `${context.discoveryOnlyHidden} discovery-only result(s) were hidden by the ` +
        'default installable_only filter — pass installable_only: false to include them.'
    )
  }
  return lines.join(' ')
}

/**
 * Suggestion for an empty offline-mode page, where the API was never called.
 * With a category filter it explains that the local DB can't answer one, and
 * keeps the keyword hint only when there is a query for it to be about.
 */
export function buildOfflineEmptySuggestion(context: {
  category?: string
  hasQuery: boolean
  keywordHint: string
}): string {
  const lines = [
    'Offline mode is on (SKILLSMITH_OFFLINE_MODE or the offlineMode setting), so only the ' +
      'local database was searched. It is a partial copy and may be missing skills the ' +
      'registry has; turn offline mode off to search the registry.',
  ]
  if (context.category) {
    lines.push(
      `The local database matches category "${context.category}" on tags only, so an empty ` +
        'result does not mean the registry has no skills in it.'
    )
  }
  if (context.hasQuery || !context.category) lines.push(context.keywordHint)
  return lines.join(' ')
}

/**
 * Owner decision (SMI-7337, 2026-12-09): a category-filtered search fails
 * loudly when the API call fails. Nothing writes the local `skill_categories`
 * table (SMI-7284), so the local DB matches category on tags only and its
 * answer is usually empty or wrong.
 */
export function categoryUnavailableError(
  errorClass: SearchApiErrorClass,
  category: string,
  cause: unknown
): SkillsmithError {
  return new SkillsmithError(
    ErrorCodes.SEARCH_INDEX_UNAVAILABLE,
    `Registry search failed (${errorClass}), and a category filter can't be answered from ` +
      `the local database, so no results were returned for category "${category}". ` +
      `Cause: ${CAUSE_TEXT[errorClass]}`,
    {
      // Without this, SkillsmithError fills in the generic SEARCH_INDEX_UNAVAILABLE
      // hint ("the index is being updated, try again"), contradicting the message.
      suggestion: CAUSE_TEXT[errorClass],
      details: { errorClass, category },
      ...(cause instanceof Error && { cause }),
    }
  )
}
