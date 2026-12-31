/**
 * @fileoverview MCP Server Tool Context - Database initialization and shared services
 * @module @skillsmith/mcp-server/context
 * @see SMI-792: Add database initialization to MCP server
 * @see SMI-898: Path traversal protection for DB_PATH
 * @see SMI-2741: Async context split into context.async.ts to meet 500-line standard
 *
 * Provides shared context for MCP tool handlers including:
 * - SQLite database connection with FTS5 search
 * - SearchService for skill discovery
 * - SkillRepository for CRUD operations
 * - Secure path validation for database paths
 *
 * @example
 * // Initialize context at server startup
 * const context = createToolContext();
 *
 * // Pass to tool handlers
 * const result = await executeSearch(input, context);
 */

import { existsSync } from 'fs'
import {
  createDatabase,
  openDatabase,
  SearchService,
  SkillRepository,
  validateDbPath,
  SkillsmithApiClient,
  initializePostHog,
  shutdownPostHog,
  generateAnonymousId,
  SyncConfigRepository,
  SyncHistoryRepository,
  SyncEngine,
  SkillVersionRepository,
  CoInstallRepository,
  SkillDependencyRepository,
  BackgroundSyncService,
  getApiKey,
  personalCredentialOrUndefined,
  type SyncResult,
  type DatabaseType,
} from '@skillsmith/core'
import { LLMFailoverChain } from './llm/failover.js'
import { getDefaultDbPath, ensureDbDirectory } from './context.helpers.js'

// Re-export types and async context from companion files
export type {
  ToolContext,
  TelemetryConfig,
  BackgroundSyncConfig,
  ToolContextOptions,
} from './context.types.js'
export {
  getDefaultDbPath,
  ensureDbDirectory,
  buildDbInitializedLogMessage,
} from './context.helpers.js'
export {
  createToolContextAsync,
  getToolContextAsync,
  resetAsyncToolContext,
} from './context.async.js'

// Re-import types needed for function signatures in this file
import type { ToolContext, ToolContextOptions } from './context.types.js'

/**
 * Create the shared tool context with database and services
 *
 * @param options - Configuration options
 * @returns Initialized tool context
 *
 * @see SMI-898: Path traversal protection
 * - Custom dbPath is validated for path traversal attacks
 * - Rejects paths with ".." or outside allowed directories
 *
 * @example
 * // With default path (~/.skillsmith/skills.db)
 * const context = createToolContext();
 *
 * @example
 * // With custom path (must be in allowed directory)
 * const context = createToolContext({ dbPath: '~/.skillsmith/custom.db' });
 *
 * @example
 * // For testing with in-memory database
 * const context = createToolContext({ dbPath: ':memory:' });
 *
 * @throws Error if dbPath contains path traversal attempt
 */
