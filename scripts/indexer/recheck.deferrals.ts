/**
 * SMI-7325: deferral state for live rows recheck could not refresh.
 *
 * A live row whose SKILL.md is a symlink, a 451, a 404, ... stays at the head of
 * the oldest-first queue forever, because only a fetched-and-clean row moves
 * `last_seen_at`. This buffers such rows during the run and writes them once, in
 * chunks, from the run's `finally` block so every exit path (normal end, a throw,
 * and Wave 2's budget stop and deadline) still records what it learned.
 *
 * The deferral table (`public.recheck_deferrals`) is written ONLY through the two RPCs
 * below, only in `apply` mode, and never touches `public.skills`.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

export type DeferralOutcome =
  | 'transient'
  | 'unreadable'
  | 'unavailable'
  | 'not-found'
  | 'unparseable'

/** One row to defer. `seen_at` is the row's `last_seen_at` exactly as loaded (never re-serialised). */
export interface DeferralInput {
  skill_id: string
  seen_at: string
  outcome: DeferralOutcome
  reason: string | null
  last_status: number | null
  detail: Record<string, unknown> | null
}

/** Rows per RPC call. */
export const DEFERRAL_FLUSH_CHUNK = 500

/** A row whose strike count reached the 30-day backoff cap (2^5 = 32 > 30 at strike 6). */
export const PERSISTENT_STRIKES = 6

export interface FlushStats {
  /** Rows `recheck_record_deferrals` reported written. */
  written: number
  /** Written rows whose strikes reached PERSISTENT_STRIKES (each also logged as a warning). */
  persistent: number
  /** Transient deferrals dropped because the run was throttled (a rate-limit blip is not a property of the row). */
  skippedThrottled: number
  /** Ids `recheck_clear_deferrals` reported cleared. */
  cleared: number
  /** RPC calls that failed; each is logged. */
  errors: number
}

export class DeferralBuffer {
  private readonly deferrals = new Map<string, DeferralInput>()
  private readonly touched = new Set<string>()

  /** Buffer a deferral. One per skill id: the RPC rejects duplicate ids, so the last one wins. */
  add(input: DeferralInput): void {
    this.deferrals.set(input.skill_id, input)
  }

  /** Remember a row that was refreshed this run, so any deferral it had is cleared. */
  touch(skillId: string): void {
    this.touched.add(skillId)
  }

  get pendingDeferrals(): number {
    return this.deferrals.size
  }

  get pendingClears(): number {
    return this.touched.size
  }

  /**
   * Write everything buffered. Never throws (it runs in a `finally`, where a throw would
   * mask the run's own error): failures are counted in `errors` and logged.
   * `throttled` drops the transient deferrals; deterministic ones are still recorded.
   */
  async flush(db: SupabaseClient, opts: { throttled: boolean }): Promise<FlushStats> {
    const stats: FlushStats = {
      written: 0,
      persistent: 0,
      skippedThrottled: 0,
      cleared: 0,
      errors: 0,
    }
    const toWrite: DeferralInput[] = []
    for (const d of this.deferrals.values()) {
      if (opts.throttled && d.outcome === 'transient') stats.skippedThrottled++
      else toWrite.push(d)
    }

    for (let i = 0; i < toWrite.length; i += DEFERRAL_FLUSH_CHUNK) {
      const chunk = toWrite.slice(i, i + DEFERRAL_FLUSH_CHUNK)
      const out = await callRecord(db, chunk, stats)
      stats.written += out.length
      for (const o of out) {
        if (o.strikes < PERSISTENT_STRIKES) continue
        stats.persistent++
        const d = this.deferrals.get(o.skill_id)
        console.warn(
          JSON.stringify({
            event: 'recheck_persistent_transient',
            id: o.skill_id,
            outcome: d?.outcome ?? null,
            reason: d?.reason ?? null,
            strikes: o.strikes,
          })
        )
      }
    }

    const ids = [...this.touched]
    for (let i = 0; i < ids.length; i += DEFERRAL_FLUSH_CHUNK) {
      const chunk = ids.slice(i, i + DEFERRAL_FLUSH_CHUNK)
      const n = await callCounting(db, 'recheck_clear_deferrals', { p_ids: chunk }, stats)
      stats.cleared += n
    }
    return stats
  }
}

/** Call `recheck_record_deferrals`; returns the (skill_id, strikes) rows it wrote. Failure is counted, never thrown. */
async function callRecord(
  db: SupabaseClient,
  chunk: DeferralInput[],
  stats: FlushStats
): Promise<Array<{ skill_id: string; strikes: number }>> {
  try {
    const { data, error } = await db.rpc('recheck_record_deferrals', { p_rows: chunk })
    if (error) {
      stats.errors++
      console.error(`[recheck] recheck_record_deferrals failed: ${error.message}`)
      return []
    }
    if (!Array.isArray(data)) {
      stats.errors++
      console.error('[recheck] recheck_record_deferrals returned a non-array result')
      return []
    }
    return (data as Array<{ skill_id?: unknown; strikes?: unknown }>)
      .filter((r) => typeof r.skill_id === 'string' && typeof r.strikes === 'number')
      .map((r) => ({ skill_id: r.skill_id as string, strikes: r.strikes as number }))
  } catch (err) {
    stats.errors++
    console.error(
      `[recheck] recheck_record_deferrals threw: ${err instanceof Error ? err.message : String(err)}`
    )
    return []
  }
}

/** Call `recheck_clear_deferrals`; returns the number of rows it deleted. Failure is counted, never thrown. */
async function callCounting(
  db: SupabaseClient,
  fn: 'recheck_clear_deferrals',
  params: Record<string, unknown>,
  stats: FlushStats
): Promise<number> {
  try {
    const { data, error } = await db.rpc(fn, params)
    if (error) {
      stats.errors++
      console.error(`[recheck] ${fn} failed: ${error.message}`)
      return 0
    }
    return typeof data === 'number' ? data : 0
  } catch (err) {
    stats.errors++
    console.error(`[recheck] ${fn} threw: ${err instanceof Error ? err.message : String(err)}`)
    return 0
  }
}
