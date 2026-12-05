-- ============================================================================
-- Invocation: run via scripts/staging/smi-7325-recheck-deferrals-rehearsal.sh (from any cwd). Never
-- pipe this file straight into ./scripts/pooler-psql.sh: the :confirm_ref gate below refuses.
-- ============================================================================

-- SMI-7325 staging rehearsal (plan test T16 and the R3 plan gate) for
-- supabase/migrations/20261204000000_smi7325_recheck_deferrals.sql.
--
-- WHY A STAGING SCRIPT: the vitest tests (scripts/tests/indexer/quarantine.returning.test.ts and
-- recheck.deferrals.test.ts) check the SQL TEXT and the TypeScript callers against a double. Only a real
-- Postgres evaluates the plpgsql, the row locks, the READ COMMITTED re-check and the plans. This is weaker
-- than CI coverage and runs when a human runs it.
--
-- STAGING ONLY (ovhcifugwqnzoebwfuku). Everything is inside one transaction that is ROLLED BACK. It updates
-- up to 100 real staging skills rows and inserts 5,000 deferral rows, then rolls them back; the row locks it
-- takes on skills are released at ROLLBACK.
--
-- PRECONDITIONS: the migration is applied AND idx_skills_live_last_seen_id was built out of band and is valid.
-- Section 0 checks both and raises if not.
--
-- READING THE OUTPUT: each check emits `NOTICE: ... PASS ...` or raises. A clean run exits 0. Section 5 asserts
-- plan properties itself (bounded reads from skills, no Sort, no Seq Scan of skills in the count)
-- and prints each plan as a NOTICE for a human to read as well. Run it through the SESSION pooler (the wrapper
-- does): section 5 uses PREPARE and SET LOCAL plan_cache_mode.
\set ON_ERROR_STOP on

\if :{?confirm_ref}
\else
  DO $guard0$ BEGIN
    RAISE EXCEPTION 'REFUSING: :confirm_ref is not set -- run via scripts/staging/smi-7325-recheck-deferrals-rehearsal.sh, never piped directly.';
  END $guard0$;
\endif

SELECT :'confirm_ref' = 'ovhcifugwqnzoebwfuku' AS is_staging \gset
\if :is_staging
\else
  DO $guard$ BEGIN
    RAISE EXCEPTION 'REFUSING: this script updates skills rows (rolled back) and may only run against staging (ovhcifugwqnzoebwfuku).';
  END $guard$;
\endif

BEGIN;
SET LOCAL statement_timeout = '8s';

-- ---------------------------------------------------------------------------
-- 0. Preconditions
-- ---------------------------------------------------------------------------
DO $s0$
DECLARE v_ok boolean;
BEGIN
  SELECT (i.indisvalid AND i.indisready) INTO v_ok
  FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'idx_skills_live_last_seen_id';
  IF v_ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'S0 FAIL: idx_skills_live_last_seen_id is missing or not valid and ready (build it out of band first)';
  END IF;
  IF to_regclass('public.recheck_deferrals') IS NULL THEN
    RAISE EXCEPTION 'S0 FAIL: public.recheck_deferrals does not exist (apply the migration first)';
  END IF;
  RAISE NOTICE 'S0 PASS: index valid and ready, table present';
END
$s0$;

-- ---------------------------------------------------------------------------
-- 1. recheck_record_deferrals: strikes, reset, backoff, purge, validation
-- ---------------------------------------------------------------------------
DO $s1$
DECLARE
  v_days   integer[] := ARRAY[1, 2, 4, 8, 16, 30, 30];
  v_got    integer;
  v_strike integer;
  v_ret    integer;
  i        integer;
  t0       timestamptz := '2026-01-01T00:00:00Z';
  t1       timestamptz := '2026-02-01T00:00:00Z';
  v_msg    text;
