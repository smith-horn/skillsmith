/**
 * SMI-5551: Verification-based stale quarantine + incident brake + canonical
 * threshold policy — the three "implement first, together" remediation items:
 *  1. Incident brake — `STALE_QUARANTINE_DISABLE` short-circuits the sweep
 *     before ANY query or write.
 *  2. Verification-based quarantine — an expired heartbeat triggers a DIRECT
 *     fetch of the skill's own repo_url; only a genuinely-terminal outcome
 *     (parse failure / 404) or a malicious scan quarantines. A transient fetch
 *     error leaves the row untouched; a live clean fetch refreshes
 *     `last_seen_at` instead of quarantining.
 *  3. One canonical threshold resolver shared by maintenance (7d) + discovery (30d).
 *
 * Shared-state audit (P-5): no destructive quarantine occurs solely from an
 * expired heartbeat; verification success refreshes the heartbeat; 404 / parse
 * failure / transient failure / malicious route distinctly; live-touch is CAS-safe.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isGitCryptEncrypted } from './parity-utils.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

// Module mocks (hoisted). The network layer is deterministic: fetchSkillMd
// routes on the repo name embedded in the Contents API URL, so fixtures pick
// their verification outcome via their repo_url — no per-test mock mutation.

// SMI-7325: the sweep quarantines through quarantine-returning.ts (REAL, not mocked: these tests
// observe the RPC calls on the db double). Only the FINDING_STALE constant is stubbed here.
vi.mock('../../indexer/_shared/quarantine.ts', () => ({
  FINDING_STALE: {
    type: 'stale',
    severity: 'info',
    description: 'Skill repository not found during recent indexer runs',
    lineNumber: 0,
  },
}))

vi.mock('../../indexer/_shared/github-auth.ts', () => ({
  buildGitHubHeaders: vi.fn(async () => ({})),
}))

vi.mock('../../indexer/_shared/skill-md-fetch.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../indexer/_shared/skill-md-fetch.ts')>()
  return {
    ...actual, // real parseSkillMdUrl — fixtures carry real GitHub URL shapes
    fetchSkillMd: vi.fn(async (parsed: { apiUrl: string }) => {
      if (parsed.apiUrl.includes('/repos/acme/transient/')) {
        return { kind: 'transient' as const, status: 403 }
      }
      if (parsed.apiUrl.includes('/repos/acme/symlink/')) {
        return {
          kind: 'unreadable' as const,
          reason: 'symlink' as const,
          status: 200 as const,
          detail: '../x',
        }
      }
      if (parsed.apiUrl.includes('/repos/acme/legal/')) {
        return { kind: 'unavailable' as const, status: 451 as const }
      }
      if (parsed.apiUrl.includes('/repos/acme/live-clean/')) {
        return { kind: 'content' as const, content: 'clean skill content' }
      }
      if (parsed.apiUrl.includes('/repos/acme/malicious/')) {
        return { kind: 'content' as const, content: 'MALICIOUS skill content' }
      }
      if (parsed.apiUrl.includes('/repos/acme/truncated/')) {
        return { kind: 'content' as const, content: 'TRUNCATED skill content' }
      }
      return { kind: 'not-found' as const }
    }),
  }
})

vi.mock('../../indexer/_shared/security-scanner-edge.ts', () => ({
  scanSkillContent: vi.fn(async (content: string) => {
    if (content.includes('TRUNCATED')) {
      return {
        findings: [],
        riskScore: 0,
        passed: true,
        contentHash: 'hash-truncated',
        multilineTruncated: true,
      }
    }
    return content.includes('MALICIOUS')
      ? {
          findings: [{ type: 'code_execution', severity: 'critical' }],
          riskScore: 90,
          passed: false,
          contentHash: 'hash-bad',
        }
      : { findings: [], riskScore: 0, passed: true, contentHash: 'hash-clean' }
  }),
  // SMI-6020: stale-reconciliation.ts now calls shouldQuarantineFailClosed +
  // isScanTruncated (not shouldQuarantine directly) — the stub MUST carry the
  // same fail-closed semantics or T2.24 would pass vacuously (design §2.7 note).
  shouldQuarantineFailClosed: (scan: { riskScore: number; multilineTruncated?: boolean }) =>
    scan.riskScore >= 40 || scan.multilineTruncated === true,
  isScanTruncated: (scan: { multilineTruncated?: boolean }) => scan.multilineTruncated === true,
  summarizeFindings: (findings: Array<{ type: string }>) => findings.map((f) => f.type).join(', '),
}))

// Import AFTER vi.mock declarations.
import {
  reconcileStaleSkills,
  verifyAndReconcileStaleSkill,
  resolveStaleThresholdDays,
  MAINTENANCE_STALE_DEFAULT_DAYS,
  DISCOVERY_STALE_DEFAULT_DAYS,
  STALE_QUARANTINE_DISABLE_ENV,
  type StaleCandidateRow,
} from '../../indexer/stale-reconciliation.ts'
import {
  resolveMaintenanceStaleThreshold,
  classifyMaintenanceResult,
} from '../../indexer/maintenance-helpers.ts'
import { buildGitHubHeaders } from '../../indexer/_shared/github-auth.ts'

const mockBuildHeaders = vi.mocked(buildGitHubHeaders)

// Fixtures + capture-mock DB

function makeRow(id: string, repo: string | null): StaleCandidateRow {
  return {
    id,
    author: 'acme',
    name: `skill-${id}`,
    repo_url: repo,
    skill_path: null,
    last_seen_at: '2026-06-28T00:00:00.000Z',
  }
}

interface UpdateCapture {
  payload: Record<string, unknown>
  filters: Array<[string, unknown]>
}

/**
 * Chainable Supabase double capturing update payloads + filters. `selectRows`
 * feeds the candidate query; `updateData` controls what each `.update()`
 * chain resolves with (default: one affected row).
 */
