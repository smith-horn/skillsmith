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
const SWEEP = 'reconcileStaleSkills'

/** `reconcileStaleSkills` or `<anything>.reconcileStaleSkills` (a namespace or member call). */
function isSweepRef(e: ts.Expression): e is ts.Identifier | ts.PropertyAccessExpression {
  return (
    (ts.isIdentifier(e) && e.text === SWEEP) ||
    (ts.isPropertyAccessExpression(e) && e.name.text === SWEEP)
  )
}

interface SweepScan {
  /** The third sweep argument of each call, as written; '<missing>' or '<apply>' when not readable. */
  thirdArgs: string[]
  /** Uses of the name that are not a recognised call: an alias, a renamed import, a value passed around. */
  strayRefs: number
}

function scanSweep(source: string): SweepScan {
  const sf = ts.createSourceFile('pin.ts', source, ts.ScriptTarget.Latest, true)
  const thirdArgs: string[] = []
  const calleeNames = new Set<ts.Node>() // the identifier nodes that ARE the recognised callees
  let strayRefs = 0
  const argText = (a: ts.Expression | undefined): string =>
    !a ? '<missing>' : ts.isIdentifier(a) ? a.text : ts.SyntaxKind[a.kind]
  const nameNode = (e: ts.Identifier | ts.PropertyAccessExpression): ts.Node =>
    ts.isIdentifier(e) ? e : e.name
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (isSweepRef(callee)) {
        // direct, optional (`?.()`), or member call
        thirdArgs.push(argText(node.arguments[2]))
        calleeNames.add(nameNode(callee))
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        (callee.name.text === 'call' || callee.name.text === 'apply') &&
        isSweepRef(callee.expression)
      ) {
        // fn.call(thisArg, supabase, threshold, requestId); fn.apply cannot be read statically
        thirdArgs.push(callee.name.text === 'call' ? argText(node.arguments[3]) : '<apply>')
        calleeNames.add(nameNode(callee.expression))
      }
    }
    if (ts.isImportSpecifier(node)) {
      // `import { reconcileStaleSkills }` is fine; `import { reconcileStaleSkills as x }` hides every call.
      if (node.propertyName?.text === SWEEP && node.name.text !== SWEEP) strayRefs++
      return
    }
    if (ts.isIdentifier(node) && node.text === SWEEP && !calleeNames.has(node)) {
      // Visited after its call (pre-order), so a callee is already recorded; anything else is stray,
      // except a function's own declaration name.
      const p = node.parent
      const isDeclName =
        (ts.isFunctionDeclaration(p) || ts.isVariableDeclaration(p)) && p.name === node
      if (!isDeclName) strayRefs++
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { thirdArgs, strayRefs }
}

/** The third argument of each sweep call, as written. */
function thirdArgs(source: string): string[] {
  return scanSweep(source).thirdArgs
}

function expectOneSweepCallWithRequestId(source: string): void {
  const scan = scanSweep(source)
  // Exactly one real call (presence: a read that returned nothing fails here), passing requestId third,
  // and no other use of the name that could hide a second call.
  expect(scan.thirdArgs).toEqual(['requestId'])
  expect(scan.strayRefs).toBe(0)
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
    ['an optional call', 'await reconcileStaleSkills?.(supabase, t, requestId)\n', ['requestId']],
    ['a member call', 'await mod.reconcileStaleSkills(supabase, t)\n', ['<missing>']],
    ['a .call', 'await reconcileStaleSkills.call(null, supabase, t, requestId)\n', ['requestId']],
    ['an .apply', 'await reconcileStaleSkills.apply(null, args)\n', ['<apply>']],
  ])('%s', (_name, source, expected) => {
    expect(thirdArgs(source)).toEqual(expected)
  })

  it.each([
    [
      'a real call plus a member call that drops the id',
      'await reconcileStaleSkills(supabase, t, requestId)\nawait mod.reconcileStaleSkills(supabase, t)\n',
    ],
    [
      'a real call plus a local alias',
      'await reconcileStaleSkills(supabase, t, requestId)\nconst sweep = reconcileStaleSkills\nawait sweep(supabase, t)\n',
    ],
    [
      'a renamed import next to a real call',
      "import { reconcileStaleSkills as rss } from './s.ts'\nimport { reconcileStaleSkills } from './s.ts'\nawait reconcileStaleSkills(supabase, t, requestId)\nawait rss(supabase, t)\n",
    ],
  ])('%s fails the pin', (_name, source) => {
    expect(() => expectOneSweepCallWithRequestId(source)).toThrow()
  })

  it('an unrenamed import plus one real call passes the pin', () => {
    expect(() =>
      expectOneSweepCallWithRequestId(
        "import { reconcileStaleSkills } from './s.ts'\nawait reconcileStaleSkills(supabase, t, requestId)\n"
      )
    ).not.toThrow()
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
