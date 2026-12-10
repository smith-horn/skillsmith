/**
 * SMI-7337: when the registry call fails, or the client is offline, the search
 * response says so (`source` + `errorClass`) and never blames the query. A
 * category-filtered search fails loudly instead of falling back, because the
 * local DB can't answer a category filter.
 *
 * These tests drive the REAL core API client with a stubbed `fetch`, so each
 * error class comes from the client's own status/body handling, not from a
 * hand-built error object. The 401 body is the one prod actually returns for a
 * JWT it can't validate (measured 2026-12-09) — the trigger behind SMI-7337.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { SkillsmithApiClient, SkillsmithError, ErrorCodes } from '@skillsmith/core'
import { executeSearch } from '../tools/search.js'
import { classifySearchApiError } from '../tools/search.fallback.js'
import { createSeededTestContext, disposeTestContext, type ToolContext } from './test-utils.js'
import * as LocalSkillSearchModule from '../tools/LocalSkillSearch.js'
import * as SearchHelpersModule from '../tools/search.helpers.js'

/** Prod's response to a bad device-login JWT once the per-IP trial is used up. */
const PROD_BAD_JWT_401 = {
  status: 401,
  body: {
    error: 'Authentication required',
    details: { reason: 'Free trial exhausted (76 requests)', trialUsed: 76, trialLimit: 10 },
  },
}

let seeded: ToolContext

beforeAll(async () => {
  seeded = await createSeededTestContext()
})

afterAll(async () => {
  await disposeTestContext(seeded)
})

/** A context whose apiClient is a real client: no retries, no cache. */
function contextWith(opts: { offlineMode?: boolean; jwtToken?: string } = {}): ToolContext {
  const apiClient = new SkillsmithApiClient({
    baseUrl: 'http://registry.test/functions/v1',
    anonKey: 'anon-test-key',
    jwtToken: opts.jwtToken,
    maxRetries: 0,
    cache: false,
    offlineMode: opts.offlineMode ?? false,
  })
  return { ...seeded, apiClient }
}

function respond(status: number, body: unknown): typeof fetch {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }))
}

const registryRow = {
  id: '0912bf61-c9e2-4710-9a64-51b886c6bd3c',
  name: 'commit-registry-only',
  description: 'A skill only the registry has',
  author: 'registry-author',
  tags: ['git'],
  trust_tier: 'community',
  quality_score: 0.8,
  repo_url: 'https://github.com/registry-author/commit-registry-only',
}