BEGIN
  -- Same seen_at and outcome: strikes 1..7 and backoff 1, 2, 4, 8, 16, 30, 30 days.
  FOR i IN 1..7 LOOP
    SELECT w.strikes INTO v_ret FROM public.recheck_record_deferrals(jsonb_build_array(jsonb_build_object(
      'skill_id', 'smi7325-rh-1', 'seen_at', t0, 'outcome', 'unreadable', 'reason', 'symlink', 'last_status', 200))) w;
    IF v_ret IS DISTINCT FROM i THEN
      RAISE EXCEPTION 'S1 FAIL: call % returned strikes % (the function must return the strikes it wrote)', i, v_ret;
    END IF;
    SELECT d.strikes, round(extract(epoch FROM (d.deferred_until - d.updated_at)) / 86400)::integer
      INTO v_strike, v_got FROM public.recheck_deferrals d WHERE d.skill_id = 'smi7325-rh-1';
    IF v_strike <> i OR v_got <> v_days[i] THEN
      RAISE EXCEPTION 'S1 FAIL: call % gave strikes=% backoff=%d (expected % and %d)', i, v_strike, v_got, i, v_days[i];
    END IF;
  END LOOP;
  RAISE NOTICE 'S1a PASS: strikes 1..7 and backoff 1,2,4,8,16,30,30';

  -- A changed seen_at (re-sighted) restarts at 1 day, even at a high strike count.
  PERFORM public.recheck_record_deferrals(jsonb_build_array(jsonb_build_object(
    'skill_id', 'smi7325-rh-1', 'seen_at', t1, 'outcome', 'unreadable')));
  SELECT d.strikes, round(extract(epoch FROM (d.deferred_until - d.updated_at)) / 86400)::integer
    INTO v_strike, v_got FROM public.recheck_deferrals d WHERE d.skill_id = 'smi7325-rh-1';
  IF v_strike <> 1 OR v_got <> 1 THEN
    RAISE EXCEPTION 'S1 FAIL: re-sighted row did not restart (strikes=%, days=%)', v_strike, v_got;
  END IF;

  -- A changed outcome also restarts at 1.
  PERFORM public.recheck_record_deferrals(jsonb_build_array(jsonb_build_object(
    'skill_id', 'smi7325-rh-1', 'seen_at', t1, 'outcome', 'unreadable')));
  PERFORM public.recheck_record_deferrals(jsonb_build_array(jsonb_build_object(
    'skill_id', 'smi7325-rh-1', 'seen_at', t1, 'outcome', 'unavailable')));
  SELECT d.strikes INTO v_strike FROM public.recheck_deferrals d WHERE d.skill_id = 'smi7325-rh-1';
  IF v_strike <> 1 THEN RAISE EXCEPTION 'S1 FAIL: changed outcome did not restart (strikes=%)', v_strike; END IF;
  RAISE NOTICE 'S1b PASS: re-sighting and an outcome change both restart at strike 1';

  -- Rows not updated in 90 days are purged by the next record call.
  INSERT INTO public.recheck_deferrals (skill_id, seen_at, outcome, strikes, deferred_until, updated_at)
    VALUES ('smi7325-rh-old', t0, 'transient', 3, now(), now() - interval '91 days');
  PERFORM public.recheck_record_deferrals('[]'::jsonb);
  IF EXISTS (SELECT 1 FROM public.recheck_deferrals d WHERE d.skill_id = 'smi7325-rh-old') THEN
    RAISE EXCEPTION 'S1 FAIL: a 91-day-old deferral survived the purge';
  END IF;
  RAISE NOTICE 'S1c PASS: 90-day purge';

  -- Validation: each raises 22023.
  FOR v_msg IN SELECT unnest(ARRAY[
    '"not-an-array"', '{"skill_id":"x"}', '[1]',
    '[{"seen_at":"2026-01-01T00:00:00Z","outcome":"transient"}]',
    '[{"skill_id":"x","outcome":"transient"}]',
    '[{"skill_id":"x","seen_at":"2026-01-01T00:00:00Z"}]',
    '[{"skill_id":"x","seen_at":"2026-01-01T00:00:00Z","outcome":"transient"},{"skill_id":"x","seen_at":"2026-01-01T00:00:00Z","outcome":"transient"}]'
  ]) LOOP
    BEGIN
      PERFORM public.recheck_record_deferrals(v_msg::jsonb);
      RAISE EXCEPTION 'S1 FAIL: recheck_record_deferrals accepted %', v_msg;
    EXCEPTION WHEN SQLSTATE '22023' THEN
      NULL; -- expected
    END;
  END LOOP;
  RAISE NOTICE 'S1d PASS: recheck_record_deferrals rejects non-array, non-object, null fields and duplicates';
