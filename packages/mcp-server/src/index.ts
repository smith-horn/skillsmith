#!/usr/bin/env node
/**
 * Skillsmith MCP Server
 * Provides skill discovery, installation, and management tools
 *
 * @see SMI-792: Database initialization with tool context
 * @see SMI-XXXX: First-run integration and documentation delivery
 */

// SMI-7282: MUST stay the first import. It points every stdout-writing console
// method at stderr before any other module's top-level code runs, so nothing
// but JSON-RPC reaches stdout. core's stdout-guard.entrypoints.test.ts pins this.
import '@skillsmith/core/stdio/install'

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type ToolAnnotations,
} from '@modelcontextprotocol/sdk/types.js'

// SMI-2208: Use async context for WASM fallback support
// SMI-5981: buildDbInitializedLogMessage prints the actually-resolved DB path.
import { getToolContextAsync, buildDbInitializedLogMessage, type ToolContext } from './context.js'
import { searchToolSchema } from './tools/search.js'
import { getSkillToolSchema } from './tools/get-skill.js'
import { installTool } from './tools/install.js'
import { uninstallTool } from './tools/uninstall.js'
import { recommendToolSchema } from './tools/recommend.js'
import { validateToolSchema } from './tools/validate.js'
import { compareToolSchema } from './tools/compare.js'
import { suggestToolSchema } from './tools/suggest.js'
import { indexLocalToolSchema } from './tools/index-local.js'
import { publishToolSchema } from './tools/publish.js'
import { skillUpdatesToolSchema } from './tools/skill-updates.js'
import { skillDiffToolSchema } from './tools/skill-diff.js'
import { skillAuditToolSchema } from './tools/skill-audit.js'
import { skillPackAuditToolSchema } from './tools/skill-pack-audit.js'
import { outdatedToolSchema } from './tools/outdated.js'
import { skillRescanToolSchema } from './tools/skill-rescan.js'
import {
  auditExportToolSchema,
  auditQueryToolSchema,
  siemExportToolSchema,
} from './tools/audit-tools.js'
import { teamWorkspaceToolSchema, shareSkillToolSchema } from './tools/team-workspace.js'
import { publishPrivateToolSchema } from './tools/publish-private.js'
import {
  teamAnalyticsDashboardToolSchema,
  teamUsageReportToolSchema,
  analyticsDashboardToolSchema,
  usageReportToolSchema,
} from './tools/analytics.js'
import { configureSsoToolSchema, ssoSettingsToolSchema } from './tools/sso-tools.js'
import {
  privateRegistryPublishToolSchema,
  privateRegistryManageToolSchema,
} from './tools/registry-tools.js'
import {
  rbacManageToolSchema,
  rbacAssignRoleToolSchema,
  rbacCreatePolicyToolSchema,
} from './tools/rbac-tools.js'
import { webhookConfigureToolSchema, apiKeyManageToolSchema } from './tools/integration-tools.js'
import { complianceReportToolSchema } from './tools/compliance-tools.js'
import { inventoryPushToolSchema } from './tools/inventory-push.js'
// SMI-5479: CallTool handler extracted to a sibling module (index.ts LOC gate).
import { handleCallToolRequest } from './call-tool-handler.js'
// SMI-5213: make the three audit-family tools client-discoverable. The
// builder gates `apply_recommended_edit` on APPLY_TEMPLATE_REGISTRY and
// omits the already-registered `skill_audit` / `skill_pack_audit`.
import { newAuditToolDefinitions } from './audit-tool-dispatch.js'
// SMI-5541 Wave 2C Stage 2 — background continuous-audit email digest.
import { maybeAutoNotifyAudit } from './audit/audit-notify.js'
// SMI-5407: skill_recover_source — Community read-only provenance tool
import { provenanceToolDefinitions } from './provenance-tool-dispatch.js'
import { isFirstRun, markFirstRunComplete } from './onboarding/first-run.js'
// SMI-5582: Tier-1 registry install + self-heal orchestration. Heavy logic
// (state-file I/O, the timeout-guarded install loop, welcome-message
// composition) lives in this sibling to keep index.ts under the 500-LOC gate.
// Re-exported below for integration testability (plan G).
import { maybeInstallMissingTier1Skills } from './onboarding/tier1-self-heal.js'
import {
  checkForUpdates,
  formatUpdateNotification,
  resolveUpdateNotificationClient,
} from '@skillsmith/core'
import { formatDbInitFailure } from './db-init-troubleshooting.js'
// SMI-5456: agent-mediation marker channel — resolution + AsyncLocalStorage
// scoping now live in call-tool-handler.js (SMI-5479 extraction).
// SMI-5479: flush-on-shutdown wiring lives in shutdown.js (own module — no
// top-level side effects, so it stays independently unit-testable; this file
// has `main().catch(...)` at module scope, which importing would trigger).
import { createShutdownTrigger, installGlobalCrashHandlers } from './shutdown.js'
import { quiesceBackgroundSync } from './index.shutdown-helpers.js'
// SMI-5039: probe extracted from this file to @skillsmith/core/embeddings/probe.
// The call site (before server.connect) is unchanged; only the implementation
// moved so doc-retrieval-mcp + cli can share the same audited probe contract.
import { probeEmbeddingCapability } from '@skillsmith/core/embeddings/probe'
// SMI-5615: shared logger — error/warn mirror to console unconditionally
// (safe console.error/warn swap); info/debug are disk-only by default.
import { createLogger } from '@skillsmith/core/logging'
import { createLicenseMiddleware } from './middleware/license.js'
import { createQuotaMiddleware } from './middleware/quota.js'
import { resolveStartupFlag } from './cli-flags.js'
// SMI-5456: curated agent tool profile — narrows ListTools to ~15 tools when
// SKILLSMITH_TOOL_PROFILE=agent; no-op (full surface) otherwise. Listing-only,
// see middleware/toolProfile.ts for the full contract.
import { filterToolsForAgentProfile } from './middleware/toolProfile.js'

