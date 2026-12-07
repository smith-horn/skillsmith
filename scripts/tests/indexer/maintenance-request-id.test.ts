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
import { readFileSync } from 'node:fs'
import * as ts from 'typescript'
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
const NODE_DISCOVERY = resolve(REPO_ROOT, 'scripts/indexer/discovery-orchestrator.phase-split.ts')
// Source pins read the SYNTAX TREE, not the text: comments, strings, template literals and regex literals
// are not calls, so none of them can satisfy or hide a pin (PR #3343 gate: a comment-stripping regex was
// fooled by a `//` in a template string and could eat code after a regex literal).
function sweepCalls(source: string): ts.CallExpression[] {
  const sf = ts.createSourceFile('pin.ts', source, ts.ScriptTarget.Latest, true)
  const calls: ts.CallExpression[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'reconcileStaleSkills'
    ) {
      calls.push(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return calls
}

/** The third argument of each sweep call, as written (identifier text, or the node kind if it is not one). */
function thirdArgs(source: string): string[] {
  return sweepCalls(source).map((c) => {
    const a = c.arguments[2]
    if (!a) return '<missing>'
    return ts.isIdentifier(a) ? a.text : ts.SyntaxKind[a.kind]
  })
}

function expectOneSweepCallWithRequestId(source: string): void {
  // Exactly one real call (presence: a read that returned nothing fails here), passing requestId third.
  expect(thirdArgs(source)).toEqual(['requestId'])
}

describe('Node discovery passes requestId to reconcileStaleSkills (source pin)', () => {
  it('discovery-orchestrator.phase-split.ts calls the sweep with requestId as its third argument', () => {
    expectOneSweepCallWithRequestId(readFileSync(NODE_DISCOVERY, 'utf8'))
  })
})

describe('the source pin reads calls, not text', () => {
  it.each([
    ['a line comment', '// await reconcileStaleSkills(supabase, s, requestId)\n', []],
    ['a block comment', '/* reconcileStaleSkills(supabase, s, requestId) */\n', []],
    ['a string', "const s = 'reconcileStaleSkills(supabase, s, requestId)'\n", []],
    ['a template literal', 'const s = `// reconcileStaleSkills(supabase, s, requestId)`\n', []],
    ['a real call', 'await reconcileStaleSkills(supabase, threshold, requestId)\n', ['requestId']],
    [
      'a real call after a regex literal with //',
      'const r = /\\/\\//; await reconcileStaleSkills(supabase, t, requestId)\n',
      ['requestId'],
    ],
    ['a dropped argument', 'await reconcileStaleSkills(supabase, t)\n', ['<missing>']],
    ['a different id', 'await reconcileStaleSkills(supabase, t, otherId)\n', ['otherId']],
  ])('%s', (_name, source, expected) => {
    expect(thirdArgs(source)).toEqual(expected)
  })
})

describeDecrypted(
  [DENO_MAINTENANCE, DENO_DISCOVERY],
  'Deno callers pass requestId to reconcileStaleSkills (source pin)',
  () => {
    it.each([
      ['maintenance-helpers.ts', DENO_MAINTENANCE],
      ['discovery-orchestrator.ts', DENO_DISCOVERY],
    ])('%s calls the sweep with requestId as its third argument', (_name, path) => {
      expectOneSweepCallWithRequestId(readUnlocked(path))
    })
  }
)