END
$s1$;

-- ---------------------------------------------------------------------------
-- 2. recheck_clear_deferrals
-- ---------------------------------------------------------------------------
DO $s2$
DECLARE v_n integer; v_in text;
BEGIN
  v_n := public.recheck_clear_deferrals('["smi7325-rh-1","smi7325-rh-missing"]'::jsonb);
  IF v_n <> 1 OR EXISTS (SELECT 1 FROM public.recheck_deferrals d WHERE d.skill_id = 'smi7325-rh-1') THEN
    RAISE EXCEPTION 'S2 FAIL: clear returned % and the row is %', v_n,
      CASE WHEN EXISTS (SELECT 1 FROM public.recheck_deferrals d WHERE d.skill_id = 'smi7325-rh-1') THEN 'still there' ELSE 'gone' END;
  END IF;
  FOR v_in IN SELECT unnest(ARRAY['"x"', '{"a":1}', '[1]', '[null]', '["a","a"]']) LOOP
    BEGIN
      PERFORM public.recheck_clear_deferrals(v_in::jsonb);
      RAISE EXCEPTION 'S2 FAIL: recheck_clear_deferrals accepted %', v_in;
    EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
    END;
  END LOOP;
  RAISE NOTICE 'S2 PASS: clear removes the row; rejects non-array, non-string, null and duplicate ids';
END
$s2$;

-- ---------------------------------------------------------------------------
-- 3. quarantine_skills_returning on real rows
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE rh_pre ON COMMIT DROP AS
  SELECT s.id, s.last_seen_at AS seen_at, s.quarantine_reason AS prev_reason, s.security_findings AS prev_findings
  FROM public.skills s
  WHERE NOT s.quarantined AND s.last_seen_at IS NOT NULL
  ORDER BY s.id LIMIT 100;

DO $s3$
DECLARE
  v_rows    jsonb;
  v_finding jsonb := jsonb_build_object('type', 'stale', 'severity', 'info', 'op', 'smi7325-rehearsal');
  v_n       integer;
  v_bad     integer;
  v_one     record;
  v_in      text[];
  v_args    text;
  v_len     integer;