// SMI-5125: re-export the inline Stripe webhook contract interfaces so the
// canonical contract in `@smith-horn/enterprise/billing` can be type-equality
// checked against this package's structural copy across the package boundary.
// Type-only — erased from the emitted JS, adds nothing to the binary entrypoint.
// The drift guard at
// `packages/enterprise/tests/billing/StripeWebhookHandler.drift.test.ts` fails
// `tsc` if the two definitions diverge.
export type {
  StripeWebhookHandler,
  StripeWebhookResult,
} from './webhooks/stripe-webhook-endpoint.js'

// Package version - keep in sync with package.json
const PACKAGE_VERSION = '0.8.2'
const PACKAGE_NAME = '@skillsmith/mcp-server'
const logger = createLogger('mcp', { version: PACKAGE_VERSION }) // SMI-5615
import { installBundledSkills, installUserDocs } from './onboarding/install-assets.js'
import {
  handleDocsFlag,
  ensureSkillsmithSkillInstalled,
  runStartupDiagnostics,
} from './index.startup-helpers.js'

// SMI-2679: Quota enforcement middleware — module-level singletons, initialized once
// licenseMiddleware uses a cache (TTL) so the first-call @smith-horn/enterprise lazy-load
// latency (~10-50ms) is not incurred on every tool invocation.
const licenseMiddleware = createLicenseMiddleware()
const quotaMiddleware = createQuotaMiddleware()

// Initialize tool context with database connection
let toolContext: ToolContext

// Tool definitions for MCP
const toolDefinitions = [
  searchToolSchema,
  getSkillToolSchema,
  installTool,
  uninstallTool,
  recommendToolSchema,
  validateToolSchema,
  compareToolSchema,
  suggestToolSchema,
  indexLocalToolSchema,
  publishToolSchema,
  skillUpdatesToolSchema,
  skillDiffToolSchema,
  skillAuditToolSchema,
  skillPackAuditToolSchema,
  outdatedToolSchema,
  skillRescanToolSchema,
  auditExportToolSchema,
  auditQueryToolSchema,
  siemExportToolSchema,
  teamWorkspaceToolSchema,
  shareSkillToolSchema,
  publishPrivateToolSchema,
  teamAnalyticsDashboardToolSchema,
  teamUsageReportToolSchema,
  analyticsDashboardToolSchema,
  usageReportToolSchema,
  configureSsoToolSchema,
  ssoSettingsToolSchema,
  privateRegistryPublishToolSchema,
  privateRegistryManageToolSchema,
  rbacManageToolSchema,
  rbacAssignRoleToolSchema,
  rbacCreatePolicyToolSchema,
  webhookConfigureToolSchema,
  apiKeyManageToolSchema,
  complianceReportToolSchema,
  // SMI-5392: push installed-skill inventory to the user's Skillsmith account.
  inventoryPushToolSchema,
  // SMI-5213: skill_inventory_audit, apply_namespace_rename, and (gated)
  // apply_recommended_edit. Spread so apply_recommended_edit is omitted
  // when APPLY_TEMPLATE_REGISTRY is empty. audit:standards Check 25 resolves
  // this spread to its MAX *ToolSchema set (SMI-5216), so the README must
  // document every tool that CAN register (the max set, incl. the gated one).
  // Runtime may register fewer; that correctness is covered by the
  // ListTools-registry test, not Check 25.
  ...newAuditToolDefinitions(),
  // SMI-5407: skill_recover_source — Community read-only source provenance recovery
  ...provenanceToolDefinitions(),
]

