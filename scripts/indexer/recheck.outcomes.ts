/**
 * SMI-7325: per-row outcome tally, deferral classification and `recheck_row` log
 * lines for the recheck run. Extracted from recheck.ts (500-line gate) and from
 * its inline switch so a test can walk every `StaleOutcome` and prove none reaches
 * the "unhandled outcome" arm (T8).
 *
 * Pure: no I/O except `console.warn` on the unhandled arm.
 */

import type { RowResult } from './revalidate-stale-quarantines.cli.ts'
import { parseSkillMdUrl } from './_shared/skill-md-fetch.ts'
import { isSiblingQuarantineRow } from './recheck.helpers.ts'
import type { DeferralInput } from './recheck.deferrals.ts'

/** Mutable per-run counters, one per processRow outcome (plus the additive sub-counters). */
export interface RecheckTally {
  cleared: number
  liveTouched: number
  keptSecurity: number
  requarantined: number
  repoGone: number
  parseFailed: number
  fetchErrors: number
  casSkipped: number
  errors: number
  siblingRequarantined: number
  siblingRecovered: number
  deferredCap: number
  pass3SiblingRecovered: number
  /** SMI-6020: never folded into fetchErrors (throttle guard). */
  scanIncomplete: number
  /** SMI-7325: symlink / submodule / dir / too-large — deterministic, never counted as fetch error. */
  unreadable: number
  /** SMI-7325: HTTP 451. */
  unavailable: number
  /** SMI-7325: a LIVE row (pass 1) whose SKILL.md returned 404 — deferred, never quarantined. */
  notFoundLive: number
  /** SMI-7325: a LIVE row whose repo_url could not be parsed — deferred, never quarantined. */
  unparseableLive: number
}

export function newTally(): RecheckTally {
  return {
    cleared: 0,
    liveTouched: 0,
    keptSecurity: 0,
    requarantined: 0,
    repoGone: 0,
    parseFailed: 0,
    fetchErrors: 0,
    casSkipped: 0,
    errors: 0,
    siblingRequarantined: 0,
    siblingRecovered: 0,
    deferredCap: 0,
    pass3SiblingRecovered: 0,
    scanIncomplete: 0,
    unreadable: 0,
    unavailable: 0,
    notFoundLive: 0,
    unparseableLive: 0,
  }
}

const isLive = (r: RowResult): boolean => r.row.quarantined === false

/**
 * Fold one processRow result into the tally. Returns false (after a warn) when the
 * outcome has no case: a future outcome added without a case here would otherwise be
 * silently dropped from the run counters (the invisible-success class SMI-5377 fixed).
 */
export function tallyRecheckOutcome(t: RecheckTally, r: RowResult): boolean {
  switch (r.outcome) {
    case 'cleared':
      t.cleared++
      return true
    // SMI-5437 Wave 2: additive — increments both cleared AND sibling_recovered. SMI-5445 M3: a
    // PASS-3 row is keyed on the SAME canonical predicate as pass3_count (C2-low reconciliation).
    case 'sibling-recovered':
      t.cleared++
      t.siblingRecovered++
      if (isSiblingQuarantineRow(r.row)) t.pass3SiblingRecovered++
      return true
    case 'live-touched':
      t.liveTouched++
      return true
    case 'kept-security':
      t.keptSecurity++
      return true
    case 'requarantined':
      t.requarantined++
      return true
    // SMI-5437 Wave 2: additive — increments both requarantined AND sibling_requarantined.
    case 'sibling-requarantined':
      t.requarantined++
      t.siblingRequarantined++
      return true
    case 'repo-gone':
      t.repoGone++
      if (isLive(r)) t.notFoundLive++
      return true
    case 'parse-failed':
      t.parseFailed++
      if (isLive(r)) t.unparseableLive++
      return true
    case 'fetch-error':
      t.fetchErrors++
      return true
    case 'unreadable':
      t.unreadable++
      return true
    case 'unavailable':
      t.unavailable++
      return true
    case 'cas-skipped':
      t.casSkipped++
      return true
    // SMI-6020: a scan hit the multiline iteration ceiling — an integrity gap, not a fetch failure.
    case 'scan-incomplete':
      t.scanIncomplete++
      return true
    case 'error':
      t.errors++
      return true
    // SMI-5445 C2: emitted by processRow when the clearBudget is exhausted before the DB write.
    case 'deferred-cap':
      t.deferredCap++
      return true
    default:
      console.warn(`recheck: unhandled processRow outcome ${r.outcome} — not counted`)
      return false
  }
}

