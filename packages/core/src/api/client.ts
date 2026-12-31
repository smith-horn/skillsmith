// SMI-1244: API client. SMI-1258: Zod validation. SMI-4119: event batching. SMI-4402: JWT auth.
import { z } from 'zod'
import type { Skill, SearchOptions } from '../types/skill.js'
import { SkillsmithError, ErrorCodes } from '../errors.js'
import {
  ApiClientError,
  type ApiResponse,
  type ApiErrorResponse,
  type ApiSearchResult,
  type ApiClientConfig,
  type RecommendationRequest,
  type TelemetryEvent,
  type RegistrySyncOptions,
  type PlatformStats,
} from './client.types.js'

export {
  ApiClientError,
  type ApiResponse,
  type ApiErrorResponse,
  type ApiSearchResult,
  type ApiClientConfig,
  type RecommendationRequest,
  type TelemetryEvent,
  type RegistrySyncOptions,
  type PlatformStats,
} from './client.types.js'

// Import from extracted modules
import { SearchResponseSchema, SingleSkillResponseSchema, StatsResponseSchema } from './schemas.js'
import {
  calculateBackoff,
  buildRequestHeaders,
  DEFAULT_BASE_URL,
  PRODUCTION_ANON_KEY,
} from './utils.js'
import { checkApiHealth } from './client.health.js'
import type { EventBatcher } from './event-batcher.js'
import { buildClientEventBatcher } from './client.events.js'
import { ApiCache } from './cache.js'
import { buildResponseCache, withResponseCache, type CallCacheOptions } from './client.cache.js'
import { tryRefreshToken } from './client.token-refresh.js'
import { buildRegistrySyncEndpoint } from './client.registry-sync.js'
import { toSkillImpl } from './client.toSkill.js'
import { resolveClientApiKey, resolveClientJwt, refuseOrgJwt } from './client.credentials.js'

export type { CallCacheOptions } from './client.cache.js'

// Re-export for backwards compatibility
export { generateAnonymousId } from './utils.js'
export { checkApiHealth } from './client.health.js'
export {
  ApiSearchResultSchema,
  SearchResponseSchema,
  SingleSkillResponseSchema,
  TelemetryResponseSchema,
  TrustTierSchema,
  StatsResponseSchema,
} from './schemas.js'

// ============================================================================
// API Client Class
// ============================================================================

export class SkillsmithApiClient {
  private baseUrl: string
  private anonKey: string | undefined
  private apiKey: string | undefined
  private jwtToken: string | undefined
  private timeout: number
  private maxRetries: number
  private debug: boolean
  private offlineMode: boolean
  /** SMI-4119: Lazily-initialized batcher for telemetry events. */
  private eventBatcher: EventBatcher | null = null
  /** SMI-4120: Response cache (null when disabled). */
  private responseCache: ApiCache | null = null

  constructor(config: ApiClientConfig = {}) {
    // SMI-1948: DEFAULT_BASE_URL now always has a value (production URL fallback)
    // Priority: config.baseUrl > DEFAULT_BASE_URL (which checks env vars internally)
    const baseUrl = config.baseUrl || DEFAULT_BASE_URL

    // Offline mode must now be explicitly enabled via config or env var
    // SMI-1948: Previously, missing SUPABASE_URL caused implicit offline mode
    const explicitOfflineMode = config.offlineMode ?? process.env.SKILLSMITH_OFFLINE_MODE === 'true'
    this.offlineMode = explicitOfflineMode

    this.baseUrl = baseUrl
    // SMI-1949: Use production anon key as final fallback so users get authenticated access
    this.anonKey = config.anonKey || process.env.SUPABASE_ANON_KEY || PRODUCTION_ANON_KEY
    // SMI-7372 PR 1b: an org credential never fills either slot (client.credentials.ts).
    this.apiKey = resolveClientApiKey(config.apiKey)
    // SMI-4402: JWT Bearer token from device-code flow (takes precedence over apiKey)
    this.jwtToken = resolveClientJwt(config.jwtToken)
    this.timeout = config.timeout ?? 30000
    this.maxRetries = config.maxRetries ?? 3
    this.debug = config.debug ?? false
    this.responseCache = buildResponseCache(config.cache)
  }

  /** SMI-4120: Expose the response cache (null when disabled). */
  getResponseCache(): ApiCache | null {
    return this.responseCache
  }

  isOffline(): boolean {
    return this.offlineMode
  }

  // SMI-1953: returns true if SKILLSMITH_API_KEY env var or config.apiKey is set (SMI-7372: and
  // is not an org credential)
  hasPersonalApiKey(): boolean {
    return !!this.apiKey
  }

