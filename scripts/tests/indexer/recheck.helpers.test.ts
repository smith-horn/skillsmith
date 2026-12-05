/**
 * SMI-5445 Wave 1: Unit tests for recheck.helpers.ts.
 *
 * Covers:
 *   - isSiblingFinding (H4 predicate): filePath != null && !== ''
 *   - getRecheckMaxSiblingClears (C2): default + env override + clamp
 *   - loadPass3Candidates (H1): RPC call, row mapping, empty result, error propagation
 *   - loadPass1Keyset / countDeferredExcludedSafe (SMI-7325 T9): keyset paging over a non-unique order
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  isSiblingFinding,
  isSiblingQuarantineRow,
  getRecheckMaxSiblingClears,
  loadPass3Candidates,
  loadPass1Keyset,
  countDeferredExcludedSafe,
} from '../../indexer/recheck.helpers.ts'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { StaleQuarantinedRow } from '../../indexer/revalidate-stale-quarantines.ts'

// ---------------------------------------------------------------------------
// isSiblingFinding (H4)
// ---------------------------------------------------------------------------

describe('isSiblingFinding — H4 predicate', () => {
  it('returns true when filePath is a non-empty string', () => {
    expect(isSiblingFinding({ type: 'code_execution', filePath: '.mcp.json' })).toBe(true)
    expect(isSiblingFinding({ type: 'data_exfiltration', filePath: 'package.json' })).toBe(true)
  })

  it('returns false when filePath is null', () => {
    expect(isSiblingFinding({ type: 'code_execution', filePath: null })).toBe(false)
  })

  it('returns false when filePath is undefined (absent from object)', () => {
    expect(isSiblingFinding({ type: 'code_execution' })).toBe(false)
  })

  it('returns false when filePath is the empty string', () => {
    expect(isSiblingFinding({ type: 'code_execution', filePath: '' })).toBe(false)
  })

  it('returns false for null input', () => {
    expect(isSiblingFinding(null)).toBe(false)
  })

  it('returns false for non-object input', () => {
    expect(isSiblingFinding('some-string')).toBe(false)
    expect(isSiblingFinding(42)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// isSiblingQuarantineRow (C2-low: single canonical PASS-3 predicate)
// ---------------------------------------------------------------------------

describe('isSiblingQuarantineRow — canonical PASS-3 predicate', () => {
  function row(overrides: Partial<StaleQuarantinedRow> = {}): StaleQuarantinedRow {
    return {
      id: 'r-1',
      author: 'acme',
      name: 'skill',
      repo_url: 'https://github.com/acme/skill',
      skill_path: null,
      quarantine_reason: 'security: code_execution in .mcp.json',
      security_findings: [{ type: 'code_execution', filePath: '.mcp.json' }],
      quarantined: true,
      last_seen_at: '2025-12-01T00:00:00.000Z',
      ...overrides,
    }
  }

  it('returns true for a quarantined security row with a filePath finding', () => {
    expect(isSiblingQuarantineRow(row())).toBe(true)
  })

  it('returns false when quarantined is false', () => {
    expect(isSiblingQuarantineRow(row({ quarantined: false }))).toBe(false)
  })

  it('returns false for a stale-reason row (PASS 2, not PASS 3)', () => {
    expect(isSiblingQuarantineRow(row({ quarantine_reason: 'stale' }))).toBe(false)
  })

  it('returns false for a null-reason row (PASS 2)', () => {
    expect(isSiblingQuarantineRow(row({ quarantine_reason: null }))).toBe(false)
  })

  it('returns false when a security row has NO filePath finding (the divergence guard)', () => {
    // A security-reason row whose findings carry no filePath (e.g. SKILL.md-only or
    // hand-reviewed) must NOT count as a sibling-quarantine — this is exactly the row
    // shape the old pass3_sibling_recovered predicate over-counted before reconciliation.
    expect(
      isSiblingQuarantineRow(row({ security_findings: [{ type: 'jailbreak', filePath: null }] }))
    ).toBe(false)
  })

  it('returns false when security_findings is not an array', () => {
    expect(isSiblingQuarantineRow(row({ security_findings: undefined }))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// getRecheckMaxSiblingClears (C2)
// ---------------------------------------------------------------------------

describe('getRecheckMaxSiblingClears — C2 cap constant', () => {
  const prev = process.env.RECHECK_MAX_SIBLING_CLEARS

  afterEach(() => {
    if (prev === undefined) delete process.env.RECHECK_MAX_SIBLING_CLEARS
    else process.env.RECHECK_MAX_SIBLING_CLEARS = prev
  })

  it('returns 25 when env is not set', () => {
    delete process.env.RECHECK_MAX_SIBLING_CLEARS
    expect(getRecheckMaxSiblingClears()).toBe(25)
  })

  it('returns the parsed integer when env is a valid positive number', () => {
    process.env.RECHECK_MAX_SIBLING_CLEARS = '10'
    expect(getRecheckMaxSiblingClears()).toBe(10)
  })

  it('clamps to 1 when env is 0', () => {
    process.env.RECHECK_MAX_SIBLING_CLEARS = '0'
    expect(getRecheckMaxSiblingClears()).toBe(1)
  })

  it('clamps to 1 when env is negative', () => {
    process.env.RECHECK_MAX_SIBLING_CLEARS = '-5'
    expect(getRecheckMaxSiblingClears()).toBe(1)
  })

  it('clamps to 500 when env exceeds 500', () => {
    process.env.RECHECK_MAX_SIBLING_CLEARS = '9999'
    expect(getRecheckMaxSiblingClears()).toBe(500)
  })

  it('returns 1 when env is a non-numeric string', () => {
    process.env.RECHECK_MAX_SIBLING_CLEARS = 'banana'
    expect(getRecheckMaxSiblingClears()).toBe(1)
  })

  it('truncates floats', () => {
    process.env.RECHECK_MAX_SIBLING_CLEARS = '7.9'
    expect(getRecheckMaxSiblingClears()).toBe(7)
  })
})

// ---------------------------------------------------------------------------
// loadPass3Candidates (H1)
// ---------------------------------------------------------------------------

describe('loadPass3Candidates — H1 DB-predicate RPC', () => {
  const cutoff = '2026-01-01T00:00:00.000Z'
  const sibling1 = {
    id: 'sib-uuid-1',
    author: 'acme',
    name: 'sib-skill',
    repo_url: 'https://github.com/acme/sib-skill',
    skill_path: null,
    quarantine_reason: 'security: code_execution in .mcp.json',
    security_findings: [{ type: 'code_execution', filePath: '.mcp.json' }],
    quarantined: true,
    last_seen_at: '2025-12-01T00:00:00.000Z',
  }

  function makeRpcDb(rows: unknown[], error: { message: string } | null = null) {
    const rpcMock = vi.fn().mockResolvedValue({ data: error ? null : rows, error })
    const db = { rpc: rpcMock } as unknown as SupabaseClient
    return { db, rpcMock }
  }

  it('calls supabase.rpc with correct function name and params', async () => {
    const { db, rpcMock } = makeRpcDb([sibling1])
    await loadPass3Candidates(db, cutoff, 10)
    expect(rpcMock).toHaveBeenCalledWith('get_recheck_sibling_candidates', {
      cutoff,
      lim: 10,
    })
  })

  it('returns mapped StaleQuarantinedRow array from RPC data', async () => {
    const { db } = makeRpcDb([sibling1])
    const result = await loadPass3Candidates(db, cutoff, 10)
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe('sib-uuid-1')
    expect(result[0].quarantined).toBe(true)
    expect(result[0].quarantine_reason).toBe('security: code_execution in .mcp.json')
  })

  it('returns empty array when RPC returns no rows', async () => {
    const { db } = makeRpcDb([])
    const result = await loadPass3Candidates(db, cutoff, 10)
    expect(result).toHaveLength(0)
  })

  it('returns empty array immediately when limit <= 0', async () => {
    const { db, rpcMock } = makeRpcDb([sibling1])
    const result = await loadPass3Candidates(db, cutoff, 0)
    expect(result).toHaveLength(0)
    // RPC should NOT be called at all (short-circuit)
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it('throws when the RPC returns an error', async () => {
    const { db } = makeRpcDb([], { message: 'function does not exist' })
    await expect(loadPass3Candidates(db, cutoff, 10)).rejects.toThrow(
      'Failed to load PASS 3 sibling candidates (RPC): function does not exist'
    )
  })

  it('returns null-data as empty array (defensive)', async () => {
    const rpcMock = vi.fn().mockResolvedValue({ data: null, error: null })
    const db = { rpc: rpcMock } as unknown as SupabaseClient
    const result = await loadPass3Candidates(db, cutoff, 10)
    expect(result).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// SMI-7325 T9: loadPass1Keyset pages by (last_seen_at, id), not by OFFSET
// ---------------------------------------------------------------------------

/**
 * A `recheck_pass1_page` double with the SQL's keyset semantics:
 * `(s.last_seen_at, s.id) > (p_after_seen, p_after_id)`, ordered by the same key, page size
 * `least(p_limit, 1000)`. A NULL id with an equal timestamp compares as unknown (excluded), exactly
 * like the row-wise comparison in SQL. `onPage` runs after each served page so a test can move rows
 * between pages the way a concurrent run does.
 */
