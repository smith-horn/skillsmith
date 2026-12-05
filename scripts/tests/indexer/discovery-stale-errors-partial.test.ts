/**
 * SMI-7325 m1: a discovery run is `partial`, not `success`, when its stale phase reported errors.
 *
 * Before: the discovery audit result was `failed === 0 ? 'success' : 'partial'`, so a sweep that could not
 * quarantine (the RPC is missing, the candidate query failed) still wrote a `success` row. Now an upsert
 * failure OR a stale-phase error makes the run `partial`, in both twins.
 *
 *  - Node: `writeDiscoveryAuditLog` is run against a mocked audit writer and the result argument is read.
 *  - Deno: the twin cannot be executed under Node (esm.sh imports, Deno.serve), so its expression is
 *    pinned as source text; the file is git-crypt encrypted, so that suite is guarded (SMI-7298).
 */

import { describe, it, expect, vi } from 'vitest'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describeDecrypted, readDecrypted } from '../lib/git-crypt-lock.ts'

const writeIndexerAuditLog = vi.fn<(...a: unknown[]) => Promise<undefined>>(async () => undefined)
vi.mock('../../indexer/indexer-runners.ts', () => ({
  writeIndexerAuditLog: (...a: unknown[]) => writeIndexerAuditLog(...a),
}))

import {
  writeDiscoveryAuditLog,
  type DiscoveryAuditLogInput,
} from '../../indexer/discovery-orchestrator.phase-split.ts'
import { newRateLimitTelemetry } from '../../indexer/_shared/rate-limit.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const DENO_DISCOVERY = resolve(REPO_ROOT, 'supabase/functions/indexer/discovery-orchestrator.ts')

function input(failed: number, staleErrors: number): DiscoveryAuditLogInput {
  return {
    requestId: 'req-1',
    topics: [],
    dryRun: false,
    found: 0,
    indexed: 0,
    updated: 0,
    failed,
    stale: 0,
    staleVerification: {
      verifiedLive: 0,
      transientSkipped: 0,
      maliciousQuarantined: 0,
      errors: staleErrors,
    },
    quality_gate_filtered: 0,
    meta_list_filtered: 0,
    multiline_truncated: 0,
    unchanged: 0,
    quarantined: 0,
    github_skill_count: 0,
    code_search: undefined,
    scoreDistribution: { highTrust: 0, community: 0, scores: [] },
    categorizedCount: 0,
    categoryAssignments: 0,
    wildcardExpansionCount: 0,
    subdirectory_search: undefined,
    cronSlot: null,
    rotationSource: 'fallback',
    discoveryPathCounts: {},
    highTrustFallbackHits: 0,
    telemetry: newRateLimitTelemetry(),
    concurrency: 1,
    killSwitchEngaged: false,
    treeHashCacheHits: 0,
    treeHashCacheMisses: 0,
    discoveryPhase: null,
  } as DiscoveryAuditLogInput
}

async function resultFor(failed: number, staleErrors: number): Promise<unknown> {
  writeIndexerAuditLog.mockClear()
  await writeDiscoveryAuditLog({} as never, input(failed, staleErrors))
  expect(writeIndexerAuditLog).toHaveBeenCalledTimes(1) // presence: the audit row was written
  return writeIndexerAuditLog.mock.calls[0][1]
}

describe('discovery audit result (Node)', () => {
  it('no failures and no stale errors: success', async () => {
    expect(await resultFor(0, 0)).toBe('success')
  })

  it('a stale-phase error alone makes the run partial', async () => {
    expect(await resultFor(0, 1)).toBe('partial')
  })

  it('an upsert failure alone still makes the run partial', async () => {
    expect(await resultFor(2, 0)).toBe('partial')
  })
})

describeDecrypted(DENO_DISCOVERY, 'discovery audit result (Deno twin, source text)', () => {
  const src = (readDecrypted(DENO_DISCOVERY) as string).replace(/\s+/g, ' ')

  it('is partial when the upserts failed OR the stale phase reported errors', () => {
    // The call keeps its `(supabase, result.failed === 0` prefix: index.maintenance.test.ts matches on it.
    expect(src).toContain(
      "await writeIndexerAuditLog(supabase, result.failed === 0 && staleResult.errors.length === 0 ? 'success' : 'partial', {"
    )
    // The old expression is gone from the audit call.
    expect(src).not.toContain("writeIndexerAuditLog(supabase, result.failed === 0 ? 'success'")
  })
})
