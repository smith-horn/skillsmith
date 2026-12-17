-- SMI-6636 Wave 1a: tests for migration 20261218000000_organizations_wave1a_rpcs.sql
--
-- Assertions (one DO block per id):
--   R-1   Bucket A functions: anon/authenticated lack EXECUTE, service_role has it
--   R-2   internal functions (13): no anon/authenticated/service_role EXECUTE, no PUBLIC; owner positive control
--   R-3   org_admin_* functions (6): anon lacks EXECUTE, authenticated has it
--   R-4   skill-metadata projections: exactly the seven columns, never content
--   R-5   token format, hashing, resolution, distinctness
--   R-6   org_api happy path: list/provision/replay/shape of the provisioned team/workspaces
--   R-7   every org_api action refuses: revoked, expired, suspended org, ended agreement, lapsed
--         agreement, other org's credential, missing scope; company checks (archived/other org/missing)
--   R-8   arity and shape refusals (company_required, company_not_allowed, unknown_action, payload)
--   R-9   company_ceiling
--   R-10  provisioning replay of an archived company
--   R-11  audit rows (success only, exact fields) and on_behalf_of validation
--   R-12  JSON projections expose exactly the whitelisted keys
--   R-13  count_pending_submissions counts only pending rows of that team
--   R-14  Bucket B (human path): who may call, who may not, state refusals, company refusals,
--         plus a real SET ROLE check of the grants
--   R-15  org_admin_list_audit_events: ordering, projection, keyset paging over tied created_at, bad cursors
--
-- Runner (-i is required, or stdin never reaches psql and the run prints nothing):
--   docker exec -i supabase_db_app psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < supabase/tests/migrations/20261218000000_organizations_wave1a_rpcs.test.sql
--
-- One transaction, rolled back at the end, so the local DB is unchanged. Fixtures live in a TEMP
-- table. Every refusal is asserted on SQLSTATE AND message through pg_temp.refusal(), which also
-- fails when NO error is raised. Each block records its id in pg_temp.res only on the success path;
-- the summary refuses to congratulate unless every id is present.
--
-- NOT covered here: two-session races (written separately).

\set ON_ERROR_STOP on
\set QUIET on
SET client_min_messages = 'notice';

BEGIN;

CREATE TEMP TABLE fx (k TEXT PRIMARY KEY, v TEXT);
CREATE TEMP TABLE res (id TEXT PRIMARY KEY);

CREATE FUNCTION pg_temp.fxset(p_k TEXT, p_v TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO pg_temp.fx VALUES (p_k, p_v);
END $$;

CREATE FUNCTION pg_temp.fxv(p_k TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_v TEXT;
BEGIN
  SELECT x.v INTO v_v FROM pg_temp.fx x WHERE x.k = p_k;
  IF NOT FOUND THEN RAISE EXCEPTION 'fixture % missing', p_k; END IF;
  RETURN v_v;
END $$;

-- Runs p_sql; fails unless it raises exactly p_state with message p_msg (a trailing % means prefix).
-- Returns the message actually seen.
CREATE FUNCTION pg_temp.refusal(p_id TEXT, p_sql TEXT, p_state TEXT, p_msg TEXT) RETURNS TEXT
LANGUAGE plpgsql AS $$
DECLARE
  v_state TEXT;
  v_msg   TEXT;
  v_ok    BOOLEAN;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    v_state := SQLSTATE;
    v_msg   := SQLERRM;
  END;
  IF v_state IS NULL THEN
    RAISE EXCEPTION '% FAIL: no error raised by: %', p_id, p_sql;
  END IF;
  IF right(p_msg, 1) = '%' THEN
    v_ok := left(v_msg, length(p_msg) - 1) = left(p_msg, length(p_msg) - 1);
  ELSE
    v_ok := v_msg = p_msg;
  END IF;
  IF v_state <> p_state OR NOT v_ok THEN
    RAISE EXCEPTION '% FAIL: expected % "%", got % "%" from: %', p_id, p_state, p_msg, v_state, v_msg, p_sql;
  END IF;
  RETURN v_msg;
END $$;

CREATE FUNCTION pg_temp.mkuser(p_label TEXT) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE v_u UUID := gen_random_uuid();
BEGIN
  INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data)
  VALUES (v_u, 'rpc-' || p_label || '@example.com', '{"provider":"email"}'::jsonb, '{}'::jsonb);
  INSERT INTO pg_temp.fx VALUES ('user_' || p_label, v_u::text);
  RETURN v_u;
END $$;

-- An org with an owner, an admin and one active agreement (ceiling p_ceiling, NULL = unlimited).
CREATE FUNCTION pg_temp.mkorg(p_label TEXT, p_ceiling INTEGER) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_org   TEXT;
  v_owner UUID := pg_temp.mkuser('owner_' || p_label);
  v_admin UUID := pg_temp.mkuser('admin_' || p_label);
BEGIN
  INSERT INTO public.organizations (name, slug) VALUES ('RPC ' || p_label, 'rpc-test-' || p_label)
  RETURNING id INTO v_org;
  INSERT INTO public.organization_members (org_id, user_id, role) VALUES (v_org, v_owner, 'org_owner');
  INSERT INTO public.organization_members (org_id, user_id, role) VALUES (v_org, v_admin, 'org_admin');
  INSERT INTO public.organization_agreements (org_id, tier, status, company_ceiling)
  VALUES (v_org, 'enterprise', 'active', p_ceiling);
  INSERT INTO pg_temp.fx VALUES ('org_' || p_label, v_org);
  RETURN v_org;
END $$;

CREATE FUNCTION pg_temp.credfor(p_org TEXT, p_scopes TEXT[]) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_id TEXT;
BEGIN
  SELECT c.credential_id INTO v_id FROM public.org_issue_credential(p_org, p_scopes, NULL, NULL) c;
  RETURN v_id;
END $$;

CREATE FUNCTION pg_temp.api(p_cred TEXT, p_org TEXT, p_team TEXT, p_action TEXT, p_payload JSONB)
RETURNS JSONB LANGUAGE plpgsql AS $$
BEGIN
  RETURN public.org_api(p_cred, p_org, p_team, p_action, p_payload);
END $$;

CREATE FUNCTION pg_temp.apisql(p_cred TEXT, p_org TEXT, p_team TEXT, p_action TEXT, p_payload JSONB)
RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('SELECT public.org_api(%L, %L, %L, %L, %L::jsonb)', p_cred, p_org, p_team, p_action, p_payload::text)
$$;

-- Independent of the migration's own org_scoped_actions(): R-8 checks the migration against this.
CREATE FUNCTION pg_temp.org_scoped(p_action TEXT) RETURNS BOOLEAN LANGUAGE sql AS $$
  SELECT p_action IN ('provision_company', 'list_companies')
$$;

-- Actions that need org:provision rather than org:read. The suite's own list, independent of
-- org_api's scope map, so R-7/R-11's wrong-scope cases test the migration against something it
-- did not write. 20261219000000 added transfer_company_owner.
CREATE FUNCTION pg_temp.needs_provision(p_action TEXT) RETURNS BOOLEAN LANGUAGE sql AS $$
  SELECT p_action IN ('provision_company', 'transfer_company_owner')
$$;

-- A valid payload for each action (provision needs a fresh external id every call).
CREATE FUNCTION pg_temp.pl(p_action TEXT) RETURNS JSONB LANGUAGE sql AS $$
  SELECT CASE WHEN p_action = 'provision_company'
              THEN jsonb_build_object('external_company_id', 'ext-' || gen_random_uuid()::text, 'name', 'Co ' || p_action)
              -- 20261219000000 adds transfer_company_owner: a valid payload names a member of the
              -- company. user_m1 is a member of teamA1, the company every success control uses.
              WHEN p_action = 'transfer_company_owner'
              THEN jsonb_build_object('new_owner_user_id', pg_temp.fxv('user_m1'))
              ELSE '{}'::jsonb END
$$;

CREATE FUNCTION pg_temp.keys(p_j JSONB) RETURNS TEXT[] LANGUAGE sql AS $$
  SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_j) AS k
$$;

CREATE FUNCTION pg_temp.has_public_exec(p_oid OID) RETURNS BOOLEAN LANGUAGE sql AS $$
  SELECT EXISTS (SELECT 1 FROM pg_proc p,
                        unnest(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
                  WHERE p.oid = p_oid AND acl::text LIKE '=%')
$$;

CREATE FUNCTION pg_temp.as_user(p_uid TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_uid, ''), true);
END $$;

-- Human-path call text for each of the six Bucket B functions.
CREATE FUNCTION pg_temp.hq(p_fn TEXT, p_org TEXT, p_team TEXT) RETURNS TEXT LANGUAGE sql AS $$
  SELECT CASE p_fn
    WHEN 'list_companies'    THEN format('SELECT count(*) FROM public.org_admin_list_companies(%L)', p_org)
    WHEN 'list_audit_events' THEN format('SELECT count(*) FROM public.org_admin_list_audit_events(%L, 10, NULL, NULL)', p_org)
    ELSE format('SELECT count(*) FROM public.org_admin_%s(%L, %L)', p_fn, p_org, p_team)
  END
$$;