function makeKeysetDb(
  live: Map<string, string>,
  onPage: (pageIndex: number) => void
): { db: SupabaseClient; pages: number } {
  const handle = { db: null as unknown as SupabaseClient, pages: 0 }
  handle.db = {
    rpc: vi.fn(async (name: string, p: Record<string, unknown>) => {
      expect(name).toBe('recheck_pass1_page')
      const seen = p.p_after_seen as string | null
      const afterId = p.p_after_id as string | null
      const rows = [...live.entries()]
        .map(([id, ts]) => ({ id, last_seen_at: ts, quarantined: false }))
        .filter((r) => {
          if (seen === null) return true
          if (r.last_seen_at !== seen) return r.last_seen_at > seen
          return r.id > (afterId ?? '') // COALESCE(p_after_id, '') in the SQL
        })
        .sort((a, b) => {
          if (a.last_seen_at !== b.last_seen_at) return a.last_seen_at < b.last_seen_at ? -1 : 1
          return a.id < b.id ? -1 : 1
        })
        .slice(0, Math.min(Number(p.p_limit), 1000))
      const idx = handle.pages++
      onPage(idx)
      return { data: rows, error: null }
    }),
  } as unknown as SupabaseClient
  return handle
}

describe('loadPass1Keyset (T9)', () => {
  const TS = '2026-01-01T00:00:00.123456+00:00'
  const ids = Array.from({ length: 2500 }, (_, i) => `row${String(i).padStart(4, '0')}`)

  it('2,500 rows on ONE timestamp, pages of 1,000, a row touched and a row removed between pages: no duplicate, nothing missed', async () => {
    const live = new Map(ids.map((id) => [id, TS]))
    const h = makeKeysetDb(live, (pageIndex) => {
      if (pageIndex === 0) {
        live.delete('row1500') // touched by a concurrent run: no longer older than the cutoff
        live.delete('row2000') // removed
      }
    })
    const { rows, dupRows } = await loadPass1Keyset(h.db, '2026-02-01T00:00:00Z', 5000)

    const got = rows.map((r) => r.id)
    expect(h.pages).toBe(3) // presence: it really paged (1000 + 1000 + 498)
    expect(new Set(got).size).toBe(got.length) // no duplicate
    expect(dupRows).toBe(0)
    // nothing missed: every row served before the change, or still live after it, is returned
    const expected = ids.filter((id) => id !== 'row1500' && id !== 'row2000')
    expect(got).toEqual(expected)
  })

  it('stops at the cap without a further call', async () => {
    const live = new Map(ids.map((id) => [id, TS]))
    const h = makeKeysetDb(live, () => undefined)
    const { rows } = await loadPass1Keyset(h.db, '2026-02-01T00:00:00Z', 1000)
    expect(rows).toHaveLength(1000)
    expect(h.pages).toBe(1)
  })

  it('passes the cursor back with the timestamp exactly as the RPC returned it', async () => {
    const live = new Map(ids.slice(0, 1500).map((id) => [id, TS]))
    const h = makeKeysetDb(live, () => undefined)
    await loadPass1Keyset(h.db, '2026-02-01T00:00:00Z', 5000)
    const second = vi.mocked(h.db.rpc).mock.calls[1][1] as Record<string, unknown>
    expect(second.p_after_seen).toBe(TS) // microseconds intact: a Date round trip would truncate
    expect(second.p_after_id).toBe('row0999')
  })

  it('throws on an RPC error, naming the page', async () => {
    const db = {
      rpc: vi.fn().mockResolvedValue({ data: null, error: { message: 'canceling statement' } }),
    } as unknown as SupabaseClient
    await expect(loadPass1Keyset(db, '2026-02-01T00:00:00Z', 10)).rejects.toThrow(
      'pass1-keyset, page 0): canceling statement'
    )
  })
})

describe('countDeferredExcludedSafe', () => {
  it('returns the count, and reports a failure instead of throwing', async () => {
    const ok = {
      rpc: vi.fn().mockResolvedValue({ data: 7, error: null }),
    } as unknown as SupabaseClient
    expect(await countDeferredExcludedSafe(ok, 5)).toEqual({ count: 7, failed: false })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const bad = {
      rpc: vi.fn().mockResolvedValue({ data: null, error: { message: 'nope' } }),
    } as unknown as SupabaseClient
    expect(await countDeferredExcludedSafe(bad, 5)).toEqual({ count: 0, failed: true })
  })
})