describe('SMI-7337: search marks a local answer and names the cause', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.spyOn(LocalSkillSearchModule, 'searchLocalSkills').mockResolvedValue([])
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('registry answer: source "registry", no errorClass', async () => {
    vi.stubGlobal('fetch', respond(200, { data: [registryRow], meta: { total: 1 } }))
    const result = await executeSearch({ query: 'commit' }, contextWith())

    expect(result.source).toBe('registry')
    expect(result.errorClass).toBeUndefined()
    expect(result.results.map((r) => r.name)).toContain('commit-registry-only')
  })

  it("prod's real bad-JWT 401 (the SMI-7337 trigger) is marked unauthorized, not blamed on the query", async () => {
    const fetchStub = respond(PROD_BAD_JWT_401.status, PROD_BAD_JWT_401.body)
    vi.stubGlobal('fetch', fetchStub)
    const result = await executeSearch(
      { query: 'commit' },
      contextWith({ jwtToken: 'stale-device-login-jwt' })
    )

    expect(fetchStub).toHaveBeenCalledTimes(1)
    expect(result.source).toBe('local-fallback')
    expect(result.errorClass).toBe('unauthorized')
    // Seeded local DB answers 'commit', so the page is non-empty AND still marked.
    expect(result.results.length).toBeGreaterThan(0)
    expect(result.suggestion).toContain('Registry search failed')
    expect(result.suggestion).toContain('skillsmith login')
    // A bad SKILLSMITH_API_KEY outranks a login, so the advice must cover it.
    expect(result.suggestion).toContain('fix or unset it')
    expect(result.suggestion).not.toContain('keyword-based')
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('(unauthorized)'),
      'Authentication required'
    )
  })

  it('per-minute 429 is marked rate_limited', async () => {
    vi.stubGlobal('fetch', respond(429, { error: 'rate_limit_exceeded' }))
    const result = await executeSearch({ query: 'commit' }, contextWith())

    expect(result.source).toBe('local-fallback')
    expect(result.errorClass).toBe('rate_limited')
    expect(result.suggestion).toContain('rate-limited')
  })

  it('monthly-quota 429 is marked quota_exceeded, distinct from rate_limited', async () => {
    vi.stubGlobal(
      'fetch',
      respond(429, { error: 'monthly_quota_exceeded', used: 100, limit: 100, tier: 'community' })
    )
    const result = await executeSearch({ query: 'commit' }, contextWith())

    expect(result.source).toBe('local-fallback')
    expect(result.errorClass).toBe('quota_exceeded')
    expect(result.suggestion).toContain('quota')
  })

  it('network failure is marked network', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed')
      })
    )
    const result = await executeSearch({ query: 'commit' }, contextWith())

    expect(result.source).toBe('local-fallback')
    expect(result.errorClass).toBe('network')
  })

  it('5xx is marked server', async () => {
    vi.stubGlobal('fetch', respond(503, { error: 'unavailable' }))
    const result = await executeSearch({ query: 'commit' }, contextWith())

    expect(result.source).toBe('local-fallback')
    expect(result.errorClass).toBe('server')
  })

  it('an empty fallback page names the cause instead of blaming the query', async () => {
    vi.stubGlobal('fetch', respond(PROD_BAD_JWT_401.status, PROD_BAD_JWT_401.body))
    const result = await executeSearch({ query: 'xyznonexistent123' }, contextWith())

    expect(result.results).toHaveLength(0)
    expect(result.source).toBe('local-fallback')
    expect(result.suggestion).toContain('Registry search failed')
    expect(result.suggestion).not.toContain('single-topic query')
  })

  it('a 200 whose body is not JSON (captive portal) is marked invalid_response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>Sign in to the Wi-Fi</html>', { status: 200 }))
    )
    const result = await executeSearch({ query: 'commit' }, contextWith())

    expect(result.source).toBe('local-fallback')
    expect(result.errorClass).toBe('invalid_response')
  })

  it('a throw AFTER a successful registry answer is an error, not a marked fallback', async () => {
    vi.stubGlobal('fetch', respond(200, { data: [registryRow], meta: { total: 1 } }))
    vi.spyOn(SearchHelpersModule, 'mapApiSkillToSearchResult').mockImplementation(() => {
      throw new TypeError('mapping bug')
    })

    await expect(executeSearch({ query: 'commit' }, contextWith())).rejects.toThrow('mapping bug')
    // With a category filter it must not be reported as a registry failure either.
    await expect(
      executeSearch({ query: 'commit', category: 'ai-ml' }, contextWith())
    ).rejects.toThrow('mapping bug')
  })

  it('a fallback page reports discovery-only rows it hid', async () => {
    vi.stubGlobal('fetch', respond(503, { error: 'unavailable' }))
    const ctx = contextWith()
    const discoveryOnly = {
      skill: {
        id: 'someone/discovery-only',
        name: 'discovery-only',
        description: 'No repository, so not installable',
        author: 'someone',
        tags: ['commit'],
        trustTier: 'community',
        qualityScore: 0.5,
        repoUrl: null,
      },
    }
    vi.spyOn(ctx.searchService, 'search').mockReturnValue({
      items: [discoveryOnly],
      total: 1,
    } as never)
    const result = await executeSearch({ query: 'commit' }, ctx)

    expect(result.source).toBe('local-fallback')
    expect(result.discoveryOnlyHidden).toBe(1)
    expect(result.suggestion).toContain('1 discovery-only result(s)')
  })

  it('offline mode: source "local-offline", no errorClass, API never called', async () => {
    const fetchStub = respond(200, { data: [registryRow], meta: { total: 1 } })
    vi.stubGlobal('fetch', fetchStub)
    const result = await executeSearch({ query: 'commit' }, contextWith({ offlineMode: true }))

    expect(fetchStub).not.toHaveBeenCalled()
    expect(result.source).toBe('local-offline')
    expect(result.errorClass).toBeUndefined()
  })

  it('offline mode with an empty page says only the local DB was searched', async () => {
    vi.stubGlobal('fetch', respond(200, { data: [], meta: { total: 0 } }))
    const result = await executeSearch(
      { query: 'xyznonexistent123' },
      contextWith({ offlineMode: true })
    )

    expect(result.source).toBe('local-offline')
    expect(result.suggestion).toContain('Offline mode is on')
  })

  it('offline mode with an empty category page explains the category limit, not the query', async () => {
    vi.stubGlobal('fetch', respond(200, { data: [], meta: { total: 0 } }))
    const result = await executeSearch({ category: 'science' }, contextWith({ offlineMode: true }))

    expect(result.results).toHaveLength(0)
    expect(result.source).toBe('local-offline')
    expect(result.suggestion).toContain('matches category "science" on tags only')
    expect(result.suggestion).not.toContain('single-topic query')
  })
})