BEGIN
  SELECT count(*) INTO v_n FROM rh_pre;
  IF v_n < 100 THEN RAISE EXCEPTION 'S3 SKIP-FAIL: staging has only % live skills, need 100', v_n; END IF;
  SELECT jsonb_agg(jsonb_build_object('id', p.id, 'seen_at', p.seen_at)) INTO v_rows FROM rh_pre p;

  -- (a) A re-sighted row (last_seen_at moved since load) is NOT quarantined.
  SELECT * INTO v_one FROM rh_pre ORDER BY id LIMIT 1;
  SELECT count(*) INTO v_n FROM public.quarantine_skills_returning(
    jsonb_build_array(jsonb_build_object('id', v_one.id, 'seen_at', v_one.seen_at - interval '1 second')), 'stale', v_finding);
  IF v_n <> 0 THEN RAISE EXCEPTION 'S3a FAIL: a re-sighted row was quarantined'; END IF;
  IF (SELECT s.quarantined FROM public.skills s WHERE s.id = v_one.id) THEN
    RAISE EXCEPTION 'S3a FAIL: the re-sighted row is quarantined';
  END IF;
  RAISE NOTICE 'S3a PASS: re-sighted row skipped';

  -- (b) Each invalid input raises.
  v_in := ARRAY[
    $$select * from public.quarantine_skills_returning('"x"'::jsonb, 'stale', '{"type":"stale","op":"o"}')$$,
    $$select * from public.quarantine_skills_returning('[{"seen_at":"2026-01-01T00:00:00Z"}]'::jsonb, 'stale', '{"type":"stale","op":"o"}')$$,
    $$select * from public.quarantine_skills_returning('[{"id":"a"}]'::jsonb, 'stale', '{"type":"stale","op":"o"}')$$,
    $$select * from public.quarantine_skills_returning('[{"id":"a","seen_at":"2026-01-01T00:00:00Z"},{"id":"a","seen_at":"2026-01-01T00:00:00Z"}]'::jsonb, 'stale', '{"type":"stale","op":"o"}')$$,
    $$select * from public.quarantine_skills_returning('[]'::jsonb, 'other', '{"type":"other","op":"o"}')$$,
    $$select * from public.quarantine_skills_returning('[]'::jsonb, 'stale', '[]')$$,
    $$select * from public.quarantine_skills_returning('[]'::jsonb, 'stale', '{"type":"stale"}')$$,
    $$select * from public.quarantine_skills_returning('[]'::jsonb, 'stale', '{"type":"repo_deleted","op":"o"}')$$
  ];
  FOREACH v_args IN ARRAY v_in LOOP
    BEGIN
      EXECUTE v_args;
      RAISE EXCEPTION 'S3b FAIL: accepted %', v_args;
    EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
    END;
  END LOOP;
  RAISE NOTICE 'S3b PASS: all 8 invalid inputs raise';

  -- (c) A 100-row batch, skills triggers live, returns exactly the 100 (skill_id, before_reason) pairs, each
  -- before_reason equal to the row's prior value. The 8 s limit here is the file-wide top-level
  -- statement_timeout, which covers this whole DO block: a SET LOCAL inside the block would not re-arm it
  -- (measured on staging, 2026-12-04), so none is set here.
  CREATE TEMP TABLE rh_ret ON COMMIT DROP AS
    SELECT * FROM public.quarantine_skills_returning(v_rows, 'stale', v_finding);
  SELECT count(*) INTO v_n FROM rh_ret;
  SELECT count(*) INTO v_bad FROM rh_ret r JOIN rh_pre p ON p.id = r.skill_id
   WHERE r.before_reason IS DISTINCT FROM p.prev_reason;
  IF v_n <> 100 OR v_bad <> 0 THEN
    RAISE EXCEPTION 'S3c FAIL: returned % rows, % with a wrong before_reason (expected 100 and 0)', v_n, v_bad;
  END IF;
  SELECT count(*) INTO v_n FROM public.skills s JOIN rh_pre p ON p.id = s.id
   WHERE s.quarantined AND s.quarantine_reason = 'stale' AND s.security_findings @> '[{"op":"smi7325-rehearsal"}]';
  IF v_n <> 100 THEN RAISE EXCEPTION 'S3c FAIL: only % of 100 rows carry the quarantine and the op finding', v_n; END IF;
  RAISE NOTICE 'S3c PASS: 100 rows, 100 correct before_reason values, inside 8 s with triggers live';

  -- A second call returns nothing: every row is already quarantined.
  SELECT count(*) INTO v_n FROM public.quarantine_skills_returning(v_rows, 'stale', v_finding);
  IF v_n <> 0 THEN RAISE EXCEPTION 'S3 FAIL: a second call returned % rows', v_n; END IF;

  -- (d) Rollback by op removes exactly that element and keeps a pre-existing stale finding (no op key).
  UPDATE public.skills s SET quarantined = false, quarantine_reason = p.prev_reason, security_findings = p.prev_findings
    FROM rh_pre p WHERE s.id = p.id;
  UPDATE public.skills s
     SET security_findings = COALESCE(s.security_findings, '[]'::jsonb) || '[{"type":"stale","severity":"info"}]'::jsonb
   WHERE s.id = v_one.id;
  SELECT jsonb_array_length(COALESCE(s.security_findings, '[]'::jsonb)) INTO v_len FROM public.skills s WHERE s.id = v_one.id;
  PERFORM 1 FROM public.quarantine_skills_returning(
    jsonb_build_array(jsonb_build_object('id', v_one.id, 'seen_at', (SELECT s.last_seen_at FROM public.skills s WHERE s.id = v_one.id))),
    'stale', v_finding);
  UPDATE public.skills s
     SET quarantined = false,
         quarantine_reason = v_one.prev_reason,
         security_findings = (SELECT COALESCE(jsonb_agg(f), '[]'::jsonb)
                                FROM jsonb_array_elements(s.security_findings) f
                               WHERE f->>'op' IS DISTINCT FROM 'smi7325-rehearsal')
   WHERE s.id = v_one.id AND s.quarantined AND s.security_findings @> '[{"op":"smi7325-rehearsal"}]';
  IF (SELECT jsonb_array_length(s.security_findings) FROM public.skills s WHERE s.id = v_one.id) <> v_len
     OR (SELECT s.quarantined FROM public.skills s WHERE s.id = v_one.id) THEN
    RAISE EXCEPTION 'S3d FAIL: rollback by op did not restore the findings array length (% expected) or the flag', v_len;
  END IF;
  RAISE NOTICE 'S3d PASS: rollback by op keeps the pre-existing stale finding';
