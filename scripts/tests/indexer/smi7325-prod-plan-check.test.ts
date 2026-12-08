/**
 * SMI-7325: pins for scripts/staging/smi-7325-prod-plan-check.{sql,sh}, the READ-ONLY plan gate that runs
 * against PROD data before RECHECK_STUCK_ROW_MODE leaves `off`. No database here: these are text pins that
 * keep the script read-only, keep its planned bodies equal to the migration's function bodies, and keep each
 * property check and the prod-only refusal from being edited away. The script itself is executed by a human.
 */

import { describe, it, expect } from 'vitest'
import { describeDecrypted, readDecrypted } from '../lib/git-crypt-lock.ts'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Whole-file text through the git-crypt guard (never a raw read of a possibly-encrypted path). */
const readText = (path: string): string => readDecrypted(path) as string

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const read = (rel: string) => readText(resolve(REPO_ROOT, rel))
const norm = (t: string) => t.replace(/\s+/g, ' ').trim()

const MIGRATION = resolve(
  REPO_ROOT,
  'supabase/migrations/20261204000000_smi7325_recheck_deferrals.sql'
)

// The script and its wrapper are plaintext (scripts/staging), so these suites run on a locked lane too.
// Only the suite that compares against the encrypted migration is guarded.
const sqlRaw = read('scripts/staging/smi-7325-prod-plan-check.sql')
/** The script with `--` line comments removed (comments may say "update" or "write"). */
const sqlCode = sqlRaw
  .split('\n')
  .map((l) => l.replace(/--.*$/, ''))
  .join('\n')
const sql = norm(sqlCode)
const wrapper = read('scripts/staging/smi-7325-prod-plan-check.sh')

describe('prod plan check: read-only', () => {
  it('starts its transaction with BEGIN READ ONLY and ends DEALLOCATE ...; ROLLBACK;', () => {
    expect(sql).toContain('BEGIN READ ONLY;')
    expect(sql).not.toMatch(/\bBEGIN;/) // no plain BEGIN anywhere
    expect(sql.endsWith('DEALLOCATE ph_page; DEALLOCATE ph_count; ROLLBACK;')).toBe(true)
    expect(sql).not.toMatch(/\bCOMMIT\b/)
  })

  it('refuses to run unless the transaction really is read-only', () => {
    expect(sql).toContain("current_setting('transaction_read_only') <> 'on'")
    expect(sql).toContain('P0 FAIL: this check must run in BEGIN READ ONLY')
  })

  it('the read-only guard runs BEFORE the first PREPARE', () => {
    const guard = sql.indexOf('P0 FAIL: this check must run in BEGIN READ ONLY')
    const prepare = sql.indexOf('PREPARE ph_page')
    expect(guard).toBeGreaterThan(0)
    expect(prepare).toBeGreaterThan(guard)
  })

  it('has no `--` inside a string literal, so comment stripping cannot hide code', () => {
    expect(sqlRaw).not.toMatch(/'[^'\n]*--/)
  })

  it('contains no write or DDL statement outside comments', () => {
    // Presence control: the scanner sees the statements it is meant to allow, so the absence is real.
    expect(sql).toContain('PREPARE ph_page')
    expect(sql).toContain('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE ph_page(')
    expect(sql).not.toMatch(
      /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP|GRANT|REVOKE|VACUUM|REINDEX|LOCK|COPY|CALL|FOR UPDATE|FOR SHARE|pg_advisory\w*|nextval|setval|SET ROLE|SET SESSION)\b/i
    )
    // The only function calls are the two STABLE readers.
    expect(sql).toContain('recheck_pass1_page(v_cutts, NULL, NULL, 1000)')
    expect(sql).toContain('recheck_excluded_count(v_cutts)')
    expect(sql).not.toMatch(/recheck_(record|clear)_deferrals|quarantine_skills_returning/)
  })

  it('has the block timeout and the per-call 8 s checks', () => {
    expect(sql).toContain("SET LOCAL statement_timeout = '60s'")
    expect(sql).toContain('SET LOCAL plan_cache_mode = force_generic_plan')
    expect(sql).toContain(
      "IF t1 - t0 > interval '8 seconds' THEN RAISE EXCEPTION 'P1 FAIL: recheck_pass1_page took %'"
    )
    expect(sql).toContain(
      "IF t1 - t0 > interval '8 seconds' THEN RAISE EXCEPTION 'P1 FAIL: recheck_excluded_count took %'"
    )
  })
})