function makeDb(opts: {
  selectRows?: StaleCandidateRow[]
  selectError?: { message: string } | null
  updateData?: (c: UpdateCapture) => { data: unknown[] | null; error: { message: string } | null }
  /** SMI-7325: what quarantine_skills_returning returns. Default: every sent row, before_reason null. */
  rpcResult?: (params: { p_rows: Array<{ id: string; seen_at: string }> }) => {
    data: unknown
    error: { message: string; code?: string } | null
  }
}): {
  db: SupabaseClient
  updates: UpdateCapture[]
  selectCalls: number[]
  rpcCalls: Array<[string, Record<string, unknown>]>
  audits: Array<Record<string, unknown>>
} {
  const updates: UpdateCapture[] = []
  const selectCalls: number[] = []
  const rpcCalls: Array<[string, Record<string, unknown>]> = []
  const audits: Array<Record<string, unknown>> = []
  const db = {
    rpc(name: string, params: Record<string, unknown>) {
      rpcCalls.push([name, params])
      const p = params as { p_rows: Array<{ id: string; seen_at: string }> }
      return Promise.resolve(
        opts.rpcResult
          ? opts.rpcResult(p)
          : {
              data: p.p_rows.map((r) => ({ skill_id: r.id, before_reason: null })),
              error: null,
            }
      )
    },
    from(table?: string) {
      if (table === 'audit_logs') {
        return {
          insert(payload: Record<string, unknown>) {
            audits.push(payload)
            return Promise.resolve({ error: null })
          },
        }
      }
      return {
        select() {
          selectCalls.push(1)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- chainable test double
          const chain: any = {
            lt: () => chain,
            eq: () => chain,
            order: () => chain,
            limit: async () => ({
              data: opts.selectRows ?? [],
              error: opts.selectError ?? null,
            }),
          }
          return chain
        },
        update(payload: Record<string, unknown>) {
          const capture: UpdateCapture = { payload, filters: [] }
          updates.push(capture)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- chainable test double
          const chain: any = {
            eq(col: string, val: unknown) {
              capture.filters.push([col, val])
              return chain
            },
            select: async () =>
              opts.updateData ? opts.updateData(capture) : { data: [{ id: 'x' }], error: null },
          }
          return chain
        },
      }
    },
  }
  return { db: db as unknown as SupabaseClient, updates, selectCalls, rpcCalls, audits }
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

// Item 3 — canonical threshold policy

describe('resolveStaleThresholdDays — canonical policy (SMI-5551 item 3)', () => {
  it('caller defaults are 7 (maintenance) and 30 (discovery)', () => {
    expect(MAINTENANCE_STALE_DEFAULT_DAYS).toBe(7)
    expect(DISCOVERY_STALE_DEFAULT_DAYS).toBe(30)
  })

  it('honors any positive finite numeric override', () => {
    expect(resolveStaleThresholdDays(14, 7)).toBe(14)
    expect(resolveStaleThresholdDays(7.5, 30)).toBe(7.5)
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['zero', 0],
    ['negative', -3],
    ['string', '7'],
  ])('falls back to the caller default on %s', (_label, raw) => {
    expect(resolveStaleThresholdDays(raw, MAINTENANCE_STALE_DEFAULT_DAYS)).toBe(7)
    expect(resolveStaleThresholdDays(raw, DISCOVERY_STALE_DEFAULT_DAYS)).toBe(30)
  })

  it('resolveMaintenanceStaleThreshold delegates to the canonical resolver', () => {
    expect(resolveMaintenanceStaleThreshold({})).toBe(7)
    expect(resolveMaintenanceStaleThreshold({ staleThresholdDays: 14 })).toBe(14)
    expect(resolveMaintenanceStaleThreshold({ staleThresholdDays: Infinity })).toBe(7)
  })
})

// Item 1 — incident brake

describe('reconcileStaleSkills — incident brake (SMI-5551 item 1)', () => {
  it.each([['1'], ['true'], ['TRUE'], [' true ']])(
    'env %j short-circuits before any query or write',
    async (value) => {
      vi.stubEnv(STALE_QUARANTINE_DISABLE_ENV, value)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { db, updates, selectCalls, rpcCalls } = makeDb({ selectRows: [makeRow('r1', null)] })

      const result = await reconcileStaleSkills(db, 7)

      expect(result).toEqual({
        staleQuarantined: 0,
        quarantinedIds: [],
        errors: [],
        verifiedLive: 0,
        transientSkipped: 0,
        maliciousQuarantined: 0,
      })
      expect(selectCalls).toHaveLength(0) // no candidate query
      expect(updates).toHaveLength(0) // no writes
      expect(rpcCalls).toHaveLength(0)
      expect(mockBuildHeaders).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(STALE_QUARANTINE_DISABLE_ENV))
    }
  )

  it.each([['0'], [''], ['false']])('env %j does NOT engage the brake', async (value) => {
    vi.stubEnv(STALE_QUARANTINE_DISABLE_ENV, value)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { db, selectCalls } = makeDb({ selectRows: [] })

    await reconcileStaleSkills(db, 7)

    expect(selectCalls).toHaveLength(1) // sweep proceeded to the candidate query
  })
})