-- =============================================================================
-- Fixtures
--   org a: ceiling NULL, the main org. org b: another org. org c: ceiling 2. org e: audit paging.
--   teamA1 (2 members, 2 workspaces, 4 skill rows: 2 pending/1 approved/1 rejected), teamA2 (1 pending),
--   teamArch (archived company of a), teamB1 (company of b).
-- =============================================================================
DO $$
DECLARE
  v_a TEXT; v_b TEXT; v_c TEXT; v_e TEXT;
  v_r JSONB;
  v_t1 TEXT; v_t2 TEXT; v_ta TEXT; v_tb TEXT;
  v_ns TEXT;
  v_owner UUID;
BEGIN
  v_a := pg_temp.mkorg('a', NULL);
  v_b := pg_temp.mkorg('b', NULL);
  v_c := pg_temp.mkorg('c', 2);
  v_e := pg_temp.mkorg('e', NULL);
  PERFORM pg_temp.mkuser('none');
  PERFORM pg_temp.mkuser('m1');
  PERFORM pg_temp.mkuser('m2');

  PERFORM pg_temp.fxset('credA',      pg_temp.credfor(v_a, ARRAY['org:read', 'org:provision']));
  PERFORM pg_temp.fxset('credA_read', pg_temp.credfor(v_a, ARRAY['org:read']));
  PERFORM pg_temp.fxset('credA_prov', pg_temp.credfor(v_a, ARRAY['org:provision']));
  PERFORM pg_temp.fxset('credB',      pg_temp.credfor(v_b, ARRAY['org:read', 'org:provision']));
  PERFORM pg_temp.fxset('credC',      pg_temp.credfor(v_c, ARRAY['org:read', 'org:provision']));
  PERFORM pg_temp.fxset('credE',      pg_temp.credfor(v_e, ARRAY['org:read', 'org:provision']));

  v_r := pg_temp.api(pg_temp.fxv('credA'), v_a, NULL, 'provision_company',
    jsonb_build_object('external_company_id', 'a-1', 'name', 'Alpha One', 'label', 'Alpha',
                       'default_workspaces', jsonb_build_array('W1', 'W2')));
  v_t1 := v_r ->> 'team_id';
  v_r := pg_temp.api(pg_temp.fxv('credA'), v_a, NULL, 'provision_company',
    jsonb_build_object('external_company_id', 'a-2', 'name', 'Alpha Two'));
  v_t2 := v_r ->> 'team_id';
  v_r := pg_temp.api(pg_temp.fxv('credA'), v_a, NULL, 'provision_company',
    jsonb_build_object('external_company_id', 'a-arch', 'name', 'Alpha Archived'));
  v_ta := v_r ->> 'team_id';
  UPDATE public.organization_companies SET status = 'archived', archived_at = now() WHERE team_id = v_ta;
  v_r := pg_temp.api(pg_temp.fxv('credB'), v_b, NULL, 'provision_company',
    jsonb_build_object('external_company_id', 'b-1', 'name', 'Beta One'));
  v_tb := v_r ->> 'team_id';
  PERFORM pg_temp.fxset('teamA1', v_t1);
  PERFORM pg_temp.fxset('teamA2', v_t2);
  PERFORM pg_temp.fxset('teamArch', v_ta);
  PERFORM pg_temp.fxset('teamB1', v_tb);

  INSERT INTO public.team_members (team_id, user_id, role, joined_at)
  VALUES (v_t1, pg_temp.fxv('user_m1')::uuid, 'member', now()),
         (v_t1, pg_temp.fxv('user_m2')::uuid, 'admin', now()),
         -- user_m1 in teamB1 too: org b's success controls run on teamB1, and the
         -- transfer_company_owner payload (pg_temp.pl) names user_m1 (20261219000000).
         (v_tb, pg_temp.fxv('user_m1')::uuid, 'member', now());

  v_owner := pg_temp.fxv('user_owner_a')::uuid;
  SELECT skill_namespace INTO v_ns FROM public.teams WHERE id = v_t1;
  INSERT INTO public.private_registry_skills (team_id, skill_id, version, description, content, content_hash, published_by)
  VALUES (v_t1, v_ns || '/skill-1', '1.0.0', 'first',  '{"SKILL.md":"SECRET-BODY-1"}'::jsonb, 'x', v_owner),
         (v_t1, v_ns || '/skill-1', '2.0.0', 'second', '{"SKILL.md":"SECRET-BODY-2"}'::jsonb, 'x', v_owner),
         (v_t1, v_ns || '/skill-2', '1.0.0', 'third',  '{"SKILL.md":"SECRET-BODY-3"}'::jsonb, 'x', v_owner),
         (v_t1, v_ns || '/skill-3', '1.0.0', 'fourth', '{"SKILL.md":"SECRET-BODY-4"}'::jsonb, 'x', v_owner);
  UPDATE public.private_registry_skills SET approval_status = 'approved'
   WHERE team_id = v_t1 AND skill_id = v_ns || '/skill-2';
  UPDATE public.private_registry_skills SET approval_status = 'rejected'
   WHERE team_id = v_t1 AND skill_id = v_ns || '/skill-3';
  SELECT skill_namespace INTO v_ns FROM public.teams WHERE id = v_t2;
  INSERT INTO public.private_registry_skills (team_id, skill_id, version, description, content, content_hash, published_by)
  VALUES (v_t2, v_ns || '/other', '1.0.0', 'other team', '{"SKILL.md":"SECRET-BODY-5"}'::jsonb, 'x', v_owner);

  -- Fixture self-check: the fixture itself must have the shape the assertions assume.
  IF (SELECT count(*) FROM public.private_registry_skills WHERE team_id = v_t1 AND approval_status = 'pending') <> 2
     OR (SELECT count(*) FROM public.private_registry_skills WHERE team_id = v_t1) <> 4 THEN
    RAISE EXCEPTION 'SETUP FAIL: skill fixtures did not land as intended';
  END IF;
  RAISE NOTICE 'setup OK (4 orgs, 4 companies)';
END $$;

-- =============================================================================
-- R-1: Bucket A
-- =============================================================================
DO $$
DECLARE
  r RECORD;
  n INTEGER := 0;