describeDecrypted(
  MIGRATION,
  'prod plan check: planned bodies equal the migration function bodies',
  () => {
    const migration = norm(readText(MIGRATION))
    it('ph_page is the recheck_pass1_page body', () => {
      const fn =
        /recheck_pass1_page\([^)]*\)\s*RETURNS TABLE \([^)]*\) LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS \$\$ (SELECT s\.id.*?) \$\$;/.exec(
          migration
        )
      expect(fn).not.toBeNull()
      const asPrepared = (fn?.[1] ?? '')
        .replace(/p_cutoff/g, '$1')
        .replace(/p_after_seen/g, '$2')
        .replace(/p_after_id/g, '$3')
        .replace(/p_limit/g, '$4')
      const prepared = /PREPARE ph_page \([^)]*\) AS (SELECT s\.id.*?);/.exec(sql)
      expect(prepared?.[1]).toBe(asPrepared)
    })

    it('ph_count is the recheck_excluded_count body', () => {
      const fn =
        /recheck_excluded_count\(p_cutoff timestamptz\) RETURNS integer LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS \$\$ (SELECT count\(\*\)::integer.*?) \$\$;/.exec(
          migration
        )
      expect(fn).not.toBeNull()
      const asPrepared = (fn?.[1] ?? '').replace(/p_cutoff/g, '$1')
      const prepared = /PREPARE ph_count \([^)]*\) AS (SELECT count\(\*\)::integer.*?);/.exec(sql)
      expect(prepared?.[1]).toBe(asPrepared)
    })
  }
)