// Item 2 — per-candidate verification outcomes

describe('verifyAndReconcileStaleSkill — outcome routing (SMI-5551 item 2)', () => {
  it('unparseable repo_url → confirmed-dead, no write', async () => {
    const { db, updates } = makeDb({})
    const outcome = await verifyAndReconcileStaleSkill(db, makeRow('x', 'not-a-github-url'), {})
    expect(outcome).toBe('confirmed-dead')
    expect(updates).toHaveLength(0)
  })

  it('SKILL.md 404 → confirmed-dead, no write (caller batches the quarantine)', async () => {
    const { db, updates } = makeDb({})
    const outcome = await verifyAndReconcileStaleSkill(
      db,
      makeRow('x', 'https://github.com/acme/gone'),
      {}
    )
    expect(outcome).toBe('confirmed-dead')
    expect(updates).toHaveLength(0)
  })

  it('transient fetch error → transient, row left completely untouched', async () => {
    const { db, updates } = makeDb({})
    const outcome = await verifyAndReconcileStaleSkill(
      db,
      makeRow('x', 'https://github.com/acme/transient'),
      {}
    )
    expect(outcome).toBe('transient')
    expect(updates).toHaveLength(0)
  })

  // SMI-7325: deterministic non-content answers are not proof of death. Same no-write skip a
  // transient takes (the sweep's rule is unchanged); distinct outcomes so they are counted apart.
  it.each([
    ['symlink', 'unreadable'],
    ['legal', 'unavailable'],
  ])('%s answer → %s, row left completely untouched', async (repo, expected) => {
    const { db, updates, rpcCalls } = makeDb({})
    const outcome = await verifyAndReconcileStaleSkill(
      db,
      makeRow('x', `https://github.com/acme/${repo}`),
      {}
    )
    expect(outcome).toBe(expected)
    expect(updates).toHaveLength(0)
    expect(rpcCalls).toHaveLength(0)
  })

  it('live + clean → live-refreshed: CAS heartbeat touch, never quarantined', async () => {
    const { db, updates } = makeDb({})
    const outcome = await verifyAndReconcileStaleSkill(
      db,
      makeRow('x', 'https://github.com/acme/live-clean'),
      {}
    )
    expect(outcome).toBe('live-refreshed')
    expect(updates).toHaveLength(1)
    const touch = updates[0]
    expect(touch.payload).toMatchObject({
      content_hash: 'hash-clean',
      security_score: 0,
    })
    expect(typeof touch.payload.last_seen_at).toBe('string')
    expect(touch.payload).not.toHaveProperty('quarantined')
    // E1-style CAS: guarded on quarantined=false so a concurrent quarantine wins.
    expect(touch.filters).toContainEqual(['id', 'x'])
    expect(touch.filters).toContainEqual(['quarantined', false])
  })

  it('live + clean but CAS lost → cas-skipped', async () => {
    const { db } = makeDb({ updateData: () => ({ data: [], error: null }) })
    const outcome = await verifyAndReconcileStaleSkill(
      db,
      makeRow('x', 'https://github.com/acme/live-clean'),
      {}
    )
    expect(outcome).toBe('cas-skipped')
  })

  it('live + malicious → malicious-quarantined with the REAL finding, not stale', async () => {
    const { db, updates } = makeDb({})
    const outcome = await verifyAndReconcileStaleSkill(
      db,
      makeRow('x', 'https://github.com/acme/malicious'),
      {}
    )
    expect(outcome).toBe('malicious-quarantined')
    expect(updates).toHaveLength(1)
    const q = updates[0]
    expect(q.payload.quarantined).toBe(true)
    expect(q.payload.quarantine_reason).toBe('code_execution')
    expect(q.payload.quarantine_reason).not.toBe('stale')
    expect(q.payload.security_score).toBe(90)
    expect(Array.isArray(q.payload.security_findings)).toBe(true)
    // Fail-closed: matched by id only (no quarantined CAS — end-state wins).
    expect(q.filters).toEqual([['id', 'x']])
  })

  it('malicious write failure → error (row left as-is)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { db } = makeDb({ updateData: () => ({ data: null, error: { message: 'boom' } }) })
    const outcome = await verifyAndReconcileStaleSkill(
      db,
      makeRow('x', 'https://github.com/acme/malicious'),
      {}
    )
    expect(outcome).toBe('error')
    expect(errSpy).toHaveBeenCalled()
  })

  // T2.24 (SMI-6020, design §2.7): a truncated (score 0, multilineTruncated:
  // true) scan on a live row must quarantine — fail-closed — not live-refresh.
  it('live + truncated scan → malicious-quarantined, no security_score key in the update', async () => {
    const { db, updates } = makeDb({})
    const outcome = await verifyAndReconcileStaleSkill(
      db,
      makeRow('x', 'https://github.com/acme/truncated'),
      {}
    )
    expect(outcome).toBe('malicious-quarantined')
    expect(updates).toHaveLength(1)
    const q = updates[0]
    expect(q.payload.quarantined).toBe(true)
    expect(q.payload).not.toHaveProperty('security_score')
    expect(q.payload).not.toHaveProperty('security_findings')
  })
})

