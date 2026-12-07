/**
 * Maintenance run threads its request id to the stale sweep (SMI-7325)
 * @module scripts/tests/indexer/maintenance-request-id
 *
 * The run's request id becomes the stale sweep's finding `op`, so a maintenance run that drops it
 * (the sweep then mints its own random id) breaks the audit link between the run's audit row and
 * the findings it wrote.
 *
 *  - Node `runMaintenanceReconciliation`: behavioural, reconcileStaleSkills mocked, and the id the
 *    run was given must be the id the sweep receives (a distinctive value, compared for equality).
 *  - Deno `maintenance-helpers.ts` and `discovery-orchestrator.ts`: these import esm.sh URLs and
 *    `Deno.*`, so they cannot be loaded under vitest. A source-text pin, read through the git-crypt
 *    helpers, asserts the sweep call passes `requestId` as its third argument.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import { describeDecrypted, readUnlocked } from '../lib/git-crypt-lock.ts'

vi.mock('../../indexer/stale-reconciliation.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../indexer/stale-reconciliation.ts')>()
  return { ...original, reconcileStaleSkills: vi.fn() }
})
vi.mock('../../indexer/_shared/notification.ts', () => ({ notifyBulkQuarantine: vi.fn() }))
vi.mock('../../indexer/indexer-audit-log.ts', () => ({ writeIndexerAuditLog: vi.fn() }))

import { runMaintenanceReconciliation } from '../../indexer/maintenance-helpers.ts'
import { reconcileStaleSkills } from '../../indexer/stale-reconciliation.ts'
import type { IndexerRequest } from '../../indexer/indexer-types.ts'

const mockReconcile = vi.mocked(reconcileStaleSkills)
const noop = {} as unknown as SupabaseClient
const REQUEST_ID = 'req-maint-7325-distinct-9f3c'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('Node runMaintenanceReconciliation request id', () => {
  it('passes the request id it was given to reconcileStaleSkills', async () => {
    mockReconcile.mockResolvedValueOnce({
      staleQuarantined: 0,
      quarantinedIds: [],
      errors: [],
      verifiedLive: 0,
      transientSkipped: 0,
      maliciousQuarantined: 0,
    })

    await runMaintenanceReconciliation({
      supabase: noop,
      requestId: REQUEST_ID,
      body: {} as IndexerRequest,
      dryRun: true,
    })

    // Presence: the sweep ran exactly once, so the equality below is not vacuous.
    expect(mockReconcile).toHaveBeenCalledTimes(1)
    expect(mockReconcile.mock.calls[0][0]).toBe(noop)
    expect(mockReconcile.mock.calls[0][2]).toBe(REQUEST_ID)
  })
})

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const DENO_MAINTENANCE = resolve(REPO_ROOT, 'supabase/functions/indexer/maintenance-helpers.ts')
const DENO_DISCOVERY = resolve(REPO_ROOT, 'supabase/functions/indexer/discovery-orchestrator.ts')
const SWEEP_CALL = /reconcileStaleSkills\(\s*supabase,\s*staleThresholdDays,\s*requestId\s*\)/g

describeDecrypted(
  [DENO_MAINTENANCE, DENO_DISCOVERY],
  'Deno callers pass requestId to reconcileStaleSkills (source pin)',
  () => {
    it.each([
      ['maintenance-helpers.ts', DENO_MAINTENANCE],
      ['discovery-orchestrator.ts', DENO_DISCOVERY],
    ])('%s calls the sweep with requestId as its third argument', (_name, path) => {
      const source = readUnlocked(path)
      // Presence: the file does call the sweep at all (a read that returned nothing fails here).
      expect(source.match(/reconcileStaleSkills\(/g) ?? []).toHaveLength(1)
      expect(source.match(SWEEP_CALL) ?? []).toHaveLength(1)
    })
  }
)