END
$s3$;

-- ---------------------------------------------------------------------------
-- 4. recheck_pass1_page and recheck_excluded_count semantics
-- ---------------------------------------------------------------------------
DO $s4$
DECLARE
  v_first record;
  v_cut   timestamptz := now() + interval '1 day';  -- every live row is older than this
  v_n     integer;
  v_page1 text[];
  v_page2 text[];
BEGIN
  SELECT p.skill_id INTO v_first FROM (
    SELECT s.id AS skill_id FROM public.skills s
     WHERE NOT s.quarantined AND s.repo_url ILIKE 'https://github.com/%' AND s.last_seen_at < v_cut
     ORDER BY s.last_seen_at, s.id LIMIT 1) p;
  -- keyset: page 2 starts strictly after page 1's last row, and no id repeats.
  SELECT array_agg(g.id ORDER BY g.last_seen_at, g.id) INTO v_page1 FROM public.recheck_pass1_page(v_cut, NULL, NULL, 5) g;
  SELECT array_agg(g.id ORDER BY g.last_seen_at, g.id) INTO v_page2
    FROM public.recheck_pass1_page(v_cut,
      (SELECT s.last_seen_at FROM public.skills s WHERE s.id = v_page1[5]), v_page1[5], 5) g;
  IF v_page1 && v_page2 THEN RAISE EXCEPTION 'S4 FAIL: keyset pages overlap'; END IF;

  -- An active deferral for the row's CURRENT last_seen_at hides it; a stale one (other seen_at) does not.
  INSERT INTO public.recheck_deferrals (skill_id, seen_at, outcome, strikes, deferred_until)
    SELECT s.id, s.last_seen_at, 'unreadable', 1, now() + interval '1 day' FROM public.skills s WHERE s.id = v_page1[1];
  IF v_page1[1] = ANY (SELECT g.id FROM public.recheck_pass1_page(v_cut, NULL, NULL, 5) g) THEN
    RAISE EXCEPTION 'S4 FAIL: a row with an active deferral was returned';
  END IF;
  IF public.recheck_excluded_count(v_cut) < 1 THEN RAISE EXCEPTION 'S4 FAIL: excluded count did not see the deferral'; END IF;
  UPDATE public.recheck_deferrals d SET seen_at = d.seen_at - interval '1 second' WHERE d.skill_id = v_page1[1];
  IF NOT (v_page1[1] = ANY (SELECT g.id FROM public.recheck_pass1_page(v_cut, NULL, NULL, 5) g)) THEN
    RAISE EXCEPTION 'S4 FAIL: a deferral for an OLD last_seen_at still hid a re-sighted row';
  END IF;
  RAISE NOTICE 'S4 PASS: keyset pages do not overlap; deferral hides only while seen_at matches';
END
$s4$;

-- ---------------------------------------------------------------------------
-- 5. The R3 plan gate: 5,000 active deferrals seeded, then PLAN the real query shapes and assert PROPERTIES.
--
-- WHY PREPARE, NOT EXPLAIN SELECT * FROM recheck_pass1_page(...): both functions carry SET search_path, so
-- Postgres does not inline them and EXPLAIN of a call shows only "Function Scan", never the plan of the body.
-- Each body is therefore PREPAREd below as a statement with the same parameters and planned with
-- force_generic_plan (the plan the function itself runs, with its parameters unknown). If a body here drifts
-- from the migration the gate proves nothing: a test pins each PREPAREd body to the migration's function body.
--
-- WHY PROPERTIES, NOT INDEX NAMES: a gate that greps the plan for an index name passes a plan that scans the
-- right index but applies the keyset cursor as a Filter (reading every row before the cursor), and fails a
-- good hash anti-join over a sequential scan of the small deferrals table. What protects the 8 s PostgREST
-- limit is how much of `skills` the query READS, so each RAISE below protects one property:
--   * bounded reads    -- the rows read from `skills` (returned + removed by Filter / Index Recheck, times
--                         loops) stay near the page size, whatever index is used and whatever it is called.
--                         This is what catches "cursor as Filter" (it reads everything up to the cursor).
--   * no Sort          -- the ORDER BY is served by index order; a Sort means the whole candidate set is read.
--   (No Anti-join requirement: how the planner runs the deferral exclusion is not what protects the 8 s limit;
--   how much of `skills` is read is.)
--   * count: no Seq Scan on skills -- the count must reach `skills` from the small table, not scan 460k rows.
-- A probe that reads 0 rows from skills proves nothing, so each probe also RAISEs unless it read some.
-- ---------------------------------------------------------------------------
INSERT INTO public.recheck_deferrals AS d (skill_id, seen_at, outcome, strikes, deferred_until)
  SELECT s.id, s.last_seen_at, 'unreadable', 1, now() + interval '1 day'
  FROM public.skills s
  WHERE NOT s.quarantined AND s.repo_url ILIKE 'https://github.com/%'
  ORDER BY s.last_seen_at, s.id LIMIT 5000