describe('SMI-7337: a category-filtered search fails loudly when the API fails', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.spyOn(LocalSkillSearchModule, 'searchLocalSkills').mockResolvedValue([])
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('throws SEARCH_INDEX_UNAVAILABLE naming the class, and never queries the local DB', async () => {
    vi.stubGlobal('fetch', respond(PROD_BAD_JWT_401.status, PROD_BAD_JWT_401.body))
    const ctx = contextWith({ jwtToken: 'stale-device-login-jwt' })
    const localSearch = vi.spyOn(ctx.searchService, 'search')

    const error = await executeSearch({ category: 'ai-ml' }, ctx).then(
      () => null,
      (e: unknown) => e
    )

    expect(error).toBeInstanceOf(SkillsmithError)
    expect((error as SkillsmithError).code).toBe(ErrorCodes.SEARCH_INDEX_UNAVAILABLE)
    expect((error as SkillsmithError).details).toEqual({
      errorClass: 'unauthorized',
      category: 'ai-ml',
    })
    expect((error as Error).message).toContain('category "ai-ml"')
    // The suggestion names the same cause as the message (not the generic
    // "index is being updated" default), and the API error is kept as the cause.
    expect((error as SkillsmithError).suggestion).toContain('skillsmith login')
    expect((error as Error).cause).toMatchObject({ statusCode: 401 })
    // The log must not claim the local DB was used.
    const logged = warn.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
    expect(logged).toContain("can't use the local database")
    expect(logged).not.toContain('using local database')
    expect(localSearch).not.toHaveBeenCalled()
  })

  it('also fails loudly when the category search has a query', async () => {
    vi.stubGlobal('fetch', respond(PROD_BAD_JWT_401.status, PROD_BAD_JWT_401.body))
    const error = await executeSearch({ query: 'commit', category: 'ai-ml' }, contextWith()).then(
      () => null,
      (e: unknown) => e
    )

    expect(error).toBeInstanceOf(SkillsmithError)
    expect((error as SkillsmithError).code).toBe(ErrorCodes.SEARCH_INDEX_UNAVAILABLE)
  })

  it('fails loudly for every failure class, not just 401 (503 here)', async () => {
    vi.stubGlobal('fetch', respond(503, { error: 'unavailable' }))
    const error = await executeSearch({ category: 'ai-ml' }, contextWith()).then(
      () => null,
      (e: unknown) => e
    )

    expect(error).toBeInstanceOf(SkillsmithError)
    expect((error as SkillsmithError).code).toBe(ErrorCodes.SEARCH_INDEX_UNAVAILABLE)
    expect((error as SkillsmithError).details).toMatchObject({ errorClass: 'server' })
  })

  it('offline mode still answers a category search locally, marked', async () => {
    vi.stubGlobal('fetch', respond(500, {}))
    const result = await executeSearch(
      { category: 'development' },
      contextWith({ offlineMode: true })
    )

    expect(result.source).toBe('local-offline')
  })
})

describe('SMI-7337: classifySearchApiError', () => {
  const cases: Array<[string, unknown, string]> = [
    ['401', { name: 'ApiClientError', statusCode: 401 }, 'unauthorized'],
    ['403', { name: 'ApiClientError', statusCode: 403 }, 'unauthorized'],
    ['429', { name: 'ApiClientError', statusCode: 429 }, 'rate_limited'],
    ['500', { name: 'ApiClientError', statusCode: 500 }, 'server'],
    ['404', { name: 'ApiClientError', statusCode: 404 }, 'client_error'],
    ['400', { name: 'ApiClientError', statusCode: 400 }, 'client_error'],
    ['quota', { code: ErrorCodes.NETWORK_QUOTA_EXCEEDED }, 'quota_exceeded'],
    ['invalid', { code: ErrorCodes.NETWORK_INVALID_RESPONSE }, 'invalid_response'],
    ['non-JSON body', new SyntaxError('Unexpected token < in JSON'), 'invalid_response'],
    ['timeout', { name: 'AbortError' }, 'network'],
    ['fetch failed', new TypeError('fetch failed'), 'network'],
    // Node 22 DNS failure shape: TypeError('fetch failed') with cause.code ENOTFOUND;
    // the cause code alone is enough.
    ['cause ENOTFOUND', new Error('wrapped', { cause: { code: 'ENOTFOUND' } }), 'network'],
    ['cause ECONNREFUSED', new Error('wrapped', { cause: { code: 'ECONNREFUSED' } }), 'network'],
    // undici's mid-body socket failure: TypeError('terminated'), cause UND_ERR_SOCKET.
    [
      'socket terminated',
      new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } }),
      'network',
    ],
    // A bug in the code around the call is NOT a network problem.
    [
      'bug TypeError',
      new TypeError("Cannot read properties of undefined (reading 'x')"),
      'unknown',
    ],
    ['fetch-named bug', new TypeError('fetchUser is not a function'), 'unknown'],
    ['plain Error', new Error('boom'), 'unknown'],
    ['non-object', 'boom', 'unknown'],
  ]
  it.each(cases)('%s → %s', (_label, error, expected) => {
    expect(classifySearchApiError(error)).toBe(expected)
  })
})