// Item 2 — full-sweep routing

describe('reconcileStaleSkills — verification sweep routing (SMI-5551 item 2)', () => {
  it('quarantines ONLY directly-verified terminal rows; transient and live rows survive', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const rows = [
      makeRow('dead-404', 'https://github.com/acme/gone'),
      makeRow('flaky', 'https://github.com/acme/transient'),
      makeRow('alive', 'https://github.com/acme/live-clean'),
      makeRow('evil', 'https://github.com/acme/malicious'),
      makeRow('unparseable', 'not-a-github-url'),
    ]
    const { db, updates, rpcCalls } = makeDb({ selectRows: rows })

    const result = await reconcileStaleSkills(db, 7)

    // Terminal rows (404 + parse failure) went through the id-returning RPC with the
    // 'stale' reason — exactly the rows the unchanged rule calls dead, nothing else did.
    expect(rpcCalls).toHaveLength(1)
    const [rpcName, rpcParams] = rpcCalls[0]
    expect(rpcName).toBe('quarantine_skills_returning')
    const sent = rpcParams as {
      p_rows: Array<{ id: string; seen_at: string }>
      p_reason: string
      p_finding: { type: string; op: string }
    }
    expect(sent.p_rows.map((r) => r.id)).toEqual(['dead-404', 'unparseable'])
    // seen_at is the row's last_seen_at exactly as loaded (the RPC's re-sighting guard).
    expect(sent.p_rows.every((r) => r.seen_at === '2026-06-28T00:00:00.000Z')).toBe(true)
    expect(sent.p_finding.type).toBe('stale')
    expect(typeof sent.p_finding.op).toBe('string')
    expect(sent.p_finding.op.length).toBeGreaterThan(0)
    expect(sent.p_reason).toBe('stale')

    expect(result.staleQuarantined).toBe(2)
    expect(result.maliciousQuarantined).toBe(1)
    expect(result.verifiedLive).toBe(1)
    expect(result.transientSkipped).toBe(1)
    expect(result.errors).toHaveLength(0)
    // Notification set covers stale-dead AND malicious quarantines.
    expect([...result.quarantinedIds].sort()).toEqual(['dead-404', 'evil', 'unparseable'])

    // Row-level writes: one live-touch + one malicious quarantine — the
    // transient row got NO write of any kind (retried next cycle).
    expect(updates).toHaveLength(2)
    const touched = updates.find((u) => !('quarantined' in u.payload))
    expect(touched?.filters).toContainEqual(['id', 'alive'])
    const quarantined = updates.find((u) => u.payload.quarantined === true)
    expect(quarantined?.filters).toContainEqual(['id', 'evil'])
  })

  it('an expired heartbeat ALONE never quarantines (live rows all refresh)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const rows = [
      makeRow('a', 'https://github.com/acme/live-clean'),
      makeRow('b', 'https://github.com/acme/live-clean'),
    ]
    const { db, rpcCalls } = makeDb({ selectRows: rows })

    const result = await reconcileStaleSkills(db, 7)

    expect(rpcCalls).toHaveLength(0)
    expect(result.staleQuarantined).toBe(0)
    expect(result.verifiedLive).toBe(2)
    expect(result.quarantinedIds).toEqual([])
  })

  it('returns the empty-sweep shape without building headers when no candidates', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { db } = makeDb({ selectRows: [] })

    const result = await reconcileStaleSkills(db, 7)

    expect(result.staleQuarantined).toBe(0)
    expect(mockBuildHeaders).not.toHaveBeenCalled()
  })

  it('fails safe when GitHub headers cannot be built: error recorded, ZERO quarantines', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    mockBuildHeaders.mockRejectedValueOnce(new Error('no token'))
    const { db, updates, rpcCalls } = makeDb({
      selectRows: [makeRow('dead-404', 'https://github.com/acme/gone')],
    })

    const result = await reconcileStaleSkills(db, 7)

    expect(result.staleQuarantined).toBe(0)
    expect(result.errors.some((e) => e.includes('no token'))).toBe(true)
    expect(rpcCalls).toHaveLength(0)
    expect(updates).toHaveLength(0)
  })

  // T3 (SMI-7325 F1): a candidate-query failure used to return the bare zero result, so a sweep that
  // timed out reported `success` (52 consecutive sweeps did). It must surface in `errors`, which is
  // what maintenance classifies as 'partial'.
  it('query error is surfaced in errors, and nothing is quarantined', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { db, rpcCalls } = makeDb({ selectError: { message: 'db down' } })

    const result = await reconcileStaleSkills(db, 7)

    expect(result.staleQuarantined).toBe(0)
    expect(errSpy).toHaveBeenCalled()
    expect(rpcCalls).toHaveLength(0)
    expect(result.errors).toEqual(['Stale candidate query failed: db down'])
    // The consumer's classification of that result: maintenance reports 'partial', not 'success'.
    expect(classifyMaintenanceResult(result, 1000).auditResult).toBe('partial')
  })

  // T2 (SMI-7325 F6): `quarantinedIds = confirmedDeadIds.slice(0, quarantined)` named the first N
  // input ids when the CAS skipped any row, so the wrong authors were notified. The notified ids
  // are exactly the ids the RPC returned.
  it('notifies exactly the ids the RPC returned, not a prefix of the input', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const rows = ['a', 'b', 'c'].map((id) => makeRow(id, 'https://github.com/acme/gone'))
    const { db, rpcCalls, audits } = makeDb({
      selectRows: rows,
      // the RPC skipped a and c (already quarantined / re-sighted): only b changed
      rpcResult: () => ({ data: [{ skill_id: 'b', before_reason: 'old-reason' }], error: null }),
    })

    const result = await reconcileStaleSkills(db, 7)

    expect(rpcCalls).toHaveLength(1) // presence: the RPC path ran
    expect((rpcCalls[0][1] as { p_rows: unknown[] }).p_rows).toHaveLength(3)
    expect(result.quarantinedIds).toEqual(['b'])
    expect(result.staleQuarantined).toBe(1)
    // excluded = input - returned is logged, and the audit row carries the before-image.
    const summary = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes('returned_ids='))
    expect(summary).toContain('returned_ids=1 excluded=2')
    expect(audits).toHaveLength(1)
    const meta = audits[0].metadata as Record<string, unknown>
    expect(meta.returned).toEqual([{ skill_id: 'b', before_reason: 'old-reason' }])
    expect(meta.excluded).toBe(2)
    expect(typeof meta.op).toBe('string')
  })

  // SMI-7325 plan section 5: the finding's `op` is the run's request id, so the finding on each
  // skill, the audit row and the rollback are keyed by the same id.
  it('uses the supplied request id as the finding op and on the audit row', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const rows = [makeRow('a', 'https://github.com/acme/gone')]
    const { db, rpcCalls, audits } = makeDb({ selectRows: rows })

    await reconcileStaleSkills(db, 7, 'req-xyz')

    expect((rpcCalls[0][1] as { p_finding: { op: string } }).p_finding.op).toBe('req-xyz')
    expect((audits[0].metadata as { op: string }).op).toBe('req-xyz')
  })

  it('a caller with no request id gets a generated op, which is logged', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const rows = [makeRow('a', 'https://github.com/acme/gone')]
    const { db, rpcCalls } = makeDb({ selectRows: rows })

    await reconcileStaleSkills(db, 7)

    const op = (rpcCalls[0][1] as { p_finding: { op: string } }).p_finding.op
    expect(op.length).toBeGreaterThan(0)
    const lines = log.mock.calls.map((c) => String(c[0]))
    expect(lines).toContain(`[StaleDetection] no request id supplied; op=${op}`)
  })

  it('the summary line reports capped alongside returned_ids and excluded', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const rows = [makeRow('a', 'https://github.com/acme/gone')]
    const { db } = makeDb({ selectRows: rows })

    await reconcileStaleSkills(db, 7, 'req-xyz')

    const summary = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes('returned_ids='))
    expect(summary).toContain('returned_ids=1 excluded=0 capped=0')
  })

  // T18 (SMI-7325 R3-11): an RPC error quarantines and notifies nothing, with NO fallback to
  // direct row updates (the old helper fell back, which also named the wrong ids).
  it('an RPC error: one errors entry, no skills update, no ids to notify, no audit row', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const rows = [makeRow('dead-404', 'https://github.com/acme/gone')]
    const { db, updates, rpcCalls, audits } = makeDb({
      selectRows: rows,
      rpcResult: () => ({ data: null, error: { message: 'function does not exist' } }),
    })

    const result = await reconcileStaleSkills(db, 7)

    expect(rpcCalls).toHaveLength(1) // presence: the RPC was attempted
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toContain('function does not exist')
    expect(result.quarantinedIds).toEqual([])
    expect(result.staleQuarantined).toBe(0)
    expect(updates).toHaveLength(0) // no direct-update fallback
    expect(audits).toHaveLength(0)
  })

  // SMI-7325: the migration is not applied. The sweep fails closed and loud: one specific error, no
  // direct-update fallback, no ids to notify, and maintenance classifies the run 'partial'.
  it('a missing quarantine_skills_returning: specific error, no fallback, run is partial', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { db, updates, rpcCalls } = makeDb({
      selectRows: [makeRow('dead-404', 'https://github.com/acme/gone')],
      rpcResult: () => ({
        data: null,
        error: { code: 'PGRST202', message: 'Could not find the function' },
      }),
    })

    const result = await reconcileStaleSkills(db, 7, 'req-1')

    expect(rpcCalls).toHaveLength(1) // presence: the RPC was attempted
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toContain(
      'quarantine_skills_returning missing: apply migration 20261204000000 first'
    )
    expect(result.errors[0]).toContain('PGRST202: Could not find the function')
    expect(updates).toHaveLength(0)
    expect(result.quarantinedIds).toEqual([])
    expect(classifyMaintenanceResult(result, 1000).auditResult).toBe('partial')
  })

  it('counts unreadable and unavailable rows as transient-skipped, with no write', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const rows = [
      makeRow('s1', 'https://github.com/acme/symlink'),
      makeRow('l1', 'https://github.com/acme/legal'),
      makeRow('t1', 'https://github.com/acme/transient'),
    ]
    const { db, updates, rpcCalls } = makeDb({ selectRows: rows })

    const result = await reconcileStaleSkills(db, 7)

    expect(result.transientSkipped).toBe(3)
    expect(updates).toHaveLength(0)
    expect(rpcCalls).toHaveLength(0)
    expect(result.quarantinedIds).toEqual([])
  })
})