// Create server
// SMI-4790 S1: version sourced from PACKAGE_VERSION constant (was hardcoded '0.4.6';
// drifted from package.json's actual version). prepare-release.ts updates PACKAGE_VERSION,
// so this binding stays in sync automatically.
const server = new Server(
  {
    name: 'skillsmith',
    version: PACKAGE_VERSION,
  },
  {
    capabilities: {
      tools: {},
    },
  }
)

// SMI-6472 (MCP server spec alignment): `toolDefinitions` is a
// heterogeneous array — every tool's schema constant carries its own inline
// `as const` literal type, plus the two dispatcher-built interfaces spread
// in from `audit-tool-dispatch.ts`/`provenance-tool-dispatch.ts` — so `tool`
// inside the ListTools handler below is a wide union with no shared
// `title`/`annotations` member yet (most schema constants don't declare
// those two optional MCP-spec fields yet). This narrow structural view lets
// the handler read them where present without a blanket `any` cast, and
// without touching (or needing to touch) the many individual schema-constant
// declaration sites. SMI-6472 Wave 3: `outputSchema?: unknown` added the same
// way — only `search`/`get_skill`/`skill_validate` declare it today, so most
// tools' `meta.outputSchema` reads `undefined` and is correctly omitted below.
type ToolMetaFields = {
  title?: string
  annotations?: ToolAnnotations
  outputSchema?: unknown
}

// Handle list tools request
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: filterToolsForAgentProfile(toolDefinitions).map((tool) => {
      // This `.map()` defines the ENTIRE wire-visible tool shape — a field
      // added to a tool's schema constant (e.g. `title`/`annotations`) is
      // otherwise invisible to MCP clients unless it is also read and
      // re-emitted here. Each optional field is spread in only when actually
      // present, so we never emit `title: undefined` / `annotations: undefined`
      // on tools that don't define them.
      const meta = tool as ToolMetaFields
      return {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(meta.title !== undefined ? { title: meta.title } : {}),
        ...(meta.annotations !== undefined ? { annotations: meta.annotations } : {}),
        ...(meta.outputSchema !== undefined ? { outputSchema: meta.outputSchema } : {}),
      }
    }),
  }
})

// Handle tool calls — request handling delegated to call-tool-handler.ts
// (SMI-5479 extraction; dispatch itself stays in tool-dispatch.ts,
// SMI-skill-version-tracking Wave 2). `deps` is read fresh on every call —
// `toolContext` is a module-level `let` assigned inside main() AFTER this
// handler registers, so capturing it once here would freeze it at
// `undefined`. See call-tool-handler.ts's module doc (LATE-BINDING TRAP).
server.setRequestHandler(CallToolRequestSchema, (request) =>
  handleCallToolRequest(request, { toolContext, licenseMiddleware, quotaMiddleware })
)

/**
 * SMI-5582: run only the SYNCHRONOUS, zero-network part of first-time setup —
 * install bundled first-party assets + docs and flip the first-run marker. Kept
 * on the blocking startup path (fast, no network) so `isFirstRun()` flips to
 * false immediately. The Tier-1 REGISTRY install (real network) runs
 * fire-and-forget via `maybeInstallMissingTier1Skills` in `main()`, never here.
 * Exported for integration testability (plan G).
 *
 * @returns Names of the bundled skills freshly installed (credited, without
 *   attribution, in the welcome message).
 */
export async function runFirstTimeSetup(): Promise<string[]> {
  // SMI-5615: plain console.error (not disk-only logger.info) — always-visible docker-logs status line.
  console.error('[skillsmith] First run detected, installing essentials...')
  const bundledSkills = installBundledSkills()
  installUserDocs()
  // Mark complete BEFORE the async registry install kicks off, so isFirstRun()
  // flips regardless of registry outcome.
  markFirstRunComplete()
  return bundledSkills
}

// SMI-5582 (plan G): re-export so integration tests can drive it directly.
export { maybeInstallMissingTier1Skills }

// SMI-2163: Startup diagnostics (native module errors) extracted to
// index.startup-helpers.ts's runStartupDiagnostics() to keep this file under
// the 500-LOC gate (SMI-6111). Call site in main() below now passes
// PACKAGE_VERSION explicitly so the extracted logger keeps the real version
// stamp instead of createLogger's 'unknown' default.

