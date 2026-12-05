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
-- writes nothing (the transaction is read-only, so any write would raise). statement_timeout 60 s for the block,
-- and each real function call is held to PostgREST's 8 s.
--
-- WHAT IT ASSERTS (properties, not index names; the reasons are in the rehearsal's S5 header):
--   * bounded reads from skills on the first page and on a page ~5,000 rows deep (cursor applied as an index
--     condition, not a Filter that reads everything before the cursor);
--   * no Sort or Incremental Sort node (ORDER BY last_seen_at, id served by index order);
--   * the excluded count does not sequentially scan skills;
--   * each function call finishes inside 8 s.
-- There is deliberately NO requirement for an Anti join node: how the planner executes the deferral exclusion
-- (Anti join of any algorithm, hashed subplan, ...) is not the property that protects the 8 s limit; how much of
-- skills is read is. The plans are printed as NOTICEs for a human to read. Before the first `apply` run prod has
-- no deferral rows, so the bounded-read and no-Sort checks are what the run can prove. The first-page bound is
-- limit + the rows the anti-join hides under the page predicate (public.recheck_excluded_count: each is read
-- once and skipped) + slack; the deep-page bound stays limit + slack because its cursor skips every earlier row,
-- deferred or not.
-- It also prints (NOTICE only, never a failure) how many old live rows are NOT github.com rows: recheck never
-- refreshes them, so they sit at the oldest end of the order and inflate first-page reads.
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
-- cutoff, computed ONCE here because the deep-page allowances below are counted PAST it. Index-ordered OFFSET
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

-- Diagnostic only (never a failure): old live rows that are NOT github.com rows. Recheck never refreshes them,
-- so they pile up at the oldest end of the (last_seen_at, id) order and inflate first-page reads.
-- Its own TOP-LEVEL statement with its own timeout: Postgres arms statement_timeout once per top-level
-- statement, so a SET LOCAL inside a DO block does not re-arm it (measured on staging, 2026-12-04: an in-block
-- 1 s timeout did not cancel pg_sleep(3); a top-level one did). Capped at 5,001 rows.
SET LOCAL statement_timeout = '10s';
DO $pn$
DECLARE
  v_nonurl bigint;
  v_cutts  timestamptz := now() - interval '5 days';
  v_cs     timestamptz := current_setting('smi7325.cur_seen')::timestamptz;
  v_ci     text := current_setting('smi7325.cur_id');
  v_dnon   bigint;
  v_dhid   bigint;
BEGIN
  SELECT count(*) INTO v_nonurl FROM (
    SELECT 1 FROM public.skills s
     WHERE NOT s.quarantined AND s.last_seen_at < now() - interval '5 days'
       AND s.repo_url NOT ILIKE 'https://github.com/%'
     LIMIT 5001) capped;
  RAISE NOTICE 'P1 old live non-github rows (capped at 5001): %', v_nonurl;
  -- Carried into the next DO block (a separate block cannot see this one's variables) through a
  -- transaction-local setting; set_config is not a write, so it is allowed in READ ONLY.
  PERFORM set_config('smi7325.nonurl', v_nonurl::text, true);

  -- The deep-page allowances, counted PAST the cursor only, under the page's cutoff and predicate: a page that
  -- starts at the cursor can only read rows after it, so allowing for rows before it would make the deep bound
  -- so wide that a cursor applied as a Filter (which reads everything before the cursor) would pass.
  -- Bounded in time here, at the top-level 10 s: the non-github count is LIMIT-capped (and a range scan of the
  -- live partial index past the cursor); the hidden-row count drives from the small deferrals table.
  SELECT count(*) INTO v_dnon FROM (
    SELECT 1 FROM public.skills s
     WHERE NOT s.quarantined AND s.last_seen_at < v_cutts AND s.repo_url NOT ILIKE 'https://github.com/%'
       AND (s.last_seen_at, s.id) > (v_cs, v_ci)
     LIMIT 5001) capped;
  SELECT count(*) INTO v_dhid
    FROM public.recheck_deferrals d
    JOIN public.skills s ON s.id = d.skill_id
   WHERE NOT s.quarantined AND s.last_seen_at < v_cutts AND s.repo_url ILIKE 'https://github.com/%'
     AND d.seen_at = s.last_seen_at AND d.deferred_until > now()
     AND (s.last_seen_at, s.id) > (v_cs, v_ci);
  RAISE NOTICE 'P1 past the deep-page cursor: non-github rows (capped at 5001): %; rows hidden by active deferrals: %', v_dnon, v_dhid;
  PERFORM set_config('smi7325.deep_nonurl', v_dnon::text, true);
  PERFORM set_config('smi7325.deep_hidden', v_dhid::text, true);
EXCEPTION WHEN query_canceled THEN
  -- Unknown: assume the cap. The first page stays generous; the deep-page discrimination check below then
  -- FAILS CLOSED (a bound this wide cannot tell a Filter cursor from an index condition), loudly.
  PERFORM set_config('smi7325.nonurl', '5001', true);
  PERFORM set_config('smi7325.deep_nonurl', '5001', true);
  PERFORM set_config('smi7325.deep_hidden', '5001', true);
  RAISE NOTICE 'P1 old live non-github / deferral allowance counts skipped: they exceeded 10 s (assuming the 5001 cap)';
END
$pn$;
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
  v_reads  numeric;
  v_label  text;
  v_sql    text;
  t0       timestamptz;
  t1       timestamptz;
BEGIN
  -- Everything carried from the earlier blocks must be there. Both $pn$ paths always set the values, so a
  -- missing one means the carry broke; assuming a default would silently widen the bounds, so fail instead.
  IF nullif(current_setting('smi7325.nonurl', true), '') IS NULL THEN
    RAISE EXCEPTION 'P1 FAIL: the non-github count was not carried from $pn$';
  END IF;
  IF nullif(current_setting('smi7325.deep_nonurl', true), '') IS NULL
     OR nullif(current_setting('smi7325.deep_hidden', true), '') IS NULL THEN
    RAISE EXCEPTION 'P1 FAIL: the deep-page allowances were not carried from $pn$';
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
  -- gets only what lies PAST the cursor (counted above): that is what keeps its bound narrow enough to catch a
  -- cursor applied as a Filter, which reads everything BEFORE the cursor.
  v_first := v_limit + v_excl + v_nonurl + v_slack;
  v_deep := v_limit + v_dhid + v_dnon + v_slack;
  RAISE NOTICE 'P1 active deferrals: %; rows the anti-join hides (recheck_excluded_count): %; old non-github rows (capped): %; first-page bound: %',
    v_defer, v_excl, v_nonurl, v_first;
  RAISE NOTICE 'P1 past the cursor: hidden rows: %; non-github rows (capped): %; deep-page bound: % (limit % + hidden + non-github + slack %)',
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
    IF jsonb_path_exists(v_plan, 'strict $.** ? (@."Node Type" like_regex "Sort$")') THEN
      RAISE EXCEPTION 'P1 FAIL: the % plan contains a Sort: ORDER BY is not served by index order', v_label;
    END IF;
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
  RAISE NOTICE 'P1 PASS: bounded reads, no Sort, no Seq Scan in the count; count in %', t1 - t0;
END
$p1$;

DEALLOCATE ph_page;
DEALLOCATE ph_count;
ROLLBACK;