ON CONFLICT (skill_id) DO NOTHING;
ANALYZE public.recheck_deferrals;

SET LOCAL plan_cache_mode = force_generic_plan;

PREPARE rh_page (timestamptz, timestamptz, text, integer) AS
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

PREPARE rh_count (timestamptz) AS
  SELECT count(*)::integer
  FROM public.recheck_deferrals d
  JOIN public.skills s ON s.id = d.skill_id
  WHERE NOT s.quarantined
    AND s.last_seen_at < $1
    AND s.repo_url ILIKE 'https://github.com/%'
    AND d.seen_at = s.last_seen_at
    AND d.deferred_until > now();

-- S5 runs three EXPLAIN ANALYZE probes plus two timed calls as ONE statement, so the file-wide 8 s
-- timeout would cancel the block before any per-call timing check could report which call was slow.
-- Give the block room; each call is still held to PostgREST's 8 s by its own check below.
SET LOCAL statement_timeout = '60s';

DO $s5$
DECLARE
  v_limit  integer := 1000;
  v_seeded integer;
  v_nonurl bigint;
  v_slack  integer := 1000;
  v_cutts  timestamptz := now() + interval '1 day';  -- every live row is older than this
  -- the same cutoff value, quoted for the dynamic EXPLAIN statements
  v_cut    text := quote_literal(v_cutts::text) || '::timestamptz';
  v_seen   timestamptz;
  v_id     text;
  v_plan   jsonb;
  v_reads  numeric;
  v_label  text;
  v_sql    text;
  v_bound  numeric;
  t0       timestamptz;
  t1       timestamptz;