// SMI-5009 (origin) / SMI-5039 (extraction): the embedding capability probe
// now lives in @skillsmith/core/embeddings/probe. See that file for the
// contract (hard 2 s timeout, try/catch wrapper, stderr-only, never throws).
// Call site below preserved verbatim — invoke before server.connect(transport).

// SMI-5479 (pass 2) / SMI-5649 (extended): the ONE shutdown-trigger
// registration site — see shutdown.ts for the coordinator's ordered
// sequence (quiesce -> close LLM failover -> close db -> flush
// telemetry). `context.async.ts` and `context.ts` previously each registered
// their own independent SIGTERM/SIGINT handlers whose fire-and-forget
// `backgroundSync?.stop()` raced this trigger's db close with no ordering
// guarantee (SMI-5649) — both are now deleted; this is the only site.
// Registering ANY listener for SIGTERM/SIGINT overrides Node's default
// terminate-on-signal behavior, so this explicitly exits once the sequence
// settles, preserving today's default (process exits promptly on those
// signals) instead of leaving the process hanging. Hooks are late-bound
// (mirroring `getDb`) since `toolContext` isn't assigned until inside
// `main()`, after this module-scope call.
const shutdownAndExit = createShutdownTrigger(() => process.exit(0), {
  getDb: () => toolContext?.db,
  quiesce: () => quiesceBackgroundSync(toolContext?.backgroundSync),
  closeLlmFailover: () => toolContext?.llmFailover?.close(),
})

// SMI-5787: process-wide crash safety net — see shutdown.ts's doc comment on
// installGlobalCrashHandlers for why this is needed even though the startup
// sequence below is already carefully hardened. Registered at module scope,
// as early as possible, alongside the other process-level wiring above.
installGlobalCrashHandlers()