/** Where a row's stored location came from: a `tree/<ref>/` URL, a bare URL, or `skill_path`. */
export type RefSource = 'tree-url' | 'bare' | 'skill_path'

export interface StoredLocation {
  stored_path: string
  ref: string | null
  ref_source: RefSource
}

/** The ref and path recheck actually fetched for a row, and which stored field supplied them. */
export function storedLocation(row: RowResult['row']): StoredLocation {
  const parsed = parseSkillMdUrl(row.repo_url, row.skill_path)
  const repoUrl = row.repo_url ?? ''
  const hasTree = /\/tree\/[^/]+/.test(repoUrl)
  const refSource: RefSource = hasTree
    ? 'tree-url'
    : parsed && parsed.dir !== '' && row.skill_path
      ? 'skill_path'
      : 'bare'
  const dir = parsed?.dir ?? ''
  return {
    stored_path: dir ? `${dir}/SKILL.md` : 'SKILL.md',
    ref: parsed?.ref ?? null,
    ref_source: refSource,
  }
}

/** The structured form of what GitHub reported for an unreadable path (symlink target, submodule url). */
function unreadableDetail(r: RowResult): Record<string, unknown> | null {
  if (!r.detail) return null
  if (r.reason === 'symlink') return { target: r.detail }
  if (r.reason === 'submodule') return { submodule_git_url: r.detail }
  return { detail: r.detail }
}

/**
 * What to remember about a LIVE row that could not be refreshed this run, or null when the
 * row is not a deferral candidate. Only pass-1 (live) rows ever defer: pass 2/3 have no
 * anti-join, so a deferral there would be recorded and never read (SMI-7325 section 2).
 */
export function deferralFor(r: RowResult): DeferralInput | null {
  if (!isLive(r) || !r.row.last_seen_at) return null
  const base = { skill_id: r.row.id, seen_at: r.row.last_seen_at }
  switch (r.outcome) {
    case 'fetch-error':
      return {
        ...base,
        outcome: 'transient',
        reason: null,
        last_status: r.httpStatus ?? null,
        detail: { status: r.httpStatus ?? null },
      }
    case 'unreadable':
      return {
        ...base,
        outcome: 'unreadable',
        reason: r.reason ?? null,
        last_status: r.httpStatus ?? null,
        detail: { status: r.httpStatus ?? null, ...unreadableDetail(r) },
      }
    case 'unavailable':
      return {
        ...base,
        outcome: 'unavailable',
        reason: null,
        last_status: r.httpStatus ?? null,
        detail: { status: r.httpStatus ?? null },
      }
    case 'repo-gone':
      return {
        ...base,
        outcome: 'not-found',
        reason: null,
        last_status: r.httpStatus ?? 404,
        detail: { status: r.httpStatus ?? 404, ...storedLocation(r.row) },
      }
    case 'parse-failed':
      return {
        ...base,
        outcome: 'unparseable',
        reason: null,
        last_status: null,
        detail: { repo_url: r.row.repo_url, skill_path: r.row.skill_path },
      }
    default:
      return null
  }
}

/** Outcomes that touched or cleared a row: the plan logs every OTHER row. */
const SILENT_OUTCOMES: ReadonlySet<string> = new Set([
  'live-touched',
  'cleared',
  'sibling-recovered',
])

/**
 * The `recheck_row` log object for a row that was neither touched nor cleared, or null.
 * No `strikes` field: it is computed inside `recheck_record_deferrals`, after this line is logged. The
 * strike count surfaces afterwards, in the `recheck_persistent_transient` warning (strikes >= 6).
 */
export function recheckRowLog(
  r: RowResult,
  mode: 'shadow' | 'apply'
): Record<string, unknown> | null {
  if (SILENT_OUTCOMES.has(r.outcome)) return null
  const deferral = deferralFor(r)
  const pass = isLive(r) ? 1 : isSiblingQuarantineRow(r.row) ? 3 : 2
  return {
    event: 'recheck_row',
    id: r.row.id,
    outcome: r.outcome,
    reason: r.reason ?? null,
    http_status: r.httpStatus ?? null,
    pass,
    last_seen_at: r.row.last_seen_at ?? null,
    action: deferral ? (mode === 'apply' ? 'defer' : 'would-defer') : 'none',
    ...(r.outcome === 'repo-gone' || r.outcome === 'parse-failed' ? storedLocation(r.row) : {}),
    detail: r.outcome === 'unreadable' ? unreadableDetail(r) : null,
  }
}