BEGIN
  FOR r IN SELECT p.oid, p.oid::regprocedure::text AS sig FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('org_api', 'org_assert_access', 'org_resolve_credential',
                                'org_issue_credential', 'org_revoke_credential', 'org_api_known_actions')
  LOOP
    n := n + 1;
    IF has_function_privilege('anon', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'R-1 FAIL: anon holds EXECUTE on %', r.sig;
    END IF;
    IF has_function_privilege('authenticated', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'R-1 FAIL: authenticated holds EXECUTE on %', r.sig;
    END IF;
    IF NOT has_function_privilege('service_role', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'R-1 FAIL: service_role lacks EXECUTE on %', r.sig;
    END IF;
  END LOOP;
  IF n <> 6 THEN
    RAISE EXCEPTION 'R-1 FAIL: swept % Bucket A signatures, expected 6', n;
  END IF;
  -- Known-positive: the instrument must say true for something anon really can execute.
  IF NOT has_function_privilege('anon', 'pg_catalog.now()', 'EXECUTE') THEN
    RAISE EXCEPTION 'R-1 FAIL (control): has_function_privilege says anon cannot execute now()';
  END IF;
  INSERT INTO pg_temp.res VALUES ('R-1');
  RAISE NOTICE 'R-1 PASS (% functions)', n;
END $$;

-- =============================================================================
-- R-2: internal functions
-- =============================================================================
DO $$
DECLARE
  r RECORD;
  v_role TEXT;
  n INTEGER := 0;
  v_state TEXT;
BEGIN
  FOR r IN SELECT p.oid, p.oid::regprocedure::text AS sig FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND (p.proname ~ '^org_(action|read|owner)__' OR p.proname IN ('org_assert_admin', 'org_scoped_actions'))
  LOOP
    n := n + 1;
    IF pg_temp.has_public_exec(r.oid) THEN
      RAISE EXCEPTION 'R-2 FAIL: PUBLIC holds EXECUTE on %', r.sig;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_function_privilege(v_role, r.oid, 'EXECUTE') THEN
        RAISE EXCEPTION 'R-2 FAIL: % holds EXECUTE on %', v_role, r.sig;
      END IF;
    END LOOP;
    IF NOT has_function_privilege('postgres', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'R-2 FAIL (control): owner postgres lacks EXECUTE on %', r.sig;
    END IF;
  END LOOP;
  IF n <> 15 THEN
    RAISE EXCEPTION 'R-2 FAIL: swept % internal signatures, expected 15 (20261219000000 adds org_action__transfer_company_owner and org_owner__transfer)', n;
  END IF;
  -- Instrument controls: the PUBLIC detector must fire on a function that does carry PUBLIC.
  IF NOT pg_temp.has_public_exec('pg_catalog.now()'::regprocedure::oid) THEN
    RAISE EXCEPTION 'R-2 FAIL (control): PUBLIC detector missed now()';
  END IF;
  -- Behavioural: the owner can call one; service_role is refused at the privilege check.
  IF cardinality(public.org_scoped_actions()) <> 3 THEN
    RAISE EXCEPTION 'R-2 FAIL (control): owner call of org_scoped_actions() did not return 3 entries';
  END IF;
  SET LOCAL ROLE service_role;
  BEGIN
    PERFORM public.org_scoped_actions();
  EXCEPTION WHEN OTHERS THEN
    v_state := SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM '42501' THEN
    RESET ROLE;
    RAISE EXCEPTION 'R-2 FAIL: service_role calling org_scoped_actions() got SQLSTATE %', COALESCE(v_state, '<none>');
  END IF;
  -- control: service_role CAN call a Bucket A function
  PERFORM public.org_api_known_actions();
  RESET ROLE;
  INSERT INTO pg_temp.res VALUES ('R-2');
  RAISE NOTICE 'R-2 PASS (% internal functions)', n;
END $$;

-- =============================================================================
-- R-3: Bucket B grants
-- =============================================================================
DO $$
DECLARE
  r RECORD;
  n INTEGER := 0;
BEGIN
  FOR r IN SELECT p.oid, p.oid::regprocedure::text AS sig FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname ~ '^org_admin_'
  LOOP
    n := n + 1;
    IF has_function_privilege('anon', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'R-3 FAIL: anon holds EXECUTE on %', r.sig;
    END IF;
    IF pg_temp.has_public_exec(r.oid) THEN
      RAISE EXCEPTION 'R-3 FAIL: PUBLIC holds EXECUTE on %', r.sig;
    END IF;
    IF NOT has_function_privilege('authenticated', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'R-3 FAIL: authenticated lacks EXECUTE on %', r.sig;
    END IF;
  END LOOP;
  IF n <> 7 THEN
    RAISE EXCEPTION 'R-3 FAIL: swept % org_admin_ signatures, expected 7 (20261219000000 adds org_admin_transfer_company_owner)', n;
  END IF;
  INSERT INTO pg_temp.res VALUES ('R-3');
  RAISE NOTICE 'R-3 PASS (% functions)', n;
END $$;

-- =============================================================================
-- R-4: skill-metadata columns
-- =============================================================================
DO $$
DECLARE
  v_want TEXT[] := ARRAY['skill_id', 'version', 'description', 'content_hash', 'approval_status', 'deprecated', 'published_at'];
  v_fn TEXT;
  v_cols TEXT[];
  n INTEGER;
  v_row JSONB;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY['org_admin_list_skill_metadata', 'org_read__skill_metadata'] LOOP
    n := 0;
    FOR v_cols IN
      SELECT ARRAY(SELECT a.argname
                     FROM unnest(p.proargnames, p.proargmodes) WITH ORDINALITY AS a(argname, argmode, ord)
                    WHERE a.argmode IN ('o', 't') ORDER BY a.ord)
        FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = v_fn
    LOOP
      n := n + 1;
      IF v_cols IS DISTINCT FROM v_want THEN
        RAISE EXCEPTION 'R-4 FAIL: % result columns are %, expected %', v_fn, v_cols, v_want;
      END IF;
    END LOOP;
    IF n <> 1 THEN
      RAISE EXCEPTION 'R-4 FAIL: % has % signatures, expected 1', v_fn, n;
    END IF;
  END LOOP;
  -- Behavioural: an actual row from the projection has exactly those keys and no row text of the content.
  SELECT to_jsonb(s) INTO v_row FROM public.org_read__skill_metadata(pg_temp.fxv('teamA1')) s LIMIT 1;
  IF v_row IS NULL THEN
    RAISE EXCEPTION 'R-4 FAIL (control): projection returned no row for a team with 4 skill rows';
  END IF;
  IF pg_temp.keys(v_row) IS DISTINCT FROM (SELECT array_agg(k ORDER BY k) FROM unnest(v_want) AS k) THEN
    RAISE EXCEPTION 'R-4 FAIL: projected row keys are %', pg_temp.keys(v_row);
  END IF;
  INSERT INTO pg_temp.res VALUES ('R-4');
  RAISE NOTICE 'R-4 PASS';
END $$;

-- =============================================================================
-- R-5: tokens
-- =============================================================================
DO $$
DECLARE
  v_org TEXT := pg_temp.fxv('org_a');
  t1 RECORD; t2 RECORD;
  v_hash TEXT; v_prefix TEXT;
  v_wrong TEXT := 'sk_org_' || repeat('A', 43);
  v_tail TEXT;
BEGIN
  SELECT * INTO t1 FROM public.org_issue_credential(v_org, ARRAY['org:read'], NULL, NULL);
  SELECT * INTO t2 FROM public.org_issue_credential(v_org, ARRAY['org:read'], NULL, NULL);
  IF t1.token !~ '^sk_org_[A-Za-z0-9_-]{43}$' THEN
    RAISE EXCEPTION 'R-5 FAIL: token shape is %', t1.token;
  END IF;
  IF t1.token = t2.token THEN
    RAISE EXCEPTION 'R-5 FAIL: two issues returned the same token';
  END IF;
  IF t1.credential_id = t2.credential_id THEN
    RAISE EXCEPTION 'R-5 FAIL: two issues returned the same credential id';
  END IF;
  IF public.org_resolve_credential(t1.token) IS DISTINCT FROM t1.credential_id THEN
    RAISE EXCEPTION 'R-5 FAIL: token 1 does not resolve to its credential';
  END IF;
  IF public.org_resolve_credential(t2.token) IS DISTINCT FROM t2.credential_id THEN
    RAISE EXCEPTION 'R-5 FAIL: token 2 does not resolve to its credential';
  END IF;
  -- Negatives (each paired with the positives above).
  IF public.org_resolve_credential(v_wrong) IS NOT NULL THEN
    RAISE EXCEPTION 'R-5 FAIL: a wrong sk_org_ token resolved';
  END IF;
  v_tail := right(t1.token, 1);
  IF public.org_resolve_credential(left(t1.token, length(t1.token) - 1)
       || CASE WHEN v_tail = 'A' THEN 'B' ELSE 'A' END) IS NOT NULL THEN
    RAISE EXCEPTION 'R-5 FAIL: a token differing in the last character resolved';
  END IF;
  IF public.org_resolve_credential(NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'R-5 FAIL: NULL resolved';
  END IF;
  IF public.org_resolve_credential('sk_live_' || substr(t1.token, 8)) IS NOT NULL THEN
    RAISE EXCEPTION 'R-5 FAIL: a non-sk_org_ string with the same tail resolved';
  END IF;
  SELECT s.key_hash, s.key_prefix INTO v_hash, v_prefix
    FROM org_secret.organization_credential_secrets s WHERE s.credential_id = t1.credential_id;
  IF v_hash IS DISTINCT FROM encode(sha256(convert_to(t1.token, 'UTF8')), 'hex') THEN
    RAISE EXCEPTION 'R-5 FAIL: stored key_hash is not hex sha256 of the token';
  END IF;
  IF v_hash = t1.token OR v_prefix = t1.token THEN
    RAISE EXCEPTION 'R-5 FAIL: the plaintext token is stored';
  END IF;
  IF v_prefix IS DISTINCT FROM left(v_hash, 16) OR t1.key_prefix IS DISTINCT FROM v_prefix THEN
    RAISE EXCEPTION 'R-5 FAIL: key_prefix is not left(key_hash, 16)';
  END IF;
  -- The stored hash is not itself a usable bearer.
  IF public.org_resolve_credential('sk_org_' || v_hash) IS NOT NULL OR public.org_resolve_credential(v_hash) IS NOT NULL THEN
    RAISE EXCEPTION 'R-5 FAIL: the stored hash resolves as a token';
  END IF;
  INSERT INTO pg_temp.res VALUES ('R-5');
  RAISE NOTICE 'R-5 PASS';
END $$;

-- =============================================================================
-- R-6: happy path
-- =============================================================================
DO $$
DECLARE
  v_org TEXT := pg_temp.fxv('org_a');
  v_cred TEXT := pg_temp.fxv('credA');
  v_r JSONB; v_r2 JSONB;
  v_team TEXT;
  v_trow RECORD;
  v_names TEXT[];
  v_n INTEGER; v_teams_before INTEGER; v_teams_after INTEGER;
  v_list JSONB;
BEGIN
  v_r := pg_temp.api(v_cred, v_org, NULL, 'provision_company',
    jsonb_build_object('external_company_id', 'six-1', 'name', 'Six One', 'label', 'SixLabel',
                       'default_workspaces', jsonb_build_array('A', ' A ', 'B')));
  v_team := v_r ->> 'team_id';
  IF (v_r ->> 'created')::boolean IS NOT TRUE OR v_team IS NULL THEN
    RAISE EXCEPTION 'R-6 FAIL: first provision did not report created=true with a team id: %', v_r;
  END IF;
  SELECT t.owner_id, t.subscription_id, t.provisioned_by_org_id, t.skill_namespace, t.name INTO v_trow
    FROM public.teams t WHERE t.id = v_team;
  IF v_trow.owner_id IS NOT NULL OR v_trow.subscription_id IS NOT NULL OR v_trow.provisioned_by_org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'R-6 FAIL: provisioned team shape wrong: %', v_trow;
  END IF;
  IF v_r ->> 'skill_namespace' IS DISTINCT FROM v_trow.skill_namespace OR v_trow.skill_namespace IS NULL THEN
    RAISE EXCEPTION 'R-6 FAIL: returned skill_namespace % != teams row %', v_r ->> 'skill_namespace', v_trow.skill_namespace;
  END IF;
  IF v_r ->> 'external_company_id' IS DISTINCT FROM 'six-1' THEN
    RAISE EXCEPTION 'R-6 FAIL: external_company_id not echoed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.organization_companies oc
                  WHERE oc.org_id = v_org AND oc.team_id = v_team AND oc.external_company_id = 'six-1'
                    AND oc.label = 'SixLabel' AND oc.status = 'active') THEN
    RAISE EXCEPTION 'R-6 FAIL: organization_companies row missing or wrong';
  END IF;
  SELECT array_agg(w.name ORDER BY w.name) INTO v_names FROM public.team_workspaces w WHERE w.team_id = v_team;
  IF v_names IS DISTINCT FROM ARRAY['A', 'B'] THEN
    RAISE EXCEPTION 'R-6 FAIL: workspaces for [A, A ,B] are %, expected {A,B}', v_names;
  END IF;

  -- replay
  SELECT count(*) INTO v_teams_before FROM public.teams WHERE provisioned_by_org_id = v_org;
  v_r2 := pg_temp.api(v_cred, v_org, NULL, 'provision_company',
    jsonb_build_object('external_company_id', 'six-1', 'name', 'Other Name',
                       'default_workspaces', jsonb_build_array('Z')));
  SELECT count(*) INTO v_teams_after FROM public.teams WHERE provisioned_by_org_id = v_org;
  IF (v_r2 ->> 'created')::boolean IS NOT FALSE OR v_r2 ->> 'team_id' IS DISTINCT FROM v_team THEN
    RAISE EXCEPTION 'R-6 FAIL: replay did not return created=false with the same team: %', v_r2;
  END IF;
  SELECT count(*) INTO v_n FROM public.organization_companies WHERE org_id = v_org AND external_company_id = 'six-1';
  IF v_n <> 1 OR v_teams_after <> v_teams_before THEN
    RAISE EXCEPTION 'R-6 FAIL: replay created a second company/team (% companies, % -> % teams)', v_n, v_teams_before, v_teams_after;
  END IF;
  IF (SELECT t.name FROM public.teams t WHERE t.id = v_team) <> 'Six One'
     OR (SELECT count(*) FROM public.team_workspaces WHERE team_id = v_team) <> 2 THEN
    RAISE EXCEPTION 'R-6 FAIL: replay modified the team or its workspaces';
  END IF;
  -- Control: a NEW external id does create (so "no second row" above is not vacuous) and no
  -- default_workspaces means no workspace rows.
  v_r2 := pg_temp.api(v_cred, v_org, NULL, 'provision_company',
    jsonb_build_object('external_company_id', 'six-2', 'name', 'Six Two'));
  IF (v_r2 ->> 'created')::boolean IS NOT TRUE OR v_r2 ->> 'team_id' = v_team THEN
    RAISE EXCEPTION 'R-6 FAIL (control): a new external id did not create a new team';
  END IF;
  IF (SELECT count(*) FROM public.team_workspaces WHERE team_id = v_r2 ->> 'team_id') <> 0 THEN
    RAISE EXCEPTION 'R-6 FAIL: a payload with no default_workspaces created workspaces';
  END IF;

  v_list := pg_temp.api(v_cred, v_org, NULL, 'list_companies', '{}'::jsonb);
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_list -> 'companies') c
                  WHERE c ->> 'team_id' = v_team AND c ->> 'external_company_id' = 'six-1'
                    AND c ->> 'skill_namespace' = v_trow.skill_namespace) THEN
    RAISE EXCEPTION 'R-6 FAIL: list_companies does not list the provisioned company';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_list -> 'companies') c
              WHERE c ->> 'team_id' = pg_temp.fxv('teamB1')) THEN
    RAISE EXCEPTION 'R-6 FAIL: list_companies leaked another org''s company';
  END IF;
  INSERT INTO pg_temp.res VALUES ('R-6');
  RAISE NOTICE 'R-6 PASS';
END $$;

-- =============================================================================
-- R-7: every action refuses every bad state
-- =============================================================================
DO $$
DECLARE
  v_org  TEXT := pg_temp.fxv('org_a');
  v_orgb TEXT := pg_temp.fxv('org_b');
  v_t1   TEXT := pg_temp.fxv('teamA1');
  v_tb   TEXT := pg_temp.fxv('teamB1');
  v_arch TEXT := pg_temp.fxv('teamArch');
  v_full TEXT := pg_temp.fxv('credA');
  v_actions TEXT[] := public.org_api_known_actions();
  a TEXT; v_team TEXT; v_teamb TEXT; v_c TEXT; v_wrong TEXT;
  v_cases INTEGER := 0; v_actions_seen INTEGER := 0;
  v_m1 TEXT; v_m2 TEXT; v_m3 TEXT;
  v_id TEXT;
BEGIN
  IF COALESCE(cardinality(v_actions), 0) = 0 THEN
    RAISE EXCEPTION 'R-7 FAIL: org_api_known_actions() is empty';
  END IF;
  FOREACH a IN ARRAY v_actions LOOP
    v_actions_seen := v_actions_seen + 1;
    v_id := 'R-7 ' || a;
    v_team  := CASE WHEN pg_temp.org_scoped(a) THEN NULL ELSE v_t1 END;
    v_teamb := CASE WHEN pg_temp.org_scoped(a) THEN NULL ELSE v_tb END;
    -- Control: the valid call works for this action/arity.
    PERFORM pg_temp.api(v_full, v_org, v_team, a, pg_temp.pl(a));

    -- missing scope
    v_wrong := CASE WHEN pg_temp.needs_provision(a) THEN pg_temp.fxv('credA_read') ELSE pg_temp.fxv('credA_prov') END;
    PERFORM pg_temp.refusal(v_id || ' scope', pg_temp.apisql(v_wrong, v_org, v_team, a, pg_temp.pl(a)), '42501', 'org_access_denied');
    v_cases := v_cases + 1;

    -- credential of a different org paired with this org id
    PERFORM pg_temp.refusal(v_id || ' other-org cred', pg_temp.apisql(pg_temp.fxv('credB'), v_org, v_team, a, pg_temp.pl(a)), '42501', 'org_access_denied');
    v_cases := v_cases + 1;
    -- control for it: that credential works for its own org
    PERFORM pg_temp.api(pg_temp.fxv('credB'), v_orgb, v_teamb, a, pg_temp.pl(a));

    -- revoked
    v_c := pg_temp.credfor(v_org, ARRAY['org:read', 'org:provision']);
    PERFORM pg_temp.api(v_c, v_org, v_team, a, pg_temp.pl(a));
    IF NOT public.org_revoke_credential(v_c) THEN
      RAISE EXCEPTION '% FAIL: first revoke returned false', v_id;
    END IF;
    PERFORM pg_temp.refusal(v_id || ' revoked', pg_temp.apisql(v_c, v_org, v_team, a, pg_temp.pl(a)), '42501', 'org_access_denied');
    v_cases := v_cases + 1;
    IF public.org_revoke_credential(v_c) THEN
      RAISE EXCEPTION '% FAIL: second revoke returned true', v_id;
    END IF;

    -- expired
    v_c := pg_temp.credfor(v_org, ARRAY['org:read', 'org:provision']);
    PERFORM pg_temp.api(v_c, v_org, v_team, a, pg_temp.pl(a));
    UPDATE public.organization_credentials SET expires_at = now() - interval '1 second' WHERE id = v_c;
    PERFORM pg_temp.refusal(v_id || ' expired', pg_temp.apisql(v_c, v_org, v_team, a, pg_temp.pl(a)), '42501', 'org_access_denied');
    v_cases := v_cases + 1;

    -- org suspended
    UPDATE public.organizations SET status = 'suspended' WHERE id = v_org;
    PERFORM pg_temp.refusal(v_id || ' org suspended', pg_temp.apisql(v_full, v_org, v_team, a, pg_temp.pl(a)), '42501', 'org_access_denied');
    v_cases := v_cases + 1;
    UPDATE public.organizations SET status = 'active' WHERE id = v_org;
    PERFORM pg_temp.api(v_full, v_org, v_team, a, pg_temp.pl(a));

    -- agreement ended
    UPDATE public.organization_agreements SET status = 'ended' WHERE org_id = v_org AND status = 'active';
    PERFORM pg_temp.refusal(v_id || ' agreement ended', pg_temp.apisql(v_full, v_org, v_team, a, pg_temp.pl(a)), '42501', 'org_access_denied');
    v_cases := v_cases + 1;
    UPDATE public.organization_agreements SET status = 'active' WHERE org_id = v_org AND status = 'ended';
    PERFORM pg_temp.api(v_full, v_org, v_team, a, pg_temp.pl(a));

    -- agreement lapsed (still status active, ends_at in the past)
    UPDATE public.organization_agreements SET starts_at = now() - interval '2 days', ends_at = now() - interval '1 day'
     WHERE org_id = v_org AND status = 'active';
    PERFORM pg_temp.refusal(v_id || ' agreement lapsed', pg_temp.apisql(v_full, v_org, v_team, a, pg_temp.pl(a)), '42501', 'org_access_denied');
    v_cases := v_cases + 1;
    UPDATE public.organization_agreements SET ends_at = NULL WHERE org_id = v_org AND status = 'active';
    PERFORM pg_temp.api(v_full, v_org, v_team, a, pg_temp.pl(a));

    -- company-scoped: archived, other org's, nonexistent
    IF NOT pg_temp.org_scoped(a) THEN
      v_m1 := pg_temp.refusal(v_id || ' archived company', pg_temp.apisql(v_full, v_org, v_arch, a, '{}'::jsonb), '42501', 'company_not_in_org');
      v_m2 := pg_temp.refusal(v_id || ' other org team',   pg_temp.apisql(v_full, v_org, v_tb,   a, '{}'::jsonb), '42501', 'company_not_in_org');
      v_m3 := pg_temp.refusal(v_id || ' missing team',     pg_temp.apisql(v_full, v_org, gen_random_uuid()::text, a, '{}'::jsonb), '42501', 'company_not_in_org');
      IF v_m1 IS DISTINCT FROM v_m2 OR v_m2 IS DISTINCT FROM v_m3 THEN
        RAISE EXCEPTION '% FAIL: company refusals are distinguishable: "%" / "%" / "%"', v_id, v_m1, v_m2, v_m3;
      END IF;
      v_cases := v_cases + 3;
    END IF;
  END LOOP;
  IF v_cases < 7 * v_actions_seen THEN
    RAISE EXCEPTION 'R-7 FAIL: only % refusal cases over % actions', v_cases, v_actions_seen;
  END IF;
  INSERT INTO pg_temp.res VALUES ('R-7');
  RAISE NOTICE 'R-7 PASS (% actions, % refusal cases)', v_actions_seen, v_cases;
END $$;

-- =============================================================================
-- R-8: arity and shape
-- =============================================================================
DO $$
DECLARE
  v_org TEXT := pg_temp.fxv('org_a');
  v_t1  TEXT := pg_temp.fxv('teamA1');
  v_full TEXT := pg_temp.fxv('credA');
  a TEXT; v_p TEXT; n INTEGER := 0;
BEGIN
  FOREACH a IN ARRAY public.org_api_known_actions() LOOP
    IF pg_temp.org_scoped(a) THEN
      PERFORM pg_temp.refusal('R-8 ' || a || ' with team', pg_temp.apisql(v_full, v_org, v_t1, a, pg_temp.pl(a)), '22023', 'company_not_allowed');
      PERFORM pg_temp.api(v_full, v_org, NULL, a, pg_temp.pl(a));
    ELSE
      PERFORM pg_temp.refusal('R-8 ' || a || ' without team', pg_temp.apisql(v_full, v_org, NULL, a, pg_temp.pl(a)), '22023', 'company_required');
      PERFORM pg_temp.api(v_full, v_org, v_t1, a, pg_temp.pl(a));
    END IF;
    n := n + 1;
  END LOOP;
  IF n = 0 THEN RAISE EXCEPTION 'R-8 FAIL: no actions examined'; END IF;

  PERFORM pg_temp.refusal('R-8 NULL action', pg_temp.apisql(v_full, v_org, NULL, NULL, '{}'::jsonb), '22023', 'unknown_action');
  PERFORM pg_temp.refusal('R-8 bogus action', pg_temp.apisql(v_full, v_org, NULL, 'bogus', '{}'::jsonb), '22023', 'unknown_action');
  PERFORM pg_temp.refusal('R-8 bogus action with team', pg_temp.apisql(v_full, v_org, v_t1, 'bogus', '{}'::jsonb), '22023', 'unknown_action');
  PERFORM pg_temp.refusal('R-8 empty action', pg_temp.apisql(v_full, v_org, NULL, '', '{}'::jsonb), '22023', 'unknown_action');
  FOREACH v_p IN ARRAY ARRAY['[1]', '"s"', '1', 'null', 'true'] LOOP
    PERFORM pg_temp.refusal('R-8 payload ' || v_p,
      format('SELECT public.org_api(%L, %L, NULL, %L, %L::jsonb)', v_full, v_org, 'list_companies', v_p),
      '22023', 'invalid_payload%');
  END LOOP;
  -- controls: an object payload and a SQL NULL payload both work.
  PERFORM public.org_api(v_full, v_org, NULL, 'list_companies', '{}'::jsonb);
  PERFORM public.org_api(v_full, v_org, NULL, 'list_companies', NULL);
  -- malformed provision payloads
  PERFORM pg_temp.refusal('R-8 provision no external id',
    pg_temp.apisql(v_full, v_org, NULL, 'provision_company', '{"name":"x"}'::jsonb), '22023', 'invalid_payload%');
  PERFORM pg_temp.refusal('R-8 provision blank name',
    pg_temp.apisql(v_full, v_org, NULL, 'provision_company', '{"external_company_id":"r8","name":"  "}'::jsonb), '22023', 'invalid_payload%');
  -- Every non-string JSON element and every blank name is refused, never converted or dropped.
  FOREACH v_p IN ARRAY ARRAY['{"k":"v"}', '[]', '7', 'true', 'null', '" "', '""'] LOOP
    PERFORM pg_temp.refusal('R-8 provision workspace element ' || v_p,
      pg_temp.apisql(v_full, v_org, NULL, 'provision_company',
        jsonb_build_object('external_company_id', 'r8', 'name', 'n',
                           'default_workspaces', jsonb_build_array('ok', v_p::jsonb))),
      '22023', 'invalid_payload: default_workspaces');
  END LOOP;
  PERFORM pg_temp.refusal('R-8 provision workspace name over 100',
    pg_temp.apisql(v_full, v_org, NULL, 'provision_company', jsonb_build_object('external_company_id', 'r8', 'name', 'n', 'default_workspaces', jsonb_build_array(repeat('w', 101)))), '22023', 'invalid_payload: default_workspaces');
  PERFORM pg_temp.refusal('R-8 provision workspaces not array',
    pg_temp.apisql(v_full, v_org, NULL, 'provision_company', '{"external_company_id":"r8","name":"n","default_workspaces":"A"}'::jsonb), '22023', 'invalid_payload%');
  PERFORM pg_temp.api(v_full, v_org, NULL, 'provision_company', '{"external_company_id":"r8","name":"n"}'::jsonb);
  INSERT INTO pg_temp.res VALUES ('R-8');
  RAISE NOTICE 'R-8 PASS (% actions)', n;
END $$;

-- =============================================================================
-- R-9: ceiling
-- =============================================================================
DO $$
DECLARE
  v_org TEXT := pg_temp.fxv('org_c');
  v_cred TEXT := pg_temp.fxv('credC');
  v_r JSONB;
  v_teams INTEGER;
BEGIN
  PERFORM pg_temp.api(v_cred, v_org, NULL, 'provision_company', '{"external_company_id":"c1","name":"C1"}');
  PERFORM pg_temp.api(v_cred, v_org, NULL, 'provision_company', '{"external_company_id":"c2","name":"C2"}');
  PERFORM pg_temp.refusal('R-9 third company', pg_temp.apisql(v_cred, v_org, NULL, 'provision_company', '{"external_company_id":"c3","name":"C3"}'), '42501', 'company_ceiling_reached');
  SELECT count(*) INTO v_teams FROM public.teams WHERE provisioned_by_org_id = v_org;
  IF v_teams <> 2 OR (SELECT count(*) FROM public.organization_companies WHERE org_id = v_org) <> 2 THEN
    RAISE EXCEPTION 'R-9 FAIL: refused provisioning left rows behind (% teams)', v_teams;
  END IF;
  -- replay at the ceiling still succeeds
  v_r := pg_temp.api(v_cred, v_org, NULL, 'provision_company', '{"external_company_id":"c1","name":"C1"}');
  IF (v_r ->> 'created')::boolean IS NOT FALSE THEN
    RAISE EXCEPTION 'R-9 FAIL: replay at the ceiling did not return created=false: %', v_r;
  END IF;
  -- NULL ceiling: unlimited
  UPDATE public.organization_agreements SET company_ceiling = NULL WHERE org_id = v_org AND status = 'active';
  PERFORM pg_temp.api(v_cred, v_org, NULL, 'provision_company', '{"external_company_id":"c3","name":"C3"}');
  PERFORM pg_temp.api(v_cred, v_org, NULL, 'provision_company', '{"external_company_id":"c4","name":"C4"}');
  PERFORM pg_temp.api(v_cred, v_org, NULL, 'provision_company', '{"external_company_id":"c5","name":"C5"}');
  IF (SELECT count(*) FROM public.organization_companies WHERE org_id = v_org AND status = 'active') <> 5 THEN
    RAISE EXCEPTION 'R-9 FAIL: NULL ceiling did not allow 5 companies';
  END IF;
  -- ceiling 5 with 5 active: refused; archiving one frees a slot (archived companies do not count)
  UPDATE public.organization_agreements SET company_ceiling = 5 WHERE org_id = v_org AND status = 'active';
  PERFORM pg_temp.refusal('R-9 sixth company', pg_temp.apisql(v_cred, v_org, NULL, 'provision_company', '{"external_company_id":"c6","name":"C6"}'), '42501', 'company_ceiling_reached');
  v_r := pg_temp.api(v_cred, v_org, NULL, 'provision_company', '{"external_company_id":"c2","name":"C2"}');
  IF (v_r ->> 'created')::boolean IS NOT FALSE THEN
    RAISE EXCEPTION 'R-9 FAIL: replay at ceiling 5/5 did not return created=false';
  END IF;
  UPDATE public.organization_companies SET status = 'archived', archived_at = now() WHERE org_id = v_org AND external_company_id = 'c1';
  v_r := pg_temp.api(v_cred, v_org, NULL, 'provision_company', '{"external_company_id":"c6","name":"C6"}');
  IF (v_r ->> 'created')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'R-9 FAIL: an archived company still counted against the ceiling';
  END IF;
  INSERT INTO pg_temp.res VALUES ('R-9');
  RAISE NOTICE 'R-9 PASS';
END $$;

-- =============================================================================
-- R-10: archived replay
-- =============================================================================
DO $$
DECLARE
  v_org TEXT := pg_temp.fxv('org_a');
  v_cred TEXT := pg_temp.fxv('credA');
  v_r JSONB; v_before INTEGER;
BEGIN
  v_r := pg_temp.api(v_cred, v_org, NULL, 'provision_company', '{"external_company_id":"r10","name":"R10"}');
  v_r := pg_temp.api(v_cred, v_org, NULL, 'provision_company', '{"external_company_id":"r10","name":"R10"}');
  IF (v_r ->> 'created')::boolean IS NOT FALSE THEN
    RAISE EXCEPTION 'R-10 FAIL (control): replay of an active company was not created=false';
  END IF;
  UPDATE public.organization_companies SET status = 'archived', archived_at = now()
   WHERE org_id = v_org AND external_company_id = 'r10';
  SELECT count(*) INTO v_before FROM public.organization_companies WHERE org_id = v_org;
  PERFORM pg_temp.refusal('R-10 archived replay', pg_temp.apisql(v_cred, v_org, NULL, 'provision_company', '{"external_company_id":"r10","name":"R10"}'), '42501', 'company_archived');
  IF (SELECT count(*) FROM public.organization_companies WHERE org_id = v_org) <> v_before THEN
    RAISE EXCEPTION 'R-10 FAIL: archived replay changed the company count';
  END IF;
  INSERT INTO pg_temp.res VALUES ('R-10');
  RAISE NOTICE 'R-10 PASS';
END $$;

-- =============================================================================
-- R-11: audit
-- =============================================================================
DO $$
DECLARE
  v_org TEXT := pg_temp.fxv('org_a');
  v_t1  TEXT := pg_temp.fxv('teamA1');
  v_cred TEXT := pg_temp.fxv('credA');
  a TEXT; v_team TEXT; v_wrong TEXT; v_r JSONB;
  v_c0 INTEGER; v_c1 INTEGER;
  v_ev RECORD;
  v_good TEXT := 'v1:' || repeat('0123456789abcdef', 4);
  v_bad TEXT;
  n INTEGER := 0;
BEGIN
  FOREACH a IN ARRAY public.org_api_known_actions() LOOP
    v_team := CASE WHEN pg_temp.org_scoped(a) THEN NULL ELSE v_t1 END;
    SELECT count(*) INTO v_c0 FROM public.organization_audit_events WHERE org_id = v_org;
    v_r := pg_temp.api(v_cred, v_org, v_team, a, pg_temp.pl(a));
    SELECT count(*) INTO v_c1 FROM public.organization_audit_events WHERE org_id = v_org;
    IF v_c1 <> v_c0 + 1 THEN
      RAISE EXCEPTION 'R-11 FAIL: % added % audit rows, expected exactly 1', a, v_c1 - v_c0;
    END IF;
    SELECT e.* INTO v_ev FROM public.organization_audit_events e WHERE e.org_id = v_org ORDER BY e.id DESC LIMIT 1;
    IF v_ev.action <> a OR v_ev.result <> 'success' OR v_ev.credential_id IS DISTINCT FROM v_cred
       OR v_ev.on_behalf_of IS NOT NULL THEN
      RAISE EXCEPTION 'R-11 FAIL: audit row for % is wrong: %', a, to_jsonb(v_ev);
    END IF;
    IF a = 'provision_company' THEN
      IF v_ev.team_id IS NULL OR v_ev.team_id IS DISTINCT FROM v_r ->> 'team_id' THEN
        RAISE EXCEPTION 'R-11 FAIL: provision audit team_id % != new team %', v_ev.team_id, v_r ->> 'team_id';
      END IF;
    ELSIF v_ev.team_id IS DISTINCT FROM v_team THEN
      RAISE EXCEPTION 'R-11 FAIL: audit team_id % for % expected %', v_ev.team_id, a, v_team;
    END IF;

    -- refused: no row
    v_wrong := CASE WHEN pg_temp.needs_provision(a) THEN pg_temp.fxv('credA_read') ELSE pg_temp.fxv('credA_prov') END;
    SELECT count(*) INTO v_c0 FROM public.organization_audit_events WHERE org_id = v_org;
    PERFORM pg_temp.refusal('R-11 ' || a || ' refused', pg_temp.apisql(v_wrong, v_org, v_team, a, pg_temp.pl(a)), '42501', 'org_access_denied');
    SELECT count(*) INTO v_c1 FROM public.organization_audit_events WHERE org_id = v_org;
    IF v_c1 <> v_c0 THEN
      RAISE EXCEPTION 'R-11 FAIL: a refused % call left % audit rows', a, v_c1 - v_c0;
    END IF;
    n := n + 1;
  END LOOP;
  IF n = 0 THEN RAISE EXCEPTION 'R-11 FAIL: no actions examined'; END IF;

  -- on_behalf_of: stored verbatim when shaped, refused otherwise (each with a no-row check).
  v_r := pg_temp.api(v_cred, v_org, NULL, 'list_companies', jsonb_build_object('on_behalf_of', v_good));
  SELECT e.* INTO v_ev FROM public.organization_audit_events e WHERE e.org_id = v_org ORDER BY e.id DESC LIMIT 1;
  IF v_ev.on_behalf_of IS DISTINCT FROM v_good THEN
    RAISE EXCEPTION 'R-11 FAIL: on_behalf_of stored as % not verbatim', v_ev.on_behalf_of;
  END IF;
  v_r := pg_temp.api(v_cred, v_org, NULL, 'list_companies', jsonb_build_object('on_behalf_of', 'v123:' || repeat('a', 64)));
  FOREACH v_bad IN ARRAY ARRAY['alice@example.com', 'v1:' || repeat('a', 63), 'v1:' || repeat('A', 64),
                               'V1:' || repeat('a', 64), 'v1000:' || repeat('a', 64), 'v1:' || repeat('a', 65), ''] LOOP
    SELECT count(*) INTO v_c0 FROM public.organization_audit_events WHERE org_id = v_org;
    PERFORM pg_temp.refusal('R-11 on_behalf_of ' || v_bad,
      pg_temp.apisql(v_cred, v_org, NULL, 'list_companies', jsonb_build_object('on_behalf_of', v_bad)), '22023', 'invalid_payload%');
    SELECT count(*) INTO v_c1 FROM public.organization_audit_events WHERE org_id = v_org;
    IF v_c1 <> v_c0 THEN
      RAISE EXCEPTION 'R-11 FAIL: a refused on_behalf_of "%" left an audit row', v_bad;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.organization_audit_events WHERE org_id = v_org AND on_behalf_of = 'alice@example.com') THEN
    RAISE EXCEPTION 'R-11 FAIL: a raw email was stored';
  END IF;
  INSERT INTO pg_temp.res VALUES ('R-11');
  RAISE NOTICE 'R-11 PASS (% actions)', n;
END $$;

-- =============================================================================
-- R-12: projections
-- =============================================================================
DO $$
DECLARE
  v_org TEXT := pg_temp.fxv('org_a');
  v_t1  TEXT := pg_temp.fxv('teamA1');
  v_cred TEXT := pg_temp.fxv('credA');
  v_j JSONB; v_e JSONB; n INTEGER;
BEGIN
  v_j := pg_temp.api(v_cred, v_org, v_t1, 'list_company_members', '{}');
  n := 0;
  FOR v_e IN SELECT x FROM jsonb_array_elements(v_j -> 'members') x LOOP
    n := n + 1;
    IF pg_temp.keys(v_e) IS DISTINCT FROM ARRAY['joined_at', 'role', 'user_id'] THEN
      RAISE EXCEPTION 'R-12 FAIL: member keys are %', pg_temp.keys(v_e);
    END IF;
  END LOOP;
  IF n <> 2 THEN RAISE EXCEPTION 'R-12 FAIL (control): expected 2 members, saw %', n; END IF;

  v_j := pg_temp.api(v_cred, v_org, v_t1, 'list_skill_metadata', '{}');
  n := 0;
  FOR v_e IN SELECT x FROM jsonb_array_elements(v_j -> 'skills') x LOOP
    n := n + 1;
    IF pg_temp.keys(v_e) IS DISTINCT FROM ARRAY['approval_status', 'content_hash', 'deprecated', 'description', 'published_at', 'skill_id', 'version'] THEN
      RAISE EXCEPTION 'R-12 FAIL: skill keys are %', pg_temp.keys(v_e);
    END IF;
    IF v_e ? 'content' THEN RAISE EXCEPTION 'R-12 FAIL: skill row carries content'; END IF;
  END LOOP;
  IF n <> 4 THEN RAISE EXCEPTION 'R-12 FAIL (control): expected 4 skill rows, saw %', n; END IF;
  IF v_j::text LIKE '%SECRET-BODY%' THEN
    RAISE EXCEPTION 'R-12 FAIL: skill content text appears in the projection';
  END IF;

  v_j := pg_temp.api(v_cred, v_org, v_t1, 'list_company_workspaces', '{}');
  n := 0;
  FOR v_e IN SELECT x FROM jsonb_array_elements(v_j -> 'workspaces') x LOOP
    n := n + 1;
    IF pg_temp.keys(v_e) IS DISTINCT FROM ARRAY['name', 'workspace_id'] THEN
      RAISE EXCEPTION 'R-12 FAIL: workspace keys are %', pg_temp.keys(v_e);
    END IF;
  END LOOP;
  IF n <> 2 THEN RAISE EXCEPTION 'R-12 FAIL (control): expected 2 workspaces, saw %', n; END IF;

  v_j := pg_temp.api(v_cred, v_org, NULL, 'list_companies', '{}');
  n := 0;
  FOR v_e IN SELECT x FROM jsonb_array_elements(v_j -> 'companies') x LOOP
    n := n + 1;
    IF pg_temp.keys(v_e) IS DISTINCT FROM ARRAY['external_company_id', 'label', 'skill_namespace', 'status', 'team_id'] THEN
      RAISE EXCEPTION 'R-12 FAIL: company keys are %', pg_temp.keys(v_e);
    END IF;
  END LOOP;
  IF n < 3 THEN RAISE EXCEPTION 'R-12 FAIL (control): expected >= 3 companies, saw %', n; END IF;
  INSERT INTO pg_temp.res VALUES ('R-12');
  RAISE NOTICE 'R-12 PASS';
END $$;

-- =============================================================================
-- R-13: pending count
-- =============================================================================
DO $$
DECLARE
  v_org TEXT := pg_temp.fxv('org_a');
  v_cred TEXT := pg_temp.fxv('credA');
  v_1 INTEGER; v_2 INTEGER; v_3 INTEGER;
BEGIN
  v_1 := (pg_temp.api(v_cred, v_org, pg_temp.fxv('teamA1'), 'count_pending_submissions', '{}') ->> 'pending_submissions')::integer;
  v_2 := (pg_temp.api(v_cred, v_org, pg_temp.fxv('teamA2'), 'count_pending_submissions', '{}') ->> 'pending_submissions')::integer;
  IF v_1 <> 2 THEN
    RAISE EXCEPTION 'R-13 FAIL: teamA1 has 2 pending, 1 approved, 1 rejected; count returned %', v_1;
  END IF;
  IF v_2 <> 1 THEN
    RAISE EXCEPTION 'R-13 FAIL: teamA2 has 1 pending; count returned % (leak from teamA1?)', v_2;
  END IF;
  -- Control: approving one moves the count, so the number tracks status.
  UPDATE public.private_registry_skills SET approval_status = 'approved'
   WHERE team_id = pg_temp.fxv('teamA1') AND version = '2.0.0';
  v_3 := (pg_temp.api(v_cred, v_org, pg_temp.fxv('teamA1'), 'count_pending_submissions', '{}') ->> 'pending_submissions')::integer;
  IF v_3 <> 1 THEN
    RAISE EXCEPTION 'R-13 FAIL: after approving one of two pending, count is %', v_3;
  END IF;
  UPDATE public.private_registry_skills SET approval_status = 'pending'
   WHERE team_id = pg_temp.fxv('teamA1') AND version = '2.0.0';
  INSERT INTO pg_temp.res VALUES ('R-13');
  RAISE NOTICE 'R-13 PASS';
END $$;

-- =============================================================================
-- R-14: human path
-- =============================================================================
DO $$
DECLARE
  v_org  TEXT := pg_temp.fxv('org_a');
  v_orgb TEXT := pg_temp.fxv('org_b');
  v_t1   TEXT := pg_temp.fxv('teamA1');
  v_tb   TEXT := pg_temp.fxv('teamB1');
  v_arch TEXT := pg_temp.fxv('teamArch');
  v_owner TEXT := pg_temp.fxv('user_owner_a');
  v_fns TEXT[] := ARRAY['list_companies', 'list_company_members', 'list_company_workspaces',
                        'list_skill_metadata', 'count_pending_submissions', 'list_audit_events'];
  v_u TEXT; f TEXT; n INTEGER; v_calls INTEGER := 0; v_scoped BOOLEAN; v_id TEXT;
BEGIN
  FOREACH f IN ARRAY v_fns LOOP
    v_id := 'R-14 ' || f;
    v_scoped := f NOT IN ('list_companies', 'list_audit_events');
    -- allowed: owner and admin
    FOREACH v_u IN ARRAY ARRAY[v_owner, pg_temp.fxv('user_admin_a')] LOOP
      PERFORM pg_temp.as_user(v_u);
      EXECUTE pg_temp.hq(f, v_org, v_t1) INTO n;
      IF n < 1 THEN RAISE EXCEPTION '% FAIL: an org admin got % rows (expected data)', v_id, n; END IF;
      v_calls := v_calls + 1;
    END LOOP;
    -- denied: non-member, another org's owner, NULL uid
    FOREACH v_u IN ARRAY ARRAY[pg_temp.fxv('user_none'), pg_temp.fxv('user_owner_b'), '']  LOOP
      PERFORM pg_temp.as_user(v_u);
      PERFORM pg_temp.refusal(v_id || ' caller ' || COALESCE(NULLIF(v_u, ''), 'NULL'), pg_temp.hq(f, v_org, v_t1), '42501', 'org_access_denied');
    END LOOP;
    PERFORM pg_temp.as_user(v_owner);
    -- org suspended
    UPDATE public.organizations SET status = 'suspended' WHERE id = v_org;
    PERFORM pg_temp.refusal(v_id || ' org suspended', pg_temp.hq(f, v_org, v_t1), '42501', 'org_access_denied');
    UPDATE public.organizations SET status = 'active' WHERE id = v_org;
    EXECUTE pg_temp.hq(f, v_org, v_t1) INTO n;
    -- agreement ended
    UPDATE public.organization_agreements SET status = 'ended' WHERE org_id = v_org AND status = 'active';
    PERFORM pg_temp.refusal(v_id || ' agreement ended', pg_temp.hq(f, v_org, v_t1), '42501', 'org_access_denied');
    UPDATE public.organization_agreements SET status = 'active' WHERE org_id = v_org AND status = 'ended';
    EXECUTE pg_temp.hq(f, v_org, v_t1) INTO n;
    -- agreement lapsed
    UPDATE public.organization_agreements SET starts_at = now() - interval '2 days', ends_at = now() - interval '1 day'
     WHERE org_id = v_org AND status = 'active';
    PERFORM pg_temp.refusal(v_id || ' agreement lapsed', pg_temp.hq(f, v_org, v_t1), '42501', 'org_access_denied');
    UPDATE public.organization_agreements SET ends_at = NULL WHERE org_id = v_org AND status = 'active';
    EXECUTE pg_temp.hq(f, v_org, v_t1) INTO n;

    IF v_scoped THEN
      PERFORM pg_temp.refusal(v_id || ' archived company', pg_temp.hq(f, v_org, v_arch), '42501', 'company_not_in_org');
      PERFORM pg_temp.refusal(v_id || ' other org team',  pg_temp.hq(f, v_org, v_tb),   '42501', 'company_not_in_org');
      PERFORM pg_temp.refusal(v_id || ' missing team',    pg_temp.hq(f, v_org, gen_random_uuid()::text), '42501', 'company_not_in_org');
      PERFORM pg_temp.refusal(v_id || ' NULL team',       pg_temp.hq(f, v_org, NULL), '22023', 'company_required');
      -- pair mismatch: org b's own owner naming org a's team
      PERFORM pg_temp.as_user(pg_temp.fxv('user_owner_b'));
      PERFORM pg_temp.refusal(v_id || ' own org + foreign team', pg_temp.hq(f, v_orgb, v_t1), '42501', 'company_not_in_org');
      EXECUTE pg_temp.hq(f, v_orgb, v_tb) INTO n;   -- control: same caller, own team
      PERFORM pg_temp.as_user(v_owner);
    END IF;
  END LOOP;
  PERFORM pg_temp.as_user('');
  INSERT INTO pg_temp.res VALUES ('R-14');
  RAISE NOTICE 'R-14 PASS (% functions, % allowed calls)', cardinality(v_fns), v_calls;
END $$;

-- R-14 (roles): the grants hold under a real SET ROLE, not only in the catalog.
DO $$
DECLARE
  v_org TEXT := pg_temp.fxv('org_a');
  v_owner TEXT := pg_temp.fxv('user_owner_a');
  v_sql TEXT := format('SELECT count(*) FROM public.org_admin_list_companies(%L)', v_org);
  v_n INTEGER; v_state TEXT; v_msg TEXT;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', v_owner, true);
  SET LOCAL ROLE authenticated;
  EXECUTE v_sql INTO v_n;
  RESET ROLE;
  IF v_n < 1 THEN RAISE EXCEPTION 'R-14 FAIL (roles): authenticated org admin saw % companies', v_n; END IF;

  SET LOCAL ROLE anon;
  BEGIN
    EXECUTE v_sql INTO v_n;
  EXCEPTION WHEN OTHERS THEN
    v_state := SQLSTATE; v_msg := SQLERRM;
  END;
  RESET ROLE;
  IF v_state IS DISTINCT FROM '42501' OR v_msg NOT LIKE 'permission denied for function org_admin_list_companies%' THEN
    RAISE EXCEPTION 'R-14 FAIL (roles): anon call got % "%"', COALESCE(v_state, '<no error>'), v_msg;
  END IF;

  -- authenticated, but not an admin of the org: the function's own check refuses.
  PERFORM set_config('request.jwt.claim.sub', pg_temp.fxv('user_none'), true);
  SET LOCAL ROLE authenticated;
  v_state := NULL;
  BEGIN
    EXECUTE v_sql INTO v_n;
  EXCEPTION WHEN OTHERS THEN
    v_state := SQLSTATE; v_msg := SQLERRM;
  END;
  RESET ROLE;
  IF v_state IS DISTINCT FROM '42501' OR v_msg <> 'org_access_denied' THEN
    RAISE EXCEPTION 'R-14 FAIL (roles): non-member authenticated call got % "%"', COALESCE(v_state, '<no error>'), v_msg;
  END IF;
  PERFORM pg_temp.as_user('');
  INSERT INTO pg_temp.res VALUES ('R-14r');
  RAISE NOTICE 'R-14 (roles) PASS';
END $$;

-- =============================================================================
-- R-15: audit events listing
-- =============================================================================
DO $$
DECLARE
  v_org TEXT := pg_temp.fxv('org_e');
  v_cred TEXT := pg_temp.fxv('credE');
  v_owner TEXT := pg_temp.fxv('user_owner_e');
  v_obo TEXT := 'v1:' || repeat('ab', 32);
  v_expect BIGINT[]; v_got BIGINT[] := '{}';
  v_ts TIMESTAMPTZ := NULL; v_id BIGINT := NULL;
  r RECORD; v_page INTEGER := 0; v_n INTEGER; v_pages INTEGER[] := '{}';
  v_distinct_tied INTEGER;
BEGIN
  INSERT INTO public.organization_audit_events (org_id, credential_id, action, result, on_behalf_of, created_at)
  VALUES (v_org, v_cred, 'old', 'success', v_obo, now() - interval '2 hours');
  INSERT INTO public.organization_audit_events (org_id, credential_id, action, result, on_behalf_of, created_at)
  SELECT v_org, v_cred, 'tie-' || g, 'success', v_obo, now() FROM generate_series(1, 5) AS g;
  INSERT INTO public.organization_audit_events (org_id, credential_id, action, result, on_behalf_of, created_at)
  VALUES (v_org, v_cred, 'newest', 'success', v_obo, now() + interval '1 hour');

  SELECT count(DISTINCT created_at) INTO v_distinct_tied FROM public.organization_audit_events
   WHERE org_id = v_org AND action LIKE 'tie-%';
  IF v_distinct_tied <> 1 THEN
    RAISE EXCEPTION 'R-15 FAIL (fixture): the 5 tied rows have % distinct created_at values, expected 1', v_distinct_tied;
  END IF;
  SELECT array_agg(e.id ORDER BY e.created_at DESC, e.id DESC) INTO v_expect
    FROM public.organization_audit_events e WHERE e.org_id = v_org;
  IF cardinality(v_expect) <> 7 THEN
    RAISE EXCEPTION 'R-15 FAIL (fixture): expected 7 rows, found %', cardinality(v_expect);
  END IF;

  PERFORM pg_temp.as_user(v_owner);
  LOOP
    v_page := v_page + 1;
    IF v_page > 10 THEN RAISE EXCEPTION 'R-15 FAIL: paging did not terminate'; END IF;
    v_n := 0;
    FOR r IN SELECT * FROM public.org_admin_list_audit_events(v_org, 2, v_ts, v_id) LOOP
      v_n := v_n + 1;
      v_got := v_got || r.id;
      v_ts := r.created_at;
      v_id := r.id;
      IF pg_temp.keys(to_jsonb(r)) IS DISTINCT FROM ARRAY['action', 'company_label', 'created_at', 'id', 'result'] THEN
        RAISE EXCEPTION 'R-15 FAIL: result columns are %', pg_temp.keys(to_jsonb(r));
      END IF;
      IF to_jsonb(r)::text LIKE '%' || v_cred || '%' OR to_jsonb(r)::text LIKE '%v1:%' THEN
        RAISE EXCEPTION 'R-15 FAIL: credential id or on_behalf_of appears in the row %', to_jsonb(r);
      END IF;
    END LOOP;
    EXIT WHEN v_n = 0;
    v_pages := v_pages || v_n;
  END LOOP;
  IF v_got IS DISTINCT FROM v_expect THEN
    RAISE EXCEPTION 'R-15 FAIL: paged ids % differ from newest-first order %', v_got, v_expect;
  END IF;
  IF v_pages IS DISTINCT FROM ARRAY[2, 2, 2, 1] THEN
    RAISE EXCEPTION 'R-15 FAIL: page sizes were %, expected {2,2,2,1}', v_pages;
  END IF;
  IF (SELECT e.action FROM public.organization_audit_events e WHERE e.id = v_expect[1]) <> 'newest'
     OR (SELECT e.action FROM public.organization_audit_events e WHERE e.id = v_expect[7]) <> 'old' THEN
    RAISE EXCEPTION 'R-15 FAIL (fixture): expected order is not newest..old';
  END IF;

  -- bad cursors and limits (each paired with the good calls above and below)
  PERFORM pg_temp.refusal('R-15 half cursor (ts only)',
    format('SELECT * FROM public.org_admin_list_audit_events(%L, 2, now(), NULL)', v_org), '22023', 'invalid_payload%');
  PERFORM pg_temp.refusal('R-15 half cursor (id only)',
    format('SELECT * FROM public.org_admin_list_audit_events(%L, 2, NULL, 1)', v_org), '22023', 'invalid_payload%');
  PERFORM pg_temp.refusal('R-15 limit 0',
    format('SELECT * FROM public.org_admin_list_audit_events(%L, 0, NULL, NULL)', v_org), '22023', 'invalid_payload%');
  PERFORM pg_temp.refusal('R-15 limit 201',
    format('SELECT * FROM public.org_admin_list_audit_events(%L, 201, NULL, NULL)', v_org), '22023', 'invalid_payload%');
  PERFORM pg_temp.refusal('R-15 limit -1',
    format('SELECT * FROM public.org_admin_list_audit_events(%L, -1, NULL, NULL)', v_org), '22023', 'invalid_payload%');
  PERFORM pg_temp.refusal('R-15 limit NULL',
    format('SELECT * FROM public.org_admin_list_audit_events(%L, NULL, NULL, NULL)', v_org), '22023', 'invalid_payload%');
  IF (SELECT count(*) FROM public.org_admin_list_audit_events(v_org, 1, NULL, NULL)) <> 1
     OR (SELECT count(*) FROM public.org_admin_list_audit_events(v_org, 200, NULL, NULL)) <> 7 THEN
    RAISE EXCEPTION 'R-15 FAIL: limit 1 / limit 200 did not return 1 / 7 rows';
  END IF;
  -- Another org's rows never appear.
  IF EXISTS (SELECT 1 FROM public.org_admin_list_audit_events(v_org, 200, NULL, NULL) x
              JOIN public.organization_audit_events e ON e.id = x.id WHERE e.org_id <> v_org) THEN
    RAISE EXCEPTION 'R-15 FAIL: another org''s audit rows were listed';
  END IF;
  PERFORM pg_temp.as_user('');
  INSERT INTO pg_temp.res VALUES ('R-15');
  RAISE NOTICE 'R-15 PASS (7 rows over pages %)', v_pages;
END $$;

-- =============================================================================
-- Summary: congratulates only if every block above recorded itself.
-- =============================================================================
DO $$
DECLARE
  v_missing TEXT[];
BEGIN
  SELECT array_agg(i) INTO v_missing
    FROM unnest(ARRAY['R-1', 'R-2', 'R-3', 'R-4', 'R-5', 'R-6', 'R-7', 'R-8', 'R-9', 'R-10',
                      'R-11', 'R-12', 'R-13', 'R-14', 'R-14r', 'R-15']) AS i
   WHERE NOT EXISTS (SELECT 1 FROM pg_temp.res r WHERE r.id = i);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'SUMMARY REFUSED: blocks that did not record a pass: %', v_missing;
  END IF;
  RAISE NOTICE 'All organizations Wave 1a RPC tests passed (% blocks)', (SELECT count(*) FROM pg_temp.res);
END $$;

ROLLBACK;