  // SMI-1953: returns 'jwt' | 'personal' | 'anonymous' | 'none' based on active credential
  getAuthMode(): 'jwt' | 'personal' | 'anonymous' | 'none' {
    if (this.jwtToken) return 'jwt'
    if (this.apiKey) return 'personal'
    if (this.anonKey) return 'anonymous'
    return 'none'
  }

  /** SMI-4402: Update the JWT token (e.g. after a refresh). */
  setJwtToken(token: string): void {
    refuseOrgJwt(token) // SMI-7372 PR 1b
    this.jwtToken = token
  }

  private log(message: string, data?: unknown): void {
    if (this.debug) {
      console.log(`[SkillsmithApiClient] ${message}`, data ?? '')
    }
  }

  // SMI-1258: runtime Zod validation; SMI-4402: refresh-on-401 with refreshAttempted guard
  private async request<T>(
    endpoint: string,
    options: RequestInit = {},
    // Use structural typing for Zod v3/v4 compatibility
    schema?: {
      safeParse(data: unknown): { success: boolean; data?: ApiResponse<T>; error?: z.ZodError }
    }
  ): Promise<ApiResponse<T>> {
    const url = `${this.baseUrl}${endpoint}`
    let lastError: Error | undefined
    let refreshAttempted = false

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        this.log(`Request attempt ${attempt + 1}:`, {
          url,
          method: options.method || 'GET',
          authMode: this.getAuthMode(),
        })

        const controller = new AbortController()
        const timeoutId = setTimeout(() => controller.abort(), this.timeout)

        // SMI-4402: JWT Bearer takes precedence over X-API-Key (legacy).
        // SMI-4971: `Authorization` is set explicitly per auth-mode here —
        // `buildRequestHeaders` no longer adds a blanket `Authorization`.
        //  - JWT mode      → Authorization: Bearer <jwtToken>
        //  - API-key mode  → X-API-Key only, NO Authorization (a stale anon
        //    JWT here broke downstream edge-function signature validation)
        //  - anonymous     → Authorization: Bearer <anonKey> (restores the
        //    header buildRequestHeaders previously added for this case)
        const authHeader: Record<string, string> = {}
        if (this.jwtToken) {
          authHeader['Authorization'] = `Bearer ${this.jwtToken}`
        } else if (this.apiKey) {
          authHeader['X-API-Key'] = this.apiKey
        } else if (this.anonKey) {
          authHeader['Authorization'] = `Bearer ${this.anonKey}`
        }

        const response = await fetch(url, {
          ...options,
          headers: {
            ...buildRequestHeaders(this.anonKey),
            ...authHeader,
            ...options.headers,
          },
          signal: controller.signal,
        })

        clearTimeout(timeoutId)

        if (!response.ok) {
          const errorBody = (await response
            .json()
            .catch(() => ({ error: 'Unknown error' }))) as ApiErrorResponse

          // SMI-4402: Refresh JWT on 401 expired_token, retry once
          if (
            !refreshAttempted &&
            response.status === 401 &&
            this.jwtToken &&
            (errorBody.error === 'expired_token' || errorBody.error === 'JWT expired')
          ) {
            refreshAttempted = true
            const newToken = await tryRefreshToken()
            if (newToken) {
              this.jwtToken = newToken
              continue
            }
          }

          // SMI-4463: Distinguish monthly-quota 429 from per-minute rate-limit 429.
          // Body field `error: 'monthly_quota_exceeded'` is the canonical
          // disambiguator (status code is shared). Per-minute 429s remain
          // retryable below; monthly-quota 429s are NOT retryable within the
          // billing period — fail fast so the user sees the upgrade prompt.
          if (response.status === 429 && errorBody.error === 'monthly_quota_exceeded') {
            const quotaInfo = errorBody as ApiErrorResponse & {
              limit?: number | null
              used?: number
              resetsAt?: string
              tier?: string
            }
            const used = quotaInfo.used ?? 0
            const limit = quotaInfo.limit ?? 0
            const tier = quotaInfo.tier ?? 'community'
            const resetsAt = quotaInfo.resetsAt
            const days = resetsAt
              ? Math.max(0, Math.ceil((new Date(resetsAt).getTime() - Date.now()) / 86400000))
              : 0
            const message =
              `Monthly quota reached (${used}/${limit} ${tier} tier).\n` +
              (resetsAt
                ? `Resets in ${days} day(s) on ${new Date(resetsAt).toUTCString().replace('GMT', 'UTC')}.\n`
                : '') +
              'Upgrade: https://skillsmith.app/pricing'
            throw new SkillsmithError(ErrorCodes.NETWORK_QUOTA_EXCEEDED, message, {
              details: { used, limit, tier, resetsAt },
            })
          }

          // Don't retry on client errors (4xx) - not retryable
          if (response.status >= 400 && response.status < 500) {
            throw new ApiClientError(
              errorBody.error || `API error: ${response.status}`,
              false, // not retryable
              response.status
            )
          }

          // Retry on server errors (5xx) and rate limits (429) - retryable
          if (response.status === 429 || response.status >= 500) {
            throw new ApiClientError(`Server error: ${response.status}`, true, response.status)
          }

          // Default: not retryable
          throw new ApiClientError(
            errorBody.error || `API error: ${response.status}`,
            false,
            response.status
          )
        }

        const rawData: unknown = await response.json()

        // SMI-1258: Validate response against schema if provided
        if (schema) {
          const validated = schema.safeParse(rawData)
          if (!validated.success && validated.error) {
            const issues = validated.error.issues
            const errorMessage = issues
              .map((issue: z.ZodIssue) => `${issue.path.join('.')}: ${issue.message}`)
              .join(', ')
            this.log('Response validation failed:', issues)
            throw new SkillsmithError(
              ErrorCodes.NETWORK_INVALID_RESPONSE,
              `Invalid API response: ${errorMessage}`,
              {
                details: {
                  endpoint,
                  validationErrors: issues,
                },
              }
            )
          }
          if (validated.success && validated.data) {
            this.log('Response received and validated:', { status: response.status })
            return validated.data
          }
          // Fallback if validation passed but no data (shouldn't happen, but type-safe)
          throw new SkillsmithError(
            ErrorCodes.NETWORK_INVALID_RESPONSE,
            'Validation passed but no data returned',
            { details: { endpoint } }
          )
        }

        // Fallback: return unvalidated data (for backwards compatibility)
        this.log('Response received:', { status: response.status })
        return rawData as ApiResponse<T>
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
        this.log(`Attempt ${attempt + 1} failed:`, lastError.message)

        // Don't retry on abort errors
        if (lastError.name === 'AbortError') {
          throw lastError
        }

        // Don't retry on validation errors - malformed responses won't fix themselves
        if (
          lastError instanceof SkillsmithError &&
          lastError.code === ErrorCodes.NETWORK_INVALID_RESPONSE
        ) {
          throw lastError
        }

        // SMI-4463: Don't retry on monthly-quota-exceeded — the quota is
        // already gone for this billing period; retrying just delays the
        // upgrade prompt the caller needs to surface.
        if (
          lastError instanceof SkillsmithError &&
          lastError.code === ErrorCodes.NETWORK_QUOTA_EXCEEDED
        ) {
          throw lastError
        }

        // SMI-1257: Use custom error class instead of string matching
        // Don't retry on non-retryable API errors
        if (lastError instanceof ApiClientError && !lastError.retryable) {
          throw lastError
        }

        if (attempt < this.maxRetries) {
          const delay = calculateBackoff(attempt)
          this.log(`Retrying in ${delay}ms...`)
          await new Promise((resolve) => setTimeout(resolve, delay))
        }
      }
    }

    throw lastError || new Error('Request failed after retries')
  }

  // SMI-1258: validates via SearchResponseSchema. SMI-4120: response cache, opt-out via { cache: 'no-store' }
  async search(
    options: SearchOptions,
    callOptions?: CallCacheOptions
  ): Promise<ApiResponse<ApiSearchResult[]>> {
    const params = new URLSearchParams()
    params.set('query', options.query)

    if (options.limit) params.set('limit', String(options.limit))
    if (options.offset) params.set('offset', String(options.offset))
    if (options.trustTier) params.set('trust_tier', options.trustTier)
    if (options.minQualityScore !== undefined)
      params.set('min_score', String(options.minQualityScore))
    if (options.category) params.set('category', options.category)
    // SMI-5427: security filters forwarded to skills-search edge fn.
    if (options.safeOnly) params.set('safe_only', 'true')
    if (options.maxRiskScore !== undefined && options.maxRiskScore !== null) {
      params.set('max_risk', String(options.maxRiskScore))
    }
    // SMI-5929: compatibility slugs forwarded so the edge fn can rank (and
    // widen its own DB fetch) BEFORE LIMIT/OFFSET — see SearchOptions doc.
    if (options.compatibility && options.compatibility.length > 0) {
      params.set('compatibility', options.compatibility.join(','))
    }

    const endpoint = `/skills-search?${params.toString()}`
    return withResponseCache(
      this.responseCache,
      'search',
      endpoint,
      callOptions?.cache === 'no-store',
      () => this.request<ApiSearchResult[]>(endpoint, {}, SearchResponseSchema)
    )
  }

  // SMI-1258: SingleSkillResponseSchema. SMI-3672: includeContent. SMI-4120: response cache.
  async getSkill(
    id: string,
    options?: { includeContent?: boolean } & CallCacheOptions
  ): Promise<ApiResponse<ApiSearchResult>> {
    const encodedId = encodeURIComponent(id)
    const contentParam = options?.includeContent ? '&include_content=true' : ''
    const endpoint = `/skills-get?id=${encodedId}${contentParam}`
    return withResponseCache(
      this.responseCache,
      'getSkill',
      endpoint,
      options?.cache === 'no-store',
      () => this.request<ApiSearchResult>(endpoint, {}, SingleSkillResponseSchema)
    )
  }

  // SMI-1258: SearchResponseSchema. SMI-4120: response cache.
  async getRecommendations(
    request: RecommendationRequest,
    callOptions?: CallCacheOptions
  ): Promise<ApiResponse<ApiSearchResult[]>> {
    const cacheKey = ApiCache.createKey('/skills-recommend', {
      stack: [...request.stack].sort(),
      project_type: request.project_type ?? null,
      limit: request.limit ?? null,
    })
    return withResponseCache(
      this.responseCache,
      'recommend',
      cacheKey,
      callOptions?.cache === 'no-store',
      () =>
        this.request<ApiSearchResult[]>(
          '/skills-recommend',
          {
            method: 'POST',
            body: JSON.stringify(request),
          },
          SearchResponseSchema
        )
    )
  }

  // Bulk registry enumeration for Team/Enterprise sync clients (backs a later
  // SyncEngine rewire). Reuses SearchResponseSchema — see
  // client.registry-sync.ts for the endpoint-builder + reuse-vs-new-schema
  // rationale. No response caching (unlike search()/getSkill()): the edge
  // function sets `Cache-Control: no-store` since this is per-caller/
  // per-tier data paged via `since`/`offset` for incremental sync.
  async syncRegistry(options: RegistrySyncOptions = {}): Promise<ApiResponse<ApiSearchResult[]>> {
    return this.request<ApiSearchResult[]>(
      buildRegistrySyncEndpoint(options),
      {},
      SearchResponseSchema
    )
  }

  // Public platform stats (basic, non-detailed `GET /stats`). No auth
  // required — request()'s existing anon/apiKey/jwt header logic already
  // attaches the anon-key Authorization header for unauthenticated callers,
  // so no special-casing is needed here (same as every other GET method).
  async getStats(): Promise<ApiResponse<PlatformStats>> {
    return this.request<PlatformStats>('/stats', {}, StatsResponseSchema)
  }

  // SMI-4119: enqueues to in-memory batcher; returns { ok: true } synchronously
  async recordEvent(event: TelemetryEvent): Promise<{ ok: boolean }> {
    if (this.offlineMode) return { ok: true }
    this.getOrCreateBatcher().enqueue(event)
    return { ok: true }
  }

  /** SMI-4119: Flush queued telemetry events (drain the batcher). */
  async flushEvents(): Promise<void> {
    if (this.eventBatcher) await this.eventBatcher.flush()
  }

  /** SMI-4119: Dispose batcher (detach exit listeners, clear timers). */
  disposeEventBatcher(): void {
    if (this.eventBatcher) {
      this.eventBatcher.dispose()
      this.eventBatcher = null
    }
  }

  private getOrCreateBatcher(): EventBatcher {
    if (!this.eventBatcher) {
      this.eventBatcher = buildClientEventBatcher(() => ({
        baseUrl: this.baseUrl,
        anonKey: this.anonKey,
        apiKey: this.apiKey,
        timeout: this.timeout,
      }))
    }
    return this.eventBatcher
  }

  async checkHealth(): Promise<{
    status: 'healthy' | 'degraded' | 'unhealthy'
    timestamp: string
    version: string
  }> {
    return checkApiHealth(this.baseUrl, this.anonKey, this.offlineMode)
  }

  // SMI-1577/SMI-825/SMI-5897 (C-15): see client.toSkill.ts for the mapping
  // + security-derivation rationale (extracted to keep this file <500 lines).
  static toSkill(result: ApiSearchResult): Skill {
    return toSkillImpl(result)
  }
}

// ============================================================================
// Factory Function
// ============================================================================

export function createApiClient(config?: ApiClientConfig): SkillsmithApiClient {
  return new SkillsmithApiClient(config)
}

export default SkillsmithApiClient