BEGIN
  -- First-page allowance: the rows the anti-join hides under the page predicate (what recheck_excluded_count
  -- counts), not every deferral row, since a deferral that hides nothing is never read.
  t0 := clock_timestamp();
  v_seeded := public.recheck_excluded_count(v_cutts);
  t1 := clock_timestamp();
  IF t1 - t0 > interval '8 seconds' THEN
    RAISE EXCEPTION 'S5 FAIL: recheck_excluded_count (the first-page allowance) took %', t1 - t0;
  END IF;
  RAISE NOTICE 'S5 rows the anti-join hides (recheck_excluded_count): %', v_seeded;
  -- Old live NON-github rows are never refreshed by recheck, sit at the oldest end of the order and are read
  -- once and filtered out on any page that starts before them: allowance for both pages. Capped at 5,001.
  SELECT count(*) INTO v_nonurl FROM (
    SELECT 1 FROM public.skills s
     WHERE NOT s.quarantined AND s.last_seen_at < v_cutts AND s.repo_url NOT ILIKE 'https://github.com/%'
     LIMIT 5001) capped;
  RAISE NOTICE 'S5 old live non-github rows (capped at 5001): %', v_nonurl;
  -- Without hidden rows the first-page probe never exercises the anti-join, so S5 must not pass.
  IF v_seeded = 0 THEN
    RAISE EXCEPTION 'S5 FAIL: the seeded deferrals hide no pass-1 rows, so the anti-join was never exercised';
  END IF;
  -- The deep-page cursor sits on the LAST seeded deferral: every earlier row must be skipped by the
  -- cursor itself, so the deep page may read about one page, not the 5,000 seeded rows.
  SELECT d.seen_at, d.skill_id INTO v_seen, v_id
  FROM public.recheck_deferrals d ORDER BY d.seen_at DESC, d.skill_id DESC LIMIT 1;

  FOR v_label, v_sql, v_bound IN
    SELECT * FROM (VALUES
      ('first-page',
       'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE rh_page(' || v_cut || ', NULL, NULL, ' || v_limit || ')',
       (v_limit + v_seeded + v_nonurl + v_slack)::numeric),
      ('deep-page',
       format('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE rh_page(%s, %L::timestamptz, %L, %s)', v_cut, v_seen, v_id, v_limit),
       -- The deep cursor sits on the LAST seeded deferral, so by construction it is past every hidden row:
       -- the hidden-row allowance is NOT added here (it would hide a cursor applied as a Filter).
       (v_limit + v_nonurl + v_slack)::numeric)
    ) AS probes(label, sql, bound)
  LOOP
    EXECUTE v_sql INTO v_plan;
    RAISE NOTICE 'S5 % plan: %', v_label, v_plan;

    -- reads from skills = (Actual Rows + Rows Removed by Filter + Rows Removed by Index Recheck) * Actual Loops
    SELECT coalesce(sum(
             ((n->>'Actual Rows')::numeric
              + coalesce((n->>'Rows Removed by Filter')::numeric, 0)
              + coalesce((n->>'Rows Removed by Index Recheck')::numeric, 0))
             * (n->>'Actual Loops')::numeric), 0)
      INTO v_reads
    FROM jsonb_path_query(v_plan, 'strict $.** ? (exists(@."Node Type") && @."Relation Name" == "skills")') AS n;

    IF v_reads = 0 THEN
      RAISE EXCEPTION 'S5 FAIL: the % probe read 0 rows from skills, so the gate proved nothing', v_label;
    END IF;
    IF v_reads > v_bound THEN
      RAISE EXCEPTION 'S5 FAIL: the % plan read % rows from skills (bound %): the keyset cursor or the anti-join is not bounding the read', v_label, v_reads, v_bound;
    END IF;
    IF jsonb_path_exists(v_plan, 'strict $.** ? (@."Node Type" like_regex "Sort$")') THEN
      RAISE EXCEPTION 'S5 FAIL: the % plan contains a Sort: ORDER BY is not served by index order', v_label;
    END IF;
  END LOOP;

  -- The excluded count must not sequentially scan skills (it should drive from the deferrals table).
  EXECUTE 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE rh_count(' || v_cut || ')' INTO v_plan;
  RAISE NOTICE 'S5 count plan: %', v_plan;
  IF NOT jsonb_path_exists(v_plan, 'strict $.** ? (exists(@."Node Type") && @."Relation Name" == "skills")') THEN
    RAISE EXCEPTION 'S5 FAIL: the count plan never touches skills, so the gate proved nothing';
  END IF;
  IF jsonb_path_exists(v_plan, 'strict $.** ? (@."Node Type" == "Seq Scan" && @."Relation Name" == "skills")') THEN
    RAISE EXCEPTION 'S5 FAIL: the excluded-count plan sequentially scans skills';
  END IF;

  -- And each function finishes inside PostgREST's 8 s, timed separately because the limit is per call.
  t0 := clock_timestamp();
  PERFORM count(*) FROM public.recheck_pass1_page(v_cutts, NULL, NULL, 1000);
  t1 := clock_timestamp();
  IF t1 - t0 > interval '8 seconds' THEN RAISE EXCEPTION 'S5 FAIL: recheck_pass1_page took %', t1 - t0; END IF;
  RAISE NOTICE 'S5 recheck_pass1_page in %', t1 - t0;
  t0 := clock_timestamp();
  PERFORM public.recheck_excluded_count(v_cutts);
  t1 := clock_timestamp();
  IF t1 - t0 > interval '8 seconds' THEN RAISE EXCEPTION 'S5 FAIL: recheck_excluded_count took %', t1 - t0; END IF;
  RAISE NOTICE 'S5 PASS: bounded reads, no Sort, no Seq Scan in the count; count in %', t1 - t0;
END
$s5$;

DEALLOCATE rh_page;
DEALLOCATE rh_count;

ROLLBACK;