// Start server
async function main() {
  // SMI-4805: --version / --help must short-circuit before diagnostics, DB
  // init, or the stdio server start — otherwise the flag is swallowed by the
  // MCP SDK's stdio mode and the server runs instead of printing + exiting.
  const startupFlagOutput = resolveStartupFlag(process.argv.slice(2), PACKAGE_VERSION)
  if (startupFlagOutput !== null) {
    // SMI-7282: console.log goes to stderr (the core stdout guard); a flag's answer
    // belongs on stdout, so write it there explicitly.
    process.stdout.write(`${startupFlagOutput}\n`)
    return
  }

  // SMI-2163: Run startup diagnostics before anything else
  runStartupDiagnostics(PACKAGE_VERSION)

  // Handle --docs flag
  if (process.argv.includes('--docs') || process.argv.includes('-d')) {
    handleDocsFlag()
    return
  }

  // SMI-2208: Initialize database asynchronously with WASM fallback
  // CRITICAL: Must complete before any tool handlers access toolContext
  try {
    toolContext = await getToolContextAsync()
    // SMI-5615/SMI-5981: plain console.error of the resolved path (not raw env).
    console.error(buildDbInitializedLogMessage())
  } catch (error) {
    const errorDetail = error instanceof Error ? error.message : String(error)
    // SMI-5615: single '\n'-joined message reproduces the prior 8-line stderr
    // output. SMI-6991: the block is now chosen by failure kind rather than
    // printed for every failure — a corruption refusal must not be followed by
    // "switch drivers", which both drivers now refuse identically. The decision
    // lives in its own module because this file runs main() at import.
    logger.error(formatDbInitFailure(errorDetail, error), { err: error })
    process.exit(1)
  }

  // Run the synchronous (zero-network) part of first-time setup if needed.
  // `bundledSkills` are credited (without attribution) in the welcome message;
  // on a non-first-run self-heal there are none freshly installed here, so the
  // welcome message then lists only the registry skills.
  let bundledSkills: string[] = []
  if (isFirstRun()) {
    bundledSkills = await runFirstTimeSetup()
  } else {
    // SMI-4790: ensure the bundled `skillsmith` slash-command skill is installed
    // even on non-first-run (covers MCP-only users who never ran `skillsmith setup`,
    // and recovery if the skill was uninstalled). installBundledSkills() is
    // idempotent — it skips skills already present at the runtime path resolved
    // by `SKILLSMITH_CLIENT`. Opt out via SKILLSMITH_SKIP_SKILL_INSTALL=1.
    if (process.env.SKILLSMITH_SKIP_SKILL_INSTALL !== '1') {
      ensureSkillsmithSkillInstalled(PACKAGE_VERSION)
    }
  }

  // SMI-5582: Tier-1 registry install + self-heal. Runs on EVERY startup (not
  // just first-run) so users already past markFirstRunComplete() with the old
  // broken IDs get healed; it reconciles a persisted status file, retrying only
  // still-missing skills (≤1×/24h). FIRE-AND-FORGET (never awaited) — mirrors
  // checkForUpdates() below so a slow, now-timeout-guarded GitHub fetch cannot
  // delay server.connect(). Opt out via SKILLSMITH_TIER1_AUTOINSTALL_DISABLE=1
  // (registry path only; bundled assets above unaffected). Never throws.
  void maybeInstallMissingTier1Skills(toolContext, { bundledSkills }).catch(() => {})

  // SMI-1952: Auto-update check (non-blocking)
  if (process.env.SKILLSMITH_AUTO_UPDATE_CHECK !== 'false') {
    checkForUpdates(PACKAGE_NAME, PACKAGE_VERSION)
      .then((result) => {
        if (result?.updateAvailable) {
          // SMI-5893 Wave 10: resolveUpdateNotificationClient never throws
          // (code-review finding — an uncaught throw here would be silently
          // swallowed by the .catch() below, dropping this entire
          // notification) and stays undefined when SKILLSMITH_CLIENT is
          // unset rather than guessing claude-code.
          const client = resolveUpdateNotificationClient(process.env.SKILLSMITH_CLIENT)
          // SMI-5615: plain console.error, not disk-only logger.info
          console.error(formatUpdateNotification(result, client))
        }
      })
      .catch(() => {
        // Silent failure - don't block server startup
      })
  }

  // SMI-5541: continuous personal audit — throttled (≤1×/day), deduped, and
  // consent-gated SERVER-side. Fire-and-forget: maybeAutoNotifyAudit never
  // throws (all errors swallowed internally), so it cannot block or crash
  // startup. Opt out with SKILLSMITH_AUDIT_EMAIL_DISABLE=1.
  maybeAutoNotifyAudit().catch(() => {
    // Defensive: the helper already swallows everything; this is belt-and-braces.
  })

  // SMI-5009: probe embedding capability BEFORE serving any requests so the
  // module-load cache is warm and the first user search request doesn't race
  // with cold transformers initialisation. Probe is hard-bounded at 2s and
  // can never throw — see probeEmbeddingCapability for guarantees.
  await probeEmbeddingCapability()

  const transport = new StdioServerTransport()
  // SMI-5479: flush-on-shutdown wiring — see flushTelemetryOnShutdown above.
  // `onclose` covers the common MCP-host shutdown path (host closes stdio
  // without a signal); SIGTERM/SIGINT cover process-manager-driven shutdown.
  transport.onclose = shutdownAndExit
  process.on('SIGTERM', shutdownAndExit)
  process.on('SIGINT', shutdownAndExit)
  await server.connect(transport)
  // SMI-5615: plain console.error — startup-probe.test.ts waits on this exact stderr line.
  console.error('Skillsmith MCP server running')

  // SMI-5787: test-only seam letting an integration test deterministically
  // exercise installGlobalCrashHandlers() against a real running server,
  // without depending on a real, hard-to-reproduce runtime bug. Never set in
  // production; both are no-ops unless their env var is '1'.
  if (process.env.SKILLSMITH_TEST_FORCE_UNCAUGHT === '1') {
    setTimeout(() => {
      throw new Error('SKILLSMITH_TEST_FORCE_UNCAUGHT')
    }, 50)
  }
  if (process.env.SKILLSMITH_TEST_FORCE_UNHANDLED_REJECTION === '1') {
    setTimeout(() => {
      void Promise.reject(new Error('SKILLSMITH_TEST_FORCE_UNHANDLED_REJECTION'))
    }, 50)
  }
  // SMI-7282: test-only seam. While the server is serving, call the console
  // methods that write to stdout by default, so a spawn test can assert they
  // reach stderr and stdout carries only JSON-RPC. No-op unless set to '1'.
  if (process.env.SKILLSMITH_TEST_CONSOLE_PROBE === '1') {
    /* eslint-disable no-console -- deliberate: these calls are what the probe tests */
    console.log('SMI7282-PROBE-log')
    console.info('SMI7282-PROBE-info')
    console.debug('SMI7282-PROBE-debug')
    console.dir('SMI7282-PROBE-dir')
    /* eslint-enable no-console */
  }
}

// SMI-5615: was `main().catch(console.error)` — handled, so it exited 0 with
// no diagnostic beyond the console line. `logger.error` mirrors to
// console.error unconditionally (same stderr visibility) plus a disk record;
// `process.exit(1)` fixes the latent success-exit-code-on-failure gap.
main().catch((error: unknown) => {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
  logger.error(`Fatal error during startup: ${detail}`, { err: error })
  process.exit(1)
})
