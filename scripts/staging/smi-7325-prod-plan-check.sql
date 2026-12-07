-- ============================================================================
-- TARGETS PROD (vrcnzpmndtroqxxoqkzy), READ-ONLY. It lives in scripts/staging/ only because that directory holds
-- the SMI-7325 rehearsal it complements; there is no repo directory for read-only prod DB checks
-- (scripts/diagnostics/ holds a Node env-snapshot tool). The wrapper refuses any other project ref.
-- ============================================================================
-- SMI-7325: READ-ONLY plan gate for recheck_pass1_page / recheck_excluded_count on PROD data.
-- Invocation: scripts/staging/smi-7325-prod-plan-check.sh (from any cwd). It runs through the SESSION pooler,
-- because PREPARE and SET LOCAL plan_cache_mode need one session.
--
-- WHY THIS EXISTS: the staging rehearsal (smi-7325-recheck-deferrals-rehearsal.sql) proved the functions on real
-- Postgres, but staging had 194 skills rows, so its plan gate (S5) said nothing about the plan prod's ~467k rows
-- get: on staging the planner picked SMI-7308's single-column index plus an Incremental Sort (owner decision
-- 2026-12-04: gate the stuck-row mode on this prod check instead). Run it after the migration and the out-of-band
-- index are on prod, BEFORE RECHECK_STUCK_ROW_MODE leaves `off`, and run it AGAIN after the first `apply` run
-- (about 900 deferrals by then): the first-page bound adds the rows the deferrals actually hide
-- (recheck_excluded_count), so the same script measures the anti-join cost with deferrals present without
-- false-failing. On a FAIL, the response is
-- RECHECK_STUCK_ROW_MODE=off (gh variable set RECHECK_STUCK_ROW_MODE --body off --repo smith-horn/skillsmith).
--
-- SAFETY: one transaction, BEGIN READ ONLY ... ROLLBACK. EXPLAIN ANALYZE executes only the two SELECT bodies; it
-- writes nothing (the transaction is read-only, so any write would raise). Each block has its own top-level
-- statement_timeout (10 s for each count, 30 s for the tie-group size, 60 s otherwise), and each real function
-- call is held to PostgREST's 8 s.
--
-- WHAT IT ASSERTS (properties, not index names; the reasons are in the rehearsal's S5 header):
--   * bounded reads from skills on the first page and on a page ~5,000 rows deep (cursor applied as an index
--     condition, not a Filter that reads everything before the cursor);
--   * no Sort over skills: only an Incremental Sort presorted on last_seen_at (it re-sorts one tie group by id)
--     or a Sort with no skills scan beneath it (the deferrals side of a merge join), with the largest
--     last_seen_at tie group under the slack (owner decision 2026-12-07);
--   * the excluded count does not sequentially scan skills;
--   * each function call finishes inside 8 s.
-- There is deliberately NO requirement for an Anti join node: how the planner executes the deferral exclusion
-- (Anti join of any algorithm, hashed subplan, ...) is not the property that protects the 8 s limit; how much of
-- skills is read is. The plans are printed as NOTICEs for a human to read. Before the first `apply` run prod has
-- no deferral rows, so the bounded-read, allowed-sort and tie-group checks are what the run can prove. The first-page bound is
-- limit + the rows the anti-join hides under the page predicate (public.recheck_excluded_count: each is read
-- once and skipped) + old live non-github rows + slack. The deep-page bound is limit + the rows deferrals hide
-- PAST its cursor + the old non-github count as an upper bound (rows past the cursor are a subset) + slack: its
-- cursor skips every earlier row. A deep bound too wide to tell a Filter cursor from an index condition FAILS.
-- Old live rows that are NOT github.com rows are counted and printed: recheck never refreshes them, so they sit
-- at the oldest end of the order and inflate first-page reads.
-- ============================================================================

\set ON_ERROR_STOP on

BEGIN READ ONLY;
SET LOCAL statement_timeout = '60s';
SET LOCAL plan_cache_mode = force_generic_plan;

DO $p0$
DECLARE
  v_ok boolean;
BEGIN
  -- Belt and braces: refuse to run at all unless the transaction really is read-only.
  IF current_setting('transaction_read_only') <> 'on' THEN
    RAISE EXCEPTION 'P0 FAIL: this check must run in BEGIN READ ONLY, and the transaction is not read-only';
  END IF;
  SELECT (i.indisvalid AND i.indisready) INTO v_ok
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
   WHERE c.relname = 'idx_skills_live_last_seen_id';
  IF v_ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'P0 FAIL: idx_skills_live_last_seen_id is missing or not valid and ready';
  END IF;
  IF to_regprocedure('public.recheck_pass1_page(timestamptz, timestamptz, text, integer)') IS NULL
     OR to_regprocedure('public.recheck_excluded_count(timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'P0 FAIL: the SMI-7325 functions are missing (apply the migration first)';
  END IF;
  RAISE NOTICE 'P0 PASS: index valid and ready, functions present';
END
$p0$;

-- These two bodies must equal the migration's function bodies (pinned by a test, as in the rehearsal).
PREPARE ph_page (timestamptz, timestamptz, text, integer) AS
  SELECT s.id, s.author, s.name, s.repo_url, s.skill_path, s.quarantine_reason, s.security_findings,
         s.quarantined, s.last_seen_at
  FROM public.skills s
  WHERE NOT s.quarantined
    AND s.last_seen_at < $1
    AND s.repo_url ILIKE 'https://github.com/%'
    AND (s.last_seen_at, s.id) > (COALESCE($2, '-infinity'::timestamptz), COALESCE($3, ''))
    AND NOT EXISTS (
      SELECT 1 FROM public.recheck_deferrals d
      WHERE d.skill_id = s.id AND d.seen_at = s.last_seen_at AND d.deferred_until > now()
    )
  ORDER BY s.last_seen_at, s.id
  LIMIT least($4, 1000);

PREPARE ph_count (timestamptz) AS
  SELECT count(*)::integer
  FROM public.recheck_deferrals d
  JOIN public.skills s ON s.id = d.skill_id
  WHERE NOT s.quarantined
    AND s.last_seen_at < $1
    AND s.repo_url ILIKE 'https://github.com/%'
    AND d.seen_at = s.last_seen_at
    AND d.deferred_until > now();

-- The deep-page cursor: the 5,000th pass-1 candidate (5 pages in, the current per-run cap) on recheck's own
-- cutoff, computed ONCE here because the deferral-hidden allowance below ($ph$) is counted PAST it. Index-ordered OFFSET
-- (SMI-7308 measured OFFSET 4000 fast); a slow or missing cursor is itself a FAIL, so it is not swallowed.
-- It runs under the file-wide 60 s timeout and is carried to later blocks through transaction-local settings.
DO $pc$
DECLARE
  v_seen timestamptz;
  v_id   text;
BEGIN
  SELECT s.last_seen_at, s.id INTO v_seen, v_id
    FROM public.skills s
   WHERE NOT s.quarantined AND s.last_seen_at < now() - interval '5 days' AND s.repo_url ILIKE 'https://github.com/%'
   ORDER BY s.last_seen_at, s.id
  OFFSET 4999 LIMIT 1;
  IF v_seen IS NULL THEN
    RAISE EXCEPTION 'P1 FAIL: fewer than 5,000 pass-1 candidates, so the deep-page probe cannot run';
  END IF;
  PERFORM set_config('smi7325.cur_seen', v_seen::text, true);
  PERFORM set_config('smi7325.cur_id', v_id, true);
END
$pc$;

-- Old live rows that are NOT github.com rows. Recheck never refreshes them, so they pile up at the oldest end
-- of the (last_seen_at, id) order and inflate first-page reads. This count is an ALLOWANCE in both bounds, so it
-- can fail the run: a large count widens the deep-page bound until the discrimination check below FAILS.
-- Its own TOP-LEVEL statement with its own timeout: Postgres arms statement_timeout once per top-level
-- statement, so a SET LOCAL inside a DO block does not re-arm it (measured on staging, 2026-12-04: an in-block
-- 1 s timeout did not cancel pg_sleep(3); a top-level one did). Capped at 5,001 rows.
-- ONE scan: LIMIT 5001 bounds the work only when matches are common, so with few or no non-github rows this
-- count reads every old live row (measured on prod 2026-12-07: 430,171 old live rows, 0 non-github, 4.5 s).
-- The deep page's non-github allowance reuses this count as an UPPER BOUND instead of scanning again: rows
-- past the cursor are a subset of these (same cutoff, same predicate, plus the cursor condition). A second
-- past-cursor scan took another 4.8 s and, with this one, overran the 10 s cap (plan check run 1, 2026-12-07).
SET LOCAL statement_timeout = '10s';
DO $pn$
DECLARE
  v_nonurl bigint;
BEGIN
  SELECT count(*) INTO v_nonurl FROM (
    SELECT 1 FROM public.skills s
     WHERE NOT s.quarantined AND s.last_seen_at < now() - interval '5 days'
       AND s.repo_url NOT ILIKE 'https://github.com/%'
     LIMIT 5001) capped;
  RAISE NOTICE 'P1 old live non-github rows (capped at 5001): %', v_nonurl;
  -- Carried into later DO blocks (a separate block cannot see this one's variables) through
  -- transaction-local settings; set_config is not a write, so it is allowed in READ ONLY.
  PERFORM set_config('smi7325.nonurl', v_nonurl::text, true);
  PERFORM set_config('smi7325.deep_nonurl', v_nonurl::text, true);
EXCEPTION WHEN query_canceled THEN
  -- Unknown: assume the cap. The first page stays generous; the deep-page discrimination check below then
  -- FAILS CLOSED (a bound this wide cannot tell a Filter cursor from an index condition), loudly.
  PERFORM set_config('smi7325.nonurl', '5001', true);
  PERFORM set_config('smi7325.deep_nonurl', '5001', true);
  RAISE NOTICE 'P1 old live non-github row count skipped: it exceeded 10 s (assuming the 5001 cap)';
END
$pn$;

-- The deep page's other allowance: rows hidden by active deferrals PAST the cursor, under the page's cutoff and
-- predicate (a page that starts at the cursor reads only rows after it). It drives from the small deferrals
-- table. Its own top-level statement and 10 s cap, so it cannot share a budget with the scan above.
SET LOCAL statement_timeout = '10s';
DO $ph$
DECLARE
  v_cutts timestamptz := now() - interval '5 days';
  v_cs    timestamptz := current_setting('smi7325.cur_seen')::timestamptz;
  v_ci    text := current_setting('smi7325.cur_id');
  v_dhid  bigint;
BEGIN
  SELECT count(*) INTO v_dhid
    FROM public.recheck_deferrals d
    JOIN public.skills s ON s.id = d.skill_id
   WHERE NOT s.quarantined AND s.last_seen_at < v_cutts AND s.repo_url ILIKE 'https://github.com/%'
     AND d.seen_at = s.last_seen_at AND d.deferred_until > now()
     AND (s.last_seen_at, s.id) > (v_cs, v_ci);
  RAISE NOTICE 'P1 past the deep-page cursor: rows hidden by active deferrals: %', v_dhid;
  PERFORM set_config('smi7325.deep_hidden', v_dhid::text, true);
EXCEPTION WHEN query_canceled THEN
  PERFORM set_config('smi7325.deep_hidden', '5001', true);
  RAISE NOTICE 'P1 deferral-hidden row count skipped: it exceeded 10 s (assuming the 5001 cap)';
END
$ph$;

-- The largest last_seen_at tie group among old live rows. An allowed Incremental Sort (below) re-sorts ties by
-- id, and a keyset cursor can read the rest of its own tie group, so a page's extra reads are at most two tie
-- groups. The largest group must stay under the slack; the bounded-reads check is the backstop, so a page whose
-- two groups together exceed the slack FAILS there (a false FAIL, never a false PASS). Measured on prod 2026-12-07: largest group 100 (rows touched in 100-row
-- batches), 8.1 s. Its own top-level statement with a 30 s cap; NOT caught, so a timeout fails the check.
SET LOCAL statement_timeout = '30s';
DO $pt$
DECLARE
  v_tie bigint;
BEGIN
  SELECT coalesce(max(n), 0) INTO v_tie FROM (
    SELECT count(*) AS n FROM public.skills s
     WHERE NOT s.quarantined AND s.last_seen_at < now() - interval '5 days'
     GROUP BY s.last_seen_at) g;
  RAISE NOTICE 'P1 largest last_seen_at tie group among old live rows: %', v_tie;
  PERFORM set_config('smi7325.max_tie', v_tie::text, true);
END
$pt$;
SET LOCAL statement_timeout = '60s';

DO $p1$
DECLARE
  v_limit  integer := 1000;
  v_slack  integer := 1000;
  v_defer  bigint;
  v_excl   integer;
  v_nonurl bigint;
  v_dnon   bigint;
  v_dhid   bigint;
  v_first  numeric;
  v_deep   numeric;
  v_bound  numeric;
  -- recheck's own cutoff: rows not seen for 5 days (RECHECK_THRESHOLD_DAYS default)
  v_cutts  timestamptz := now() - interval '5 days';
  -- the same cutoff value, quoted for the dynamic EXPLAIN statements
  v_cut    text := quote_literal(v_cutts::text) || '::timestamptz';
  v_seen   timestamptz;
  v_id     text;
  v_plan   jsonb;
  v_sort   jsonb;
  v_tie    bigint;
  v_reads  numeric;
  v_label  text;
  v_sql    text;
  t0       timestamptz;
  t1       timestamptz;
BEGIN
  -- Everything carried from the earlier blocks must be there. Every path of $pn$ and $ph$ sets its values, so a
  -- missing one means the carry broke; assuming a default would silently widen the bounds, so fail instead.
  IF nullif(current_setting('smi7325.nonurl', true), '') IS NULL THEN
    RAISE EXCEPTION 'P1 FAIL: the non-github count was not carried from $pn$';
  END IF;
  IF nullif(current_setting('smi7325.deep_nonurl', true), '') IS NULL
     OR nullif(current_setting('smi7325.deep_hidden', true), '') IS NULL THEN
    RAISE EXCEPTION 'P1 FAIL: the deep-page allowances were not carried from $pn$ and $ph$';
  END IF;
  IF nullif(current_setting('smi7325.max_tie', true), '') IS NULL THEN
    RAISE EXCEPTION 'P1 FAIL: the tie-group size was not carried from $pt$';
  END IF;
  IF nullif(current_setting('smi7325.cur_seen', true), '') IS NULL
     OR nullif(current_setting('smi7325.cur_id', true), '') IS NULL THEN
    RAISE EXCEPTION 'P1 FAIL: the deep-page cursor was not carried from $pc$';
  END IF;
  v_nonurl := current_setting('smi7325.nonurl')::bigint;
  v_dnon := current_setting('smi7325.deep_nonurl')::bigint;
  v_dhid := current_setting('smi7325.deep_hidden')::bigint;
  v_seen := current_setting('smi7325.cur_seen')::timestamptz;
  v_id := current_setting('smi7325.cur_id');
  v_tie := current_setting('smi7325.max_tie')::bigint;
  IF v_tie >= v_slack THEN
    RAISE EXCEPTION 'P1 FAIL: a last_seen_at tie group of % rows reaches the slack %, so an Incremental Sort or a cursor tie could exceed the bound', v_tie, v_slack;
  END IF;

  -- First-page bound: the page, plus the EXACT rows the anti-join hides under the page predicate (each is read
  -- once and skipped: that is what public.recheck_excluded_count counts), plus slack. A deferral whose row has
  -- been re-sighted, quarantined or is not a github.com row hides nothing, so the count of all active deferrals
  -- would overstate the allowance. Computed once, before the loop; both numbers are printed.
  SELECT count(*) INTO v_defer FROM public.recheck_deferrals d WHERE d.deferred_until > now();
  t0 := clock_timestamp();
  v_excl := public.recheck_excluded_count(v_cutts);
  t1 := clock_timestamp();
  IF t1 - t0 > interval '8 seconds' THEN
    RAISE EXCEPTION 'P1 FAIL: recheck_excluded_count (the first-page allowance) took %', t1 - t0;
  END IF;
  -- Old live NON-github rows are never refreshed by recheck, sit at the oldest end of the order, and are
  -- read once and filtered out by repo_url on every page that starts before them: they are allowance too.
  -- The FIRST page starts at the beginning and gets every allowance. The DEEP page starts at the cursor, so it
  -- gets only what lies PAST the cursor: the hidden rows counted past it in $ph$, and for non-github rows the
  -- whole old non-github count as an upper bound (rows past the cursor are a subset). That keeps its bound narrow
  -- enough to catch a cursor applied as a Filter, which reads everything BEFORE the cursor, while the non-github
  -- count is small; when it is not, the check below fails closed.
  v_first := v_limit + v_excl + v_nonurl + v_slack;
  v_deep := v_limit + v_dhid + v_dnon + v_slack;
  RAISE NOTICE 'P1 active deferrals: %; rows the anti-join hides (recheck_excluded_count): %; old non-github rows (capped): %; first-page bound: %',
    v_defer, v_excl, v_nonurl, v_first;
  RAISE NOTICE 'P1 past the cursor: hidden rows: %; non-github rows (upper bound: all old non-github, capped): %; deep-page bound: % (limit % + hidden + non-github + slack %)',
    v_dhid, v_dnon, v_deep, v_limit, v_slack;
  -- The cursor sits 4,999 rows in. A deep bound that reaches limit + 4,999 would admit a cursor applied as a
  -- Filter (it reads those 4,999 earlier rows plus the page), so the page proves nothing: fail instead of passing.
  IF v_deep >= v_limit + 4999 THEN
    RAISE EXCEPTION 'P1 FAIL: deep-page bound % cannot distinguish a cursor applied as a Filter', v_deep;
  END IF;

  FOR v_label, v_sql, v_bound IN
    SELECT * FROM (VALUES
      ('first-page',
       'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE ph_page(' || v_cut || ', NULL, NULL, ' || v_limit || ')',
       v_first),
      ('deep-page',
       format('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE ph_page(%s, %L::timestamptz, %L, %s)', v_cut, v_seen, v_id, v_limit),
       v_deep)
    ) AS probes(label, sql, bound)
  LOOP
    EXECUTE v_sql INTO v_plan;
    RAISE NOTICE 'P1 % plan: %', v_label, v_plan;

    SELECT coalesce(sum(
             ((n->>'Actual Rows')::numeric
              + coalesce((n->>'Rows Removed by Filter')::numeric, 0)
              + coalesce((n->>'Rows Removed by Index Recheck')::numeric, 0))
             * (n->>'Actual Loops')::numeric), 0)
      INTO v_reads
    FROM jsonb_path_query(v_plan, 'strict $.** ? (exists(@."Node Type") && @."Relation Name" == "skills")') AS n;

    IF v_reads = 0 THEN
      RAISE EXCEPTION 'P1 FAIL: the % probe read 0 rows from skills, so the gate proved nothing', v_label;
    END IF;
    IF v_reads > v_bound THEN
      RAISE EXCEPTION 'P1 FAIL: the % plan read % rows from skills (bound %)', v_label, v_reads, v_bound;
    END IF;
    -- Sorts (owner decision 2026-12-07, after run 2 on prod): bounded reads are the property, so two sorts are
    -- allowed and every other one FAILS.
    --   * An Incremental Sort whose presorted key is last_seen_at: the rows arrive in index order and only ties
    --     are re-sorted by id, so its extra reads are bounded by tie-group size (checked in $pt$; the bounded-reads
--     check above is the backstop).
    --   * A plain Sort with no skills scan beneath it: the deferrals side of a merge join (a small table).
    -- A plain Sort over skills reads the whole candidate range before returning a row.
    FOR v_sort IN
      SELECT n FROM jsonb_path_query(v_plan, 'strict $.** ? (@."Node Type" like_regex "Sort$")') AS n
    LOOP
      IF v_sort->>'Node Type' = 'Incremental Sort'
         AND v_sort->'Presorted Key'->>0 IN ('s.last_seen_at', 'last_seen_at') THEN
        CONTINUE;
      END IF;
      IF v_sort->>'Node Type' = 'Sort'
         AND NOT jsonb_path_exists(v_sort, 'strict $.** ? (@."Relation Name" == "skills")') THEN
        CONTINUE;
      END IF;
      RAISE EXCEPTION 'P1 FAIL: the % plan contains a % that is not allowed (presorted key %): ORDER BY is not served by index order',
        v_label, v_sort->>'Node Type', coalesce(v_sort->>'Presorted Key', 'none');
    END LOOP;
    RAISE NOTICE 'P1 % PASS: % rows read from skills', v_label, v_reads;
  END LOOP;

  EXECUTE 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE ph_count(' || v_cut || ')' INTO v_plan;
  RAISE NOTICE 'P1 count plan: %', v_plan;
  IF NOT jsonb_path_exists(v_plan, 'strict $.** ? (exists(@."Node Type") && @."Relation Name" == "skills")') THEN
    RAISE EXCEPTION 'P1 FAIL: the count plan never touches skills, so the gate proved nothing';
  END IF;
  IF jsonb_path_exists(v_plan, 'strict $.** ? (@."Node Type" == "Seq Scan" && @."Relation Name" == "skills")') THEN
    RAISE EXCEPTION 'P1 FAIL: the excluded-count plan sequentially scans skills';
  END IF;

  t0 := clock_timestamp();
  PERFORM count(*) FROM public.recheck_pass1_page(v_cutts, NULL, NULL, 1000);
  t1 := clock_timestamp();
  IF t1 - t0 > interval '8 seconds' THEN RAISE EXCEPTION 'P1 FAIL: recheck_pass1_page took %', t1 - t0; END IF;
  RAISE NOTICE 'P1 recheck_pass1_page in %', t1 - t0;
  t0 := clock_timestamp();
  PERFORM public.recheck_excluded_count(v_cutts);
  t1 := clock_timestamp();
  IF t1 - t0 > interval '8 seconds' THEN RAISE EXCEPTION 'P1 FAIL: recheck_excluded_count took %', t1 - t0; END IF;
  RAISE NOTICE 'P1 PASS: bounded reads, only allowed sorts, tie groups under the slack, no Seq Scan in the count; count in %', t1 - t0;
END
$p1$;

DEALLOCATE ph_page;
DEALLOCATE ph_count;
ROLLBACK;