// Deno-twin alignment guards (source-text; the esm.sh twin can't be executed
// under Node vitest for its env/read paths — mirrors the SMI-5358 pattern in
// stale-reconciliation-boundary.test.ts).

describe('SMI-5551 twin alignment — Deno sources carry the same three items', () => {
  const denoStale = resolve(REPO_ROOT, 'supabase/functions/indexer/stale-reconciliation.ts')
  const denoFetch = resolve(REPO_ROOT, 'supabase/functions/_shared/skill-md-fetch.ts')
  const denoMaint = resolve(REPO_ROOT, 'supabase/functions/indexer/maintenance-helpers.ts')
  const denoDisc = resolve(REPO_ROOT, 'supabase/functions/indexer/discovery-orchestrator.ts')

  it.skipIf(isGitCryptEncrypted(denoStale))(
    'Deno stale-reconciliation has the brake, verification, and canonical resolver',
    () => {
      const src = readFileSync(denoStale, 'utf8')
      expect(src).toContain('STALE_QUARANTINE_DISABLE')
      expect(src).toContain('fetchSkillMd(')
      expect(src).toContain("fetched.kind === 'transient'")
      expect(src).toContain('verifyAndReconcileStaleSkill')
      expect(src).toContain('export function resolveStaleThresholdDays')
      // SMI-7325: the id-returning RPC is fed ONLY the directly-verified dead set, the candidate
      // query failure is surfaced, and the unreadable/unavailable kinds take the no-write skip.
      expect(src.replace(/\s+/g, ' ')).toContain(
        'quarantineSkillsReturning( supabase, confirmedDead,'
      )
      expect(src).toContain('Stale candidate query failed')
      expect(src).toContain('capped=${capped}')
      expect(src).toContain('const op = requestId ?? crypto.randomUUID()')
      expect(src).toContain("fetched.kind === 'unreadable'")
      expect(src).toContain("fetched.kind === 'unavailable'")
      expect(src).not.toContain('quarantineSkillsBatch')
    }
  )

  it.skipIf(isGitCryptEncrypted(denoFetch))(
    'Deno skill-md-fetch twin exists with the transient/not-found split',
    () => {
      const src = readFileSync(denoFetch, 'utf8')
      expect(src).toContain('export function parseSkillMdUrl')
      expect(src).toContain("kind: 'transient'")
      expect(src).toContain("kind: 'not-found'")
      expect(src).toContain("kind: 'unreadable'")
      expect(src).toContain("kind: 'unavailable'")
    }
  )

  it.skipIf(isGitCryptEncrypted(denoMaint))(
    'Deno maintenance-helpers delegates to the canonical resolver',
    () => {
      const src = readFileSync(denoMaint, 'utf8')
      expect(src).toContain('resolveStaleThresholdDays(')
      expect(src).toContain('MAINTENANCE_STALE_DEFAULT_DAYS')
    }
  )

  it.skipIf(isGitCryptEncrypted(denoDisc))(
    'Deno discovery-orchestrator delegates to the canonical resolver',
    () => {
      const src = readFileSync(denoDisc, 'utf8')
      expect(src).toContain('resolveStaleThresholdDays(')
      expect(src).toContain('DISCOVERY_STALE_DEFAULT_DAYS')
    }
  )

  it('Node phase-split delegates to the canonical resolver (runs in every lane)', () => {
    const src = readFileSync(
      resolve(REPO_ROOT, 'scripts/indexer/discovery-orchestrator.phase-split.ts'),
      'utf8'
    )
    expect(src).toContain('resolveStaleThresholdDays(')
    expect(src).toContain('DISCOVERY_STALE_DEFAULT_DAYS')
  })
})