describe('prod plan check: the property assertions are present', () => {
  it('bounded reads (rows read from skills, including rows removed by a Filter), for both pages', () => {
    expect(sql).toContain(
      `jsonb_path_query(v_plan, 'strict $.** ? (exists(@."Node Type") && @."Relation Name" == "skills")')`
    )
    expect(sql).toContain(`(n->>'Rows Removed by Filter')::numeric`)
    expect(sql).toContain('IF v_reads = 0 THEN') // a probe that read nothing proves nothing
    expect(sql).toContain("('first-page',")
    expect(sql).toContain("('deep-page',")
  })

  it('the first page gets every allowance; the deep page only what lies past its cursor', () => {
    // Both numbers are printed: the count of all active deferrals and the exact hidden rows.
    expect(sql).toContain(
      'SELECT count(*) INTO v_defer FROM public.recheck_deferrals d WHERE d.deferred_until > now();'
    )
    expect(sql).toContain('v_excl := public.recheck_excluded_count(v_cutts);')
    // the allowance call is timed on its own against 8 s, and the cutoff is ONE value
    expect(sql).toContain(
      "RAISE EXCEPTION 'P1 FAIL: recheck_excluded_count (the first-page allowance) took %'"
    )
    expect(sql).toContain('v_cut text := quote_literal(v_cutts::text)')
    expect(sql).not.toContain("quote_literal((now() - interval '5 days')::text)")
    expect(sql).toContain('v_first := v_limit + v_excl + v_nonurl + v_slack;')
    // The deep page starts at the cursor: only the hidden and non-github rows PAST it count.
    expect(sql).toContain('v_deep := v_limit + v_dhid + v_dnon + v_slack;')
    expect(sql).not.toContain('v_deep := v_limit + v_excl')
    expect(sql).not.toContain('v_limit + v_defer + v_slack')
    expect(sql).not.toContain('v_first := v_limit + v_excl + v_slack;')
    // The non-github count is carried from its own DO block into the gate block, transaction-locally.
    expect(sql).toContain("PERFORM set_config('smi7325.nonurl', v_nonurl::text, true);")
    expect(sql).toContain("PERFORM set_config('smi7325.nonurl', '5001', true);")
    // A carry that did not happen is an error, never a default that silently widens the bounds.
    expect(sql).toContain(
      "IF nullif(current_setting('smi7325.nonurl', true), '') IS NULL THEN RAISE EXCEPTION 'P1 FAIL: the non-github count was not carried from $pn$'"
    )
    expect(sql).not.toContain(
      "v_nonurl bigint := coalesce(nullif(current_setting('smi7325.nonurl', true), '')::bigint, 5001);"
    )
    expect(sql).toContain("v_nonurl := current_setting('smi7325.nonurl')::bigint;")
    expect(sql).toContain('rows the anti-join hides (recheck_excluded_count): %')
    expect(sql).toContain('first-page bound: %')
    expect(sql).toContain("v_first), ('deep-page'")
    expect(sql).toContain('v_deep) ) AS probes(label, sql, bound)')
    expect(sql).toContain('old non-github rows (capped): %')
    expect(sql).toContain('IF v_reads > v_bound THEN')
    expect(sql).not.toContain('v_reads > v_limit + v_slack')
  })

  it('the deep-page allowances: one non-github scan reused as an upper bound ($pn$), hidden rows past the cursor ($ph$); a bound too wide to discriminate FAILS', () => {
    // Hidden rows: past the cursor, under the page's cutoff and predicate, in their own top-level block.
    expect(sql).toContain('AND d.deferred_until > now() AND (s.last_seen_at, s.id) > (v_cs, v_ci);')
    expect(sql).toContain("PERFORM set_config('smi7325.deep_hidden', v_dhid::text, true);")
    const pn = sql.slice(sql.indexOf('DO $pn$'), sql.indexOf('END $pn$'))
    const ph = sql.slice(sql.indexOf('DO $ph$'), sql.indexOf('END $ph$'))
    expect(ph).toContain('FROM public.recheck_deferrals d')
    expect(ph).toContain("PERFORM set_config('smi7325.deep_hidden', '5001', true);")
    // Non-github rows past the cursor are a subset of the old non-github rows: the SAME count is carried as the
    // deep allowance, and there is exactly ONE skills scan in $pn$ (a second one overran 10 s on prod, run 1).
    expect(pn).toContain("PERFORM set_config('smi7325.deep_nonurl', v_nonurl::text, true);")
    // Any spelling of a skills scan (schema-qualified or not, any alias), in FROM or JOIN.
    expect(pn.match(/\b(?:FROM|JOIN)\s+(?:public\.)?skills\b/gi) ?? []).toHaveLength(1)
    expect(sql).not.toContain('v_dnon::text')
    expect(sql).not.toMatch(/NOT ILIKE 'https:\/\/github\.com\/%' AND \(s\.last_seen_at, s\.id\) >/)
    expect(sql.slice(sql.indexOf('DO $p1$'))).not.toContain(
      'FROM public.skills s WHERE NOT s.quarantined AND s.last_seen_at < v_cutts AND s.repo_url NOT ILIKE'
    )
    // The discrimination check: a bound that reaches limit + 4999 admits a cursor applied as a Filter.
    expect(sql).toContain(
      "IF v_deep >= v_limit + 4999 THEN RAISE EXCEPTION 'P1 FAIL: deep-page bound % cannot distinguish a cursor applied as a Filter', v_deep;"
    )
    // The timeout fallback assumes the cap, which makes that check fail closed.
    expect(sql).toContain("PERFORM set_config('smi7325.deep_nonurl', '5001', true);")
    expect(sql).toContain("PERFORM set_config('smi7325.deep_hidden', '5001', true);")
    // The cursor is computed once, carried, and checked before use.
    expect(sql).toContain("PERFORM set_config('smi7325.cur_seen', v_seen::text, true);")
    expect(sql).toContain('P1 FAIL: the deep-page cursor was not carried from $pc$')
    expect(sql).toContain('P1 FAIL: the deep-page allowances were not carried from $pn$ and $ph$')
  })

  it('counts the old live non-github rows, capped and time-boxed (an allowance in both bounds, so it can fail the run)', () => {
    expect(sql).toContain("s.repo_url NOT ILIKE 'https://github.com/%' LIMIT 5001) capped;")
    expect(sql).toContain("RAISE NOTICE 'P1 old live non-github rows (capped at 5001): %'")
    expect(sql).toContain('EXCEPTION WHEN query_canceled THEN')
    // The 10 s cap must be a TOP-LEVEL statement right before the diagnostic's own DO block, and 60 s must be
    // restored before the gate block: Postgres arms statement_timeout once per top-level statement, so a
    // SET LOCAL inside a DO body does not re-arm it (measured on staging 2026-12-04).
    expect(sql).toContain("SET LOCAL statement_timeout = '10s'; DO $pn$")
    // Each count has its OWN top-level 10 s statement, so one cannot spend the other's budget.
    expect(sql).toContain("END $pn$; SET LOCAL statement_timeout = '10s'; DO $ph$")
    expect(sql).toContain("END $ph$; SET LOCAL statement_timeout = '30s'; DO $pt$")
    expect(sql).toContain("END $pt$; SET LOCAL statement_timeout = '60s'; DO $p1$")
    // No DO body may set statement_timeout (it would be inert and suggest a bound that isn't there).
    // Any DO form (empty $$ tag, DO LANGUAGE plpgsql $x$), any letter case.
    const bodies = [...sql.matchAll(/\bDO\b[^$;]*\$(\w*)\$(.*?)\$\1\$/gi)]
    // Exactly the six blocks: proves the scan saw every one, so none can hide a statement_timeout.
    expect(bodies.map((b) => b[1])).toEqual(['p0', 'pc', 'pn', 'ph', 'pt', 'p1'])
    for (const b of bodies) expect(b[2]).not.toMatch(/statement_timeout/i)
  })

  it('only bounded sorts, tie groups under the slack, no Seq Scan of skills in the count, and NO Anti-join requirement', () => {
    expect(sql).toContain(`'strict $.** ? (@."Node Type" like_regex "Sort$")'`)
    // Allowed: an Incremental Sort presorted on last_seen_at, or a Sort with no skills scan beneath it.
    // Anything else fails (owner decision 2026-12-07). The jsonpath logic itself was run in Postgres
    // against the real prod plan and three mutated plans; see the commit message.
    expect(sql).toContain(
      "IF v_sort->>'Node Type' = 'Incremental Sort' AND v_sort->'Presorted Key'->>0 IN ('s.last_seen_at', 'last_seen_at') THEN CONTINUE;"
    )
    expect(sql).toContain(
      `IF v_sort->>'Node Type' = 'Sort' AND NOT jsonb_path_exists(v_sort, 'strict $.** ? (@."Relation Name" == "skills")') THEN CONTINUE;`
    )
    expect(sql).toContain(
      "RAISE EXCEPTION 'P1 FAIL: the % plan contains a % that is not allowed (presorted key %)"
    )
    // The tie-group bound: measured in its own top-level block, carried, checked against the slack.
    expect(sql).toContain("PERFORM set_config('smi7325.max_tie', v_tie::text, true);")
    expect(sql).toContain("RAISE EXCEPTION 'P1 FAIL: the tie-group size was not carried from $pt$'")
    expect(sql).toContain(
      "IF v_tie >= v_slack THEN RAISE EXCEPTION 'P1 FAIL: a last_seen_at tie group of % rows reaches the slack %"
    )
    const pt = sql.slice(sql.indexOf('DO $pt$'), sql.indexOf('END $pt$'))
    expect(pt).toContain('GROUP BY s.last_seen_at')
    expect(pt).not.toMatch(/\bEXCEPTION\b/i) // a timeout here must fail the run, not be swallowed (any case)
    // The quantity and its population: the LARGEST group among ALL old live rows (a superset of the page's).
    expect(pt).toContain(
      "SELECT coalesce(max(n), 0) INTO v_tie FROM ( SELECT count(*) AS n FROM public.skills s WHERE NOT s.quarantined AND s.last_seen_at < now() - interval '5 days' GROUP BY s.last_seen_at) g;"
    )
    // The slack is the tie threshold and part of both bounds: its value is pinned.
    expect(sql).toContain('v_slack integer := 1000;')
    expect(sql).not.toContain('"Anti"')
    expect(sql).not.toContain('has no Anti join')
    expect(sql).toContain(
      `IF jsonb_path_exists(v_plan, 'strict $.** ? (@."Node Type" == "Seq Scan" && @."Relation Name" == "skills")') THEN RAISE EXCEPTION 'P1 FAIL: the excluded-count plan sequentially scans skills`
    )
    expect(sql).toContain(
      `IF NOT jsonb_path_exists(v_plan, 'strict $.** ? (exists(@."Node Type") && @."Relation Name" == "skills")') THEN RAISE EXCEPTION 'P1 FAIL: the count plan never touches skills`
    )
  })

  it("the deep-page cursor is the 5,000th pass-1 candidate in the loader order, on recheck's own cutoff", () => {
    expect(sql).toContain('ORDER BY s.last_seen_at, s.id OFFSET 4999 LIMIT 1')
    expect(sql).toContain("v_cutts timestamptz := now() - interval '5 days'")
    expect(sql).toContain('P1 FAIL: fewer than 5,000 pass-1 candidates')
  })
})

describe('prod plan check wrapper', () => {
  const w = norm(wrapper)
  it('refuses any project ref but prod', () => {
    expect(w).toContain('if [ "${SUPABASE_PROJECT_REF:-}" != "vrcnzpmndtroqxxoqkzy" ]; then')
    expect(w).toContain('REFUSING: SUPABASE_PROJECT_REF is not the prod ref.')
  })

  it('runs through the session pooler, with the SQL on stdin and no secret on the command line', () => {
    expect(w).toContain('/scripts/pooler-psql-session.sh -v ON_ERROR_STOP=1 < "$1"')
    expect(w).not.toContain('/scripts/pooler-psql.sh')
    expect(w).not.toMatch(/PASSWORD=|--password|-W\b/)
  })
})