export function createToolContext(options: ToolContextOptions = {}): ToolContext {
  let dbPath: string

  if (options.dbPath) {
    // SMI-898: Validate custom path for path traversal
    const validation = validateDbPath(options.dbPath, {
      allowInMemory: true,
      allowTempDir: true,
    })

    if (!validation.valid) {
      throw new Error(
        `Invalid database path: ${validation.error}. ` +
          'Path must be within ~/.skillsmith, ~/.claude, or temp directories.'
      )
    }

    dbPath = validation.resolvedPath!
  } else {
    dbPath = getDefaultDbPath()
  }

  // Ensure directory exists (skip for in-memory)
  if (dbPath !== ':memory:') {
    ensureDbDirectory(dbPath)
  }

  // SMI-1784: Use openDatabase for existing files to run migrations
  // createDatabase would skip migrations for existing tables without new columns
  let db: DatabaseType
  if (dbPath !== ':memory:' && existsSync(dbPath)) {
    db = openDatabase(dbPath)
  } else {
    db = createDatabase(dbPath)
  }

  // Initialize services
  const searchService = new SearchService(db, {
    cacheTtl: options.searchCacheTtl ?? 300,
  })

  const skillRepository = new SkillRepository(db)
  const coInstallRepository = new CoInstallRepository(db)
  const skillDependencyRepository = new SkillDependencyRepository(db)

  // SMI-XXXX: Get API key from options, env, or config file
  // SMI-1851: Use shared config module (handles env var > config file precedence)
  // SMI-7372: an org credential in options.apiKey counts as absent, so the chain falls through.
  const apiKey = personalCredentialOrUndefined(options.apiKey, 'the apiKey option') || getApiKey()

  // SMI-1183: Initialize API client with configuration
  // API is primary data source; local DB is fallback
  const apiClient = new SkillsmithApiClient({
    baseUrl: options.apiClientConfig?.baseUrl,
    anonKey: options.apiClientConfig?.anonKey,
    apiKey,
    timeout: options.apiClientConfig?.timeout ?? 10000, // 10s default
    maxRetries: options.apiClientConfig?.maxRetries ?? 3,
    debug: options.apiClientConfig?.debug,
    offlineMode: options.apiClientConfig?.offlineMode,
  })

  // SMI-1184: Initialize PostHog telemetry (opt-in, privacy first)
  let distinctId: string | undefined

  // Check env vars first, then fall back to config
  const telemetryEnabled =
    process.env.SKILLSMITH_TELEMETRY_ENABLED === 'true' || options.telemetryConfig?.enabled === true

  const postHogApiKey = process.env.POSTHOG_API_KEY || options.telemetryConfig?.postHogApiKey

  if (telemetryEnabled && postHogApiKey) {
    // Generate anonymous user ID for telemetry
    distinctId = generateAnonymousId()

    // Initialize PostHog client
    initializePostHog({
      apiKey: postHogApiKey,
      host: options.telemetryConfig?.postHogHost,
      disabled: false,
    })
  }

  // Initialize background sync service if enabled
  let backgroundSync: BackgroundSyncService | undefined

  // Check env var first, then config option (default: true)
  const backgroundSyncEnabled =
    process.env.SKILLSMITH_BACKGROUND_SYNC !== 'false' &&
    options.backgroundSyncConfig?.enabled !== false

  if (backgroundSyncEnabled) {
    const syncConfigRepo = new SyncConfigRepository(db)
    const syncHistoryRepo = new SyncHistoryRepository(db)
    const skillVersionRepo = new SkillVersionRepository(db)

    // Only start if user has auto-sync enabled in their config
    const syncConfig = syncConfigRepo.getConfig()
    if (syncConfig.enabled) {
      const syncEngine = new SyncEngine(
        apiClient,
        skillRepository,
        syncConfigRepo,
        syncHistoryRepo,
        skillVersionRepo
      )

      backgroundSync = new BackgroundSyncService(syncEngine, syncConfigRepo, {
        syncOnStart: true,
        debug: options.backgroundSyncConfig?.debug ?? false,
        onSyncComplete: (result: SyncResult) => {
          if (options.backgroundSyncConfig?.debug) {
            console.error(
              `[skillsmith] Background sync complete: ${result.skillsAdded} added, ${result.skillsUpdated} updated`
            )
          }
        },
        onSyncError: (error: Error) => {
          if (options.backgroundSyncConfig?.debug) {
            console.error(`[skillsmith] Background sync error: ${error.message}`)
          }
        },
      })

      backgroundSync.start()
    }
  }

  // SMI-1524: Initialize LLM failover chain if enabled
  let llmFailover: LLMFailoverChain | undefined

  // Check env var first (SKILLSMITH_LLM_FAILOVER_ENABLED), then config
  const llmFailoverEnabled =
    process.env.SKILLSMITH_LLM_FAILOVER_ENABLED === 'true' ||
    options.llmFailoverConfig?.enabled === true

  if (llmFailoverEnabled) {
    llmFailover = new LLMFailoverChain({
      ...options.llmFailoverConfig,
      enabled: true,
      debug: options.llmFailoverConfig?.debug ?? false,
    })

    // Initialize in background (non-blocking)
    // Always log errors to prevent silent failures
    llmFailover.initialize().catch((error) => {
      console.error(`[skillsmith] LLM failover initialization error: ${error.message}`)
    })

    if (options.llmFailoverConfig?.debug) {
      console.error('[skillsmith] LLM failover chain initialized')
    }
  }

  // SMI-5649 (Finding 1): this factory no longer registers its own
  // SIGTERM/SIGINT handlers — structurally identical to the bug fixed in
  // context.async.ts (Deliverable 4). This sync `createToolContext` is only
  // called by the unused `getToolContext` singleton (the running MCP server
  // uses `getToolContextAsync` -> context.async.ts exclusively), so it never
  // corrupted the runtime `listenerCount`, but it DID make the "exactly one
  // registration site" invariant false: the Surface Grounding convention
  // check (`grep -rn "process.on('SIG" packages/mcp-server/src`) would still
  // return this file as a second hit. Signal ownership now belongs solely to
  // `index.ts`'s single shutdown coordinator (`shutdown.ts`). See
  // docs/internal/implementation/mcp-shutdown-followup-hardening-wave-a-design.md
  // §0 (Finding 1) and §Deliverable 4.

  return {
    db,
    searchService,
    skillRepository,
    coInstallRepository,
    skillDependencyRepository,
    sessionInstalledSkillIds: [],
    apiClient,
    distinctId,
    backgroundSync,
    llmFailover,
  }
}

/**
 * Close the tool context and release resources
 * SMI-1184: Also shuts down PostHog telemetry if initialized
 * SMI-1524: Also closes LLM failover chain
 *
 * @param context - Tool context to close
 */
export async function closeToolContext(context: ToolContext): Promise<void> {
  // Stop background sync service if running
  if (context.backgroundSync) {
    // SMI-5649: stop() is now awaitable (aborts + awaits any in-flight
    // sync) — was fire-and-forget.
    await context.backgroundSync.stop()
  }

  // SMI-1524: Close LLM failover chain if initialized
  if (context.llmFailover) {
    context.llmFailover.close()
  }

  // Close database connection
  context.db.close()

  // SMI-1184: Shutdown PostHog if telemetry was enabled
  if (context.distinctId) {
    await shutdownPostHog()
  }
}

// Singleton context for the MCP server
let globalContext: ToolContext | null = null

/**
 * Get or create the global tool context
 * Uses singleton pattern for MCP server lifecycle
 *
 * Note: Options are only applied on first call. Subsequent calls
 * return the cached context and ignore any options.
 *
 * @param options - Configuration options (only used on first call)
 * @returns The global tool context
 */
export function getToolContext(options?: ToolContextOptions): ToolContext {
  if (!globalContext) {
    globalContext = createToolContext(options)
  } else if (options) {
    // Warn if options are provided after context is already created
    console.warn(
      '[skillsmith] getToolContext called with options after context was already initialized. Options ignored.'
    )
  }
  return globalContext
}

/**
 * Reset the global context (for testing)
 * SMI-1184: Made async to properly shutdown PostHog
 */
export async function resetToolContext(): Promise<void> {
  if (globalContext) {
    await closeToolContext(globalContext)
    globalContext = null
  }
}
