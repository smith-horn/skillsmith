-- SMI-6636 Wave 1a: tests for migration 20261219000000_organizations_wave1a_owner_protocol.sql
--
-- Assertions (one DO block per id):
--   P-1   team_members_one_owner_per_team: second owner row refused (23505); zero owners allowed;
--         one owner per team across teams
--   P-2   first acceptance into an ownerless active org company becomes its owner; later acceptances
--         keep their invited role; returned role, stored role and audit role agree
--   P-3   acceptance into an archived org company: 42501 'company archived', nothing written
--   P-4   transfer via org_api (transfer_company_owner): outcome, audit row, no-ops, refusals
--   P-5   transfer via org_admin_transfer_company_owner: both org roles, audit row, refusals
--   P-6   remove_team_member on an org company: the owner cannot be removed; a plain member can
--   P-7   catalog: grants on the new functions
--
-- Runner (-i is required, or stdin never reaches psql and the run prints nothing):
--   docker exec -i supabase_db_app psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < supabase/tests/migrations/20261219000000_organizations_wave1a_owner_protocol.test.sql
--
-- One transaction, rolled back at the end, so the local DB is unchanged. Every refusal is asserted on
-- SQLSTATE AND message through pg_temp.refusal(), which also fails when NO error is raised. Each block
-- records its id in pg_temp.res only on its success path; the summary refuses unless all are present.
-- NOT covered here: two-session races (written separately).

\set ON_ERROR_STOP on
\set QUIET on
SET client_min_messages = 'notice';

BEGIN;

CREATE TEMP TABLE fx (k TEXT PRIMARY KEY, v TEXT);
CREATE TEMP TABLE res (id TEXT PRIMARY KEY);

CREATE FUNCTION pg_temp.fxv(p_k TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_v TEXT;
BEGIN
  SELECT x.v INTO v_v FROM pg_temp.fx x WHERE x.k = p_k;
  IF NOT FOUND THEN RAISE EXCEPTION 'fixture % missing', p_k; END IF;
  RETURN v_v;
END $$;

-- Runs p_sql; fails unless it raises exactly p_state with message p_msg (a trailing % means prefix).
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

CREATE FUNCTION pg_temp.as_user(p_uid TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_uid, ''), true);
END $$;

-- A user; the profiles row (and its email) comes from the auth.users trigger.
CREATE FUNCTION pg_temp.mkuser(p_label TEXT) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE v_u UUID := gen_random_uuid();
BEGIN
  INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data)
  VALUES (v_u, 'op-' || p_label || '@example.com', '{"provider":"email"}'::jsonb, '{}'::jsonb);
  INSERT INTO pg_temp.fx VALUES ('user_' || p_label, v_u::text);
  RETURN v_u;
END $$;

-- An org with an owner, an admin and one active agreement.
CREATE FUNCTION pg_temp.mkorg(p_label TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_org   TEXT;
  v_owner UUID := pg_temp.mkuser('owner_' || p_label);
  v_admin UUID := pg_temp.mkuser('admin_' || p_label);
BEGIN
  INSERT INTO public.organizations (name, slug) VALUES ('OP ' || p_label, 'op-test-' || p_label)
  RETURNING id INTO v_org;
  INSERT INTO public.organization_members (org_id, user_id, role) VALUES (v_org, v_owner, 'org_owner');
  INSERT INTO public.organization_members (org_id, user_id, role) VALUES (v_org, v_admin, 'org_admin');
  INSERT INTO public.organization_agreements (org_id, tier, status, company_ceiling)
  VALUES (v_org, 'enterprise', 'active', NULL);
  INSERT INTO pg_temp.fx VALUES ('org_' || p_label, v_org);
  RETURN v_org;
END $$;

CREATE FUNCTION pg_temp.credfor(p_org TEXT, p_scopes TEXT[]) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_id TEXT;
BEGIN
  SELECT c.credential_id INTO v_id FROM public.org_issue_credential(p_org, p_scopes, NULL, NULL) c;
  RETURN v_id;
END $$;

CREATE FUNCTION pg_temp.apisql(p_cred TEXT, p_org TEXT, p_team TEXT, p_action TEXT, p_payload JSONB)
RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('SELECT public.org_api(%L, %L, %L, %L, %L::jsonb)', p_cred, p_org, p_team, p_action, p_payload::text)
$$;

CREATE FUNCTION pg_temp.tr_api(p_team TEXT, p_uid TEXT) RETURNS JSONB LANGUAGE plpgsql AS $$
BEGIN
  RETURN public.org_api(pg_temp.fxv('cred'), pg_temp.fxv('org_pa'), p_team, 'transfer_company_owner',
                        jsonb_build_object('new_owner_user_id', p_uid));
END $$;

CREATE FUNCTION pg_temp.trapi_sql(p_team TEXT, p_payload JSONB) RETURNS TEXT LANGUAGE sql AS $$
  SELECT pg_temp.apisql(pg_temp.fxv('cred'), pg_temp.fxv('org_pa'), p_team, 'transfer_company_owner', p_payload)
$$;

CREATE FUNCTION pg_temp.tradm_sql(p_org TEXT, p_team TEXT, p_uid TEXT) RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('SELECT public.org_admin_transfer_company_owner(%L, %L, %L::uuid)', p_org, p_team, p_uid)
$$;

-- An ownerless active org company of org pa, provisioned through org_api.
CREATE FUNCTION pg_temp.mkco(p_label TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_r JSONB;
BEGIN
  v_r := public.org_api(pg_temp.fxv('cred'), pg_temp.fxv('org_pa'), NULL, 'provision_company',
           jsonb_build_object('external_company_id', 'op-' || p_label, 'name', 'OP Co ' || p_label));
  INSERT INTO pg_temp.fx VALUES ('team_' || p_label, v_r ->> 'team_id');
  RETURN v_r ->> 'team_id';
END $$;

-- A user with a pending invitation (stored in fx) into p_team with p_role. Returns the token.
CREATE FUNCTION pg_temp.mkinv(p_team TEXT, p_label TEXT, p_role TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_tok TEXT := 'op-' || p_label || '-' || md5(p_label || gen_random_uuid()::text);
  v_id  TEXT;
BEGIN
  PERFORM pg_temp.mkuser(p_label);
  INSERT INTO public.team_invitations (team_id, invited_email, role, token, invited_by, status, expires_at)
  VALUES (p_team, 'op-' || p_label || '@example.com', p_role, v_tok,
          pg_temp.fxv('user_owner_pa')::uuid, 'pending', now() + INTERVAL '2 days')
  RETURNING id INTO v_id;
  INSERT INTO pg_temp.fx VALUES ('tok_' || p_label, v_tok), ('inv_' || p_label, v_id);
  RETURN v_tok;
END $$;

CREATE FUNCTION pg_temp.accsql(p_label TEXT) RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('SELECT public.accept_team_invitation(%L)', pg_temp.fxv('tok_' || p_label))
$$;

CREATE FUNCTION pg_temp.accept(p_label TEXT) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE v_ret JSONB;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.fxv('user_' || p_label));
  v_ret := public.accept_team_invitation(pg_temp.fxv('tok_' || p_label));
  PERFORM pg_temp.as_user('');
  RETURN v_ret;
END $$;

-- Invite + accept in one step. Returns the accept result.
CREATE FUNCTION pg_temp.joinco(p_team TEXT, p_label TEXT, p_role TEXT) RETURNS JSONB LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.mkinv(p_team, p_label, p_role);
  RETURN pg_temp.accept(p_label);
END $$;

-- A company with owner (user 'o_<label>'), a plain member ('x_<label>') and an admin ('a_<label>').
CREATE FUNCTION pg_temp.mkco_full(p_label TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_t TEXT := pg_temp.mkco(p_label);
BEGIN
  PERFORM pg_temp.joinco(v_t, 'o_' || p_label, 'member');
  PERFORM pg_temp.joinco(v_t, 'x_' || p_label, 'member');
  PERFORM pg_temp.joinco(v_t, 'a_' || p_label, 'admin');
  RETURN v_t;
END $$;

CREATE FUNCTION pg_temp.rl(p_team TEXT, p_uid TEXT) RETURNS TEXT LANGUAGE sql AS $$
  SELECT role FROM public.team_members WHERE team_id = p_team AND user_id = p_uid::uuid
$$;

CREATE FUNCTION pg_temp.nowner(p_team TEXT) RETURNS INTEGER LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.team_members WHERE team_id = p_team AND role = 'owner'
$$;

CREATE FUNCTION pg_temp.nmem(p_team TEXT) RETURNS INTEGER LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.team_members WHERE team_id = p_team
$$;

CREATE FUNCTION pg_temp.audit_n(p_team TEXT) RETURNS INTEGER LANGUAGE sql AS $$
  SELECT count(*)::int FROM public.organization_audit_events
   WHERE team_id = p_team AND action = 'transfer_company_owner'
$$;

-- =============================================================================
-- Fixtures: org pa (the main org), org pb (another org), each with one company of its own
-- =============================================================================
DO $$
DECLARE v_a TEXT; v_b TEXT; v_r JSONB;
BEGIN
  v_a := pg_temp.mkorg('pa');
  v_b := pg_temp.mkorg('pb');
  INSERT INTO pg_temp.fx VALUES ('cred',    pg_temp.credfor(v_a, ARRAY['org:read', 'org:provision']));
  INSERT INTO pg_temp.fx VALUES ('cred_ro', pg_temp.credfor(v_a, ARRAY['org:read']));
  INSERT INTO pg_temp.fx VALUES ('cred_b',  pg_temp.credfor(v_b, ARRAY['org:read', 'org:provision']));
  v_r := public.org_api(pg_temp.fxv('cred_b'), v_b, NULL, 'provision_company',
           jsonb_build_object('external_company_id', 'op-b', 'name', 'OP Co B'));
  INSERT INTO pg_temp.fx VALUES ('team_b', v_r ->> 'team_id');
  RAISE NOTICE 'setup OK';
END $$;

-- =============================================================================
-- P-1: the one-owner index
-- =============================================================================
DO $$
DECLARE
  v_t1 TEXT; v_t2 TEXT; v_o1 UUID; v_o2 UUID; v_u UUID; v_co TEXT; v_u2 UUID;
  c_idx CONSTANT TEXT := 'duplicate key value violates unique constraint "team_members_one_owner_per_team"%';
BEGIN
  v_o1 := pg_temp.mkuser('p1_o1'); v_o2 := pg_temp.mkuser('p1_o2'); v_u := pg_temp.mkuser('p1_u');
  INSERT INTO public.teams (name, owner_id) VALUES ('P1 Team 1', v_o1) RETURNING id INTO v_t1;
  INSERT INTO public.teams (name, owner_id) VALUES ('P1 Team 2', v_o2) RETURNING id INTO v_t2;
  -- two teams may each have one owner (both inserts succeed)
  INSERT INTO public.team_members (team_id, user_id, role, joined_at) VALUES (v_t1, v_o1, 'owner', now());
  INSERT INTO public.team_members (team_id, user_id, role, joined_at) VALUES (v_t2, v_o2, 'owner', now());
  IF pg_temp.nowner(v_t1) <> 1 OR pg_temp.nowner(v_t2) <> 1 THEN
    RAISE EXCEPTION 'P-1 FAIL: each team should have exactly one owner row';
  END IF;
  -- a second owner row on a team that has one is refused
  PERFORM pg_temp.refusal('P-1 second owner',
    format('INSERT INTO public.team_members (team_id, user_id, role, joined_at) VALUES (%L, %L, ''owner'', now())', v_t1, v_u),
    '23505', c_idx);
  IF pg_temp.nowner(v_t1) <> 1 OR pg_temp.rl(v_t1, v_u::text) IS NOT NULL THEN
    RAISE EXCEPTION 'P-1 FAIL: refused insert left a row';
  END IF;
  -- positive control: the same user as a non-owner row succeeds (the index is partial on role)
  INSERT INTO public.team_members (team_id, user_id, role, joined_at) VALUES (v_t1, v_u, 'admin', now());
  IF pg_temp.rl(v_t1, v_u::text) <> 'admin' THEN RAISE EXCEPTION 'P-1 FAIL: control admin row missing'; END IF;
  -- changing that row to owner is refused too (UPDATE path)
  PERFORM pg_temp.refusal('P-1 update to owner',
    format('UPDATE public.team_members SET role = ''owner'' WHERE team_id = %L AND user_id = %L', v_t1, v_u),
    '23505', c_idx);
  -- a freshly provisioned org company has zero owner rows; inserting one succeeds
  v_co := pg_temp.mkco('p1co');
  IF pg_temp.nowner(v_co) <> 0 THEN RAISE EXCEPTION 'P-1 FAIL: provisioned company has % owner rows', pg_temp.nowner(v_co); END IF;
  v_u2 := pg_temp.mkuser('p1_u2');
  INSERT INTO public.team_members (team_id, user_id, role, joined_at) VALUES (v_co, v_u2, 'owner', now());
  IF pg_temp.nowner(v_co) <> 1 THEN RAISE EXCEPTION 'P-1 FAIL: owner insert into ownerless company did not land'; END IF;
  INSERT INTO pg_temp.res VALUES ('P-1');
  RAISE NOTICE 'P-1 PASS';
END $$;

-- =============================================================================
-- P-2: first acceptance becomes the owner
-- =============================================================================
DO $$
DECLARE
  v_t TEXT; v_ret JSONB; v_inv TEXT; v_a RECORD; v_first TEXT; v_t2 TEXT; v_i RECORD;
BEGIN
  FOREACH v_first IN ARRAY ARRAY['member', 'admin'] LOOP
    v_t := pg_temp.mkco('p2_' || v_first);
    IF pg_temp.nowner(v_t) <> 0 THEN RAISE EXCEPTION 'P-2 FAIL: control: company not ownerless'; END IF;
    PERFORM pg_temp.mkinv(v_t, 'p2f_' || v_first, v_first);
    v_ret := pg_temp.accept('p2f_' || v_first);
    IF v_ret ->> 'role' <> 'owner' OR v_ret ->> 'team_id' <> v_t THEN
      RAISE EXCEPTION 'P-2 FAIL: first % acceptance returned %', v_first, v_ret;
    END IF;
    IF pg_temp.rl(v_t, pg_temp.fxv('user_p2f_' || v_first)) <> 'owner' OR pg_temp.nowner(v_t) <> 1 THEN
      RAISE EXCEPTION 'P-2 FAIL: first % acceptance stored role % (owners %)', v_first,
        pg_temp.rl(v_t, pg_temp.fxv('user_p2f_' || v_first)), pg_temp.nowner(v_t);
    END IF;
    v_inv := pg_temp.fxv('inv_p2f_' || v_first);
    SELECT * INTO v_a FROM public.audit_logs
     WHERE event_type = 'team_invitation:accepted' AND resource = 'team_invitations/' || v_inv;
    IF NOT FOUND OR v_a.metadata <> jsonb_build_object('team_id', v_t, 'role', 'owner') THEN
      RAISE EXCEPTION 'P-2 FAIL: first % audit row %', v_first, to_jsonb(v_a);
    END IF;
    SELECT * INTO v_i FROM public.team_invitations WHERE id = v_inv;
    IF v_i.status <> 'accepted' THEN RAISE EXCEPTION 'P-2 FAIL: invitation not accepted'; END IF;

    -- a second invitee keeps the invited role: admin
    PERFORM pg_temp.mkinv(v_t, 'p2s_' || v_first, 'admin');
    v_ret := pg_temp.accept('p2s_' || v_first);
    IF v_ret ->> 'role' <> 'admin' OR pg_temp.rl(v_t, pg_temp.fxv('user_p2s_' || v_first)) <> 'admin' THEN
      RAISE EXCEPTION 'P-2 FAIL: second acceptance returned % stored %', v_ret,
        pg_temp.rl(v_t, pg_temp.fxv('user_p2s_' || v_first));
    END IF;
    SELECT * INTO v_a FROM public.audit_logs
     WHERE event_type = 'team_invitation:accepted' AND resource = 'team_invitations/' || pg_temp.fxv('inv_p2s_' || v_first);
    IF v_a.metadata <> jsonb_build_object('team_id', v_t, 'role', 'admin') THEN
      RAISE EXCEPTION 'P-2 FAIL: second audit row %', to_jsonb(v_a);
    END IF;
    -- and a third, plain member keeps member
    PERFORM pg_temp.mkinv(v_t, 'p2t_' || v_first, 'member');
    v_ret := pg_temp.accept('p2t_' || v_first);
    IF v_ret ->> 'role' <> 'member' OR pg_temp.nowner(v_t) <> 1 OR pg_temp.nmem(v_t) <> 3 THEN
      RAISE EXCEPTION 'P-2 FAIL: third acceptance returned % (owners %, members %)', v_ret, pg_temp.nowner(v_t), pg_temp.nmem(v_t);
    END IF;
  END LOOP;
  INSERT INTO pg_temp.res VALUES ('P-2');
  RAISE NOTICE 'P-2 PASS';
END $$;

-- =============================================================================
-- P-3: archived company refuses acceptance
-- =============================================================================
DO $$
DECLARE v_t TEXT; v_n INTEGER; v_audit BIGINT; v_ret JSONB;
BEGIN
  v_t := pg_temp.mkco('p3');
  PERFORM pg_temp.mkinv(v_t, 'p3_u', 'member');
  UPDATE public.organization_companies SET status = 'archived', archived_at = now() WHERE team_id = v_t;
  IF (SELECT status FROM public.organization_companies WHERE team_id = v_t) <> 'archived' THEN
    RAISE EXCEPTION 'P-3 FAIL: control: company not archived';
  END IF;
  v_n := pg_temp.nmem(v_t);
  v_audit := (SELECT count(*) FROM public.audit_logs WHERE event_type = 'team_invitation:accepted');
  PERFORM pg_temp.as_user(pg_temp.fxv('user_p3_u'));
  PERFORM pg_temp.refusal('P-3 archived', pg_temp.accsql('p3_u'), '42501', 'company archived');
  PERFORM pg_temp.as_user('');
  IF pg_temp.nmem(v_t) <> v_n OR pg_temp.rl(v_t, pg_temp.fxv('user_p3_u')) IS NOT NULL THEN
    RAISE EXCEPTION 'P-3 FAIL: refused acceptance wrote a member row';
  END IF;
  IF (SELECT status FROM public.team_invitations WHERE id = pg_temp.fxv('inv_p3_u')) <> 'pending' THEN
    RAISE EXCEPTION 'P-3 FAIL: invitation no longer pending';
  END IF;
  IF (SELECT count(*) FROM public.audit_logs WHERE event_type = 'team_invitation:accepted') <> v_audit THEN
    RAISE EXCEPTION 'P-3 FAIL: refusal wrote an audit row';
  END IF;
  -- positive control: the very same invitation succeeds once the company is active again
  UPDATE public.organization_companies SET status = 'active', archived_at = NULL WHERE team_id = v_t;
  v_ret := pg_temp.accept('p3_u');
  IF v_ret ->> 'role' <> 'owner' OR pg_temp.nmem(v_t) <> v_n + 1
     OR (SELECT status FROM public.team_invitations WHERE id = pg_temp.fxv('inv_p3_u')) <> 'accepted' THEN
    RAISE EXCEPTION 'P-3 FAIL: control acceptance into the re-activated company: %', v_ret;
  END IF;
  INSERT INTO pg_temp.res VALUES ('P-3');
  RAISE NOTICE 'P-3 PASS';
END $$;

-- =============================================================================
-- P-4: transfer through org_api
-- =============================================================================
DO $$
DECLARE
  v_t TEXT; v_o TEXT; v_x TEXT; v_r JSONB; v_ev RECORD; v_n INTEGER; v_arch TEXT; v_t2 TEXT; v_m TEXT; v_s TEXT; v_bm TEXT;
  c_nm CONSTANT TEXT := 'invalid_payload: new_owner_user_id is not a member of the company';
  c_pl CONSTANT TEXT := 'invalid_payload: new_owner_user_id';
BEGIN
  v_t := pg_temp.mkco_full('p4');
  v_o := pg_temp.fxv('user_o_p4'); v_x := pg_temp.fxv('user_x_p4');
  IF pg_temp.rl(v_t, v_o) <> 'owner' OR pg_temp.rl(v_t, v_x) <> 'member' THEN
    RAISE EXCEPTION 'P-4 FAIL: fixture roles (o=%, x=%)', pg_temp.rl(v_t, v_o), pg_temp.rl(v_t, v_x);
  END IF;
  v_n := pg_temp.audit_n(v_t);
  IF v_n <> 0 THEN RAISE EXCEPTION 'P-4 FAIL: control: audit rows before transfer: %', v_n; END IF;

  -- refusals first, with no change and no audit row (the success below is their positive control)
  v_s := pg_temp.mkuser('p4_stranger')::text;
  v_bm := pg_temp.mkuser('p4_bmember')::text;
  INSERT INTO public.team_members (team_id, user_id, role, joined_at) VALUES (pg_temp.fxv('team_b'), v_bm::uuid, 'member', now());
  PERFORM pg_temp.refusal('P-4 stranger', pg_temp.trapi_sql(v_t, jsonb_build_object('new_owner_user_id', v_s)), '22023', c_nm);
  PERFORM pg_temp.refusal('P-4 member of other company', pg_temp.trapi_sql(v_t, jsonb_build_object('new_owner_user_id', v_bm)), '22023', c_nm);
  PERFORM pg_temp.refusal('P-4 missing field', pg_temp.trapi_sql(v_t, '{}'::jsonb), '22023', c_pl);
  PERFORM pg_temp.refusal('P-4 non-string', pg_temp.trapi_sql(v_t, '{"new_owner_user_id": 5}'::jsonb), '22023', c_pl);
  PERFORM pg_temp.refusal('P-4 null value', pg_temp.trapi_sql(v_t, '{"new_owner_user_id": null}'::jsonb), '22023', c_pl);
  PERFORM pg_temp.refusal('P-4 non-uuid', pg_temp.trapi_sql(v_t, '{"new_owner_user_id": "not-a-uuid"}'::jsonb), '22023', c_pl);
  PERFORM pg_temp.refusal('P-4 read-only credential',
    pg_temp.apisql(pg_temp.fxv('cred_ro'), pg_temp.fxv('org_pa'), v_t, 'transfer_company_owner', jsonb_build_object('new_owner_user_id', v_x)),
    '42501', 'org_access_denied');
  PERFORM pg_temp.refusal('P-4 other org team', pg_temp.trapi_sql(pg_temp.fxv('team_b'), jsonb_build_object('new_owner_user_id', v_bm)),
    '42501', 'company_not_in_org');
  PERFORM pg_temp.refusal('P-4 null team', pg_temp.trapi_sql(NULL, jsonb_build_object('new_owner_user_id', v_x)), '22023', 'company_required');
  v_arch := pg_temp.mkco_full('p4arch');
  UPDATE public.organization_companies SET status = 'archived', archived_at = now() WHERE team_id = v_arch;
  PERFORM pg_temp.refusal('P-4 archived company',
    pg_temp.trapi_sql(v_arch, jsonb_build_object('new_owner_user_id', pg_temp.fxv('user_x_p4arch'))), '42501', 'company_not_in_org');
  IF pg_temp.rl(v_arch, pg_temp.fxv('user_x_p4arch')) <> 'member' OR pg_temp.rl(v_arch, pg_temp.fxv('user_o_p4arch')) <> 'owner' THEN
    RAISE EXCEPTION 'P-4 FAIL: archived-company refusal changed roles';
  END IF;
  IF pg_temp.rl(v_t, v_o) <> 'owner' OR pg_temp.rl(v_t, v_x) <> 'member' OR pg_temp.audit_n(v_t) <> 0
     OR pg_temp.audit_n(pg_temp.fxv('team_b')) <> 0 OR pg_temp.audit_n(v_arch) <> 0 THEN
    RAISE EXCEPTION 'P-4 FAIL: a refusal changed roles or wrote an audit row';
  END IF;

  -- success: O -> X
  v_r := pg_temp.tr_api(v_t, v_x);
  IF v_r ->> 'changed' <> 'true' OR v_r ->> 'previous_owner_user_id' <> v_o OR v_r ->> 'owner_user_id' <> v_x
     OR v_r ->> 'team_id' <> v_t THEN
    RAISE EXCEPTION 'P-4 FAIL: transfer result %', v_r;
  END IF;
  IF pg_temp.rl(v_t, v_x) <> 'owner' OR pg_temp.rl(v_t, v_o) <> 'admin' OR pg_temp.nowner(v_t) <> 1 THEN
    RAISE EXCEPTION 'P-4 FAIL: roles after transfer: x=% o=% owners=%', pg_temp.rl(v_t, v_x), pg_temp.rl(v_t, v_o), pg_temp.nowner(v_t);
  END IF;
  IF pg_temp.rl(v_t, pg_temp.fxv('user_a_p4')) <> 'admin' THEN RAISE EXCEPTION 'P-4 FAIL: bystander admin changed'; END IF;
  IF pg_temp.audit_n(v_t) <> 1 THEN RAISE EXCEPTION 'P-4 FAIL: % audit rows (want 1)', pg_temp.audit_n(v_t); END IF;
  SELECT * INTO v_ev FROM public.organization_audit_events WHERE team_id = v_t AND action = 'transfer_company_owner';
  IF v_ev.credential_id IS DISTINCT FROM pg_temp.fxv('cred') OR v_ev.org_id <> pg_temp.fxv('org_pa')
     OR v_ev.result <> 'success' OR v_ev.metadata <> '{"changed": true}'::jsonb THEN
    RAISE EXCEPTION 'P-4 FAIL: audit row %', to_jsonb(v_ev);
  END IF;

  -- transfer to the current owner: no-op, changed=false
  v_r := pg_temp.tr_api(v_t, v_x);
  IF v_r ->> 'changed' <> 'false' OR pg_temp.rl(v_t, v_x) <> 'owner' OR pg_temp.rl(v_t, v_o) <> 'admin'
     OR pg_temp.nowner(v_t) <> 1 THEN
    RAISE EXCEPTION 'P-4 FAIL: no-op transfer %', v_r;
  END IF;
  IF pg_temp.audit_n(v_t) <> 2
     OR (SELECT count(*) FROM public.organization_audit_events
          WHERE team_id = v_t AND action = 'transfer_company_owner' AND metadata = '{"changed": false}'::jsonb) <> 1 THEN
    RAISE EXCEPTION 'P-4 FAIL: no-op audit rows';
  END IF;

  -- a company with NO owner: transfer to a member makes them owner, previous NULL
  v_t2 := pg_temp.mkco('p4noown');
  v_m := pg_temp.mkuser('p4_nm')::text;
  INSERT INTO public.team_members (team_id, user_id, role, joined_at) VALUES (v_t2, v_m::uuid, 'member', now());
  IF pg_temp.nowner(v_t2) <> 0 THEN RAISE EXCEPTION 'P-4 FAIL: control: ownerless company has an owner'; END IF;
  v_r := pg_temp.tr_api(v_t2, v_m);
  IF v_r ->> 'changed' <> 'true' OR jsonb_typeof(v_r -> 'previous_owner_user_id') <> 'null'
     OR pg_temp.rl(v_t2, v_m) <> 'owner' OR pg_temp.nowner(v_t2) <> 1 THEN
    RAISE EXCEPTION 'P-4 FAIL: ownerless transfer %', v_r;
  END IF;
  INSERT INTO pg_temp.res VALUES ('P-4');
  RAISE NOTICE 'P-4 PASS';
END $$;

-- =============================================================================
-- P-5: transfer through the org-admin RPC
-- =============================================================================
DO $$
DECLARE
  v_org TEXT := pg_temp.fxv('org_pa'); v_b TEXT := pg_temp.fxv('org_pb');
  v_t TEXT; v_o TEXT; v_x TEXT; v_r JSONB; v_ev RECORD; v_who TEXT; v_arch TEXT; v_none TEXT; v_back TEXT;
  c_deny CONSTANT TEXT := 'org_access_denied';
BEGIN
  v_none := pg_temp.mkuser('p5_none')::text;

  -- success as org_owner and as org_admin: same role outcome
  FOREACH v_who IN ARRAY ARRAY['owner_pa', 'admin_pa'] LOOP
    v_t := pg_temp.mkco_full('p5' || v_who);
    v_o := pg_temp.fxv('user_o_p5' || v_who); v_x := pg_temp.fxv('user_x_p5' || v_who);
    PERFORM pg_temp.as_user(pg_temp.fxv('user_' || v_who));
    v_r := public.org_admin_transfer_company_owner(v_org, v_t, v_x::uuid);
    PERFORM pg_temp.as_user('');
    IF v_r ->> 'changed' <> 'true' OR v_r ->> 'previous_owner_user_id' <> v_o OR v_r ->> 'owner_user_id' <> v_x THEN
      RAISE EXCEPTION 'P-5 FAIL (%): result %', v_who, v_r;
    END IF;
    IF pg_temp.rl(v_t, v_x) <> 'owner' OR pg_temp.rl(v_t, v_o) <> 'admin' OR pg_temp.nowner(v_t) <> 1 THEN
      RAISE EXCEPTION 'P-5 FAIL (%): roles x=% o=%', v_who, pg_temp.rl(v_t, v_x), pg_temp.rl(v_t, v_o);
    END IF;
    IF pg_temp.audit_n(v_t) <> 1 THEN RAISE EXCEPTION 'P-5 FAIL (%): % audit rows', v_who, pg_temp.audit_n(v_t); END IF;
    SELECT * INTO v_ev FROM public.organization_audit_events WHERE team_id = v_t AND action = 'transfer_company_owner';
    IF v_ev.credential_id IS NOT NULL OR v_ev.org_id <> v_org OR v_ev.result <> 'success'
       OR v_ev.metadata <> '{"via": "org_admin", "changed": true}'::jsonb THEN
      RAISE EXCEPTION 'P-5 FAIL (%): audit row %', v_who, to_jsonb(v_ev);
    END IF;
  END LOOP;

  -- refusals, against a fresh company whose roles must not move
  v_t := pg_temp.mkco_full('p5ref');
  v_o := pg_temp.fxv('user_o_p5ref'); v_x := pg_temp.fxv('user_x_p5ref');
  PERFORM pg_temp.as_user(v_none);
  PERFORM pg_temp.refusal('P-5 non-member of any org', pg_temp.tradm_sql(v_org, v_t, v_x), '42501', c_deny);
  PERFORM pg_temp.as_user(pg_temp.fxv('user_owner_pb'));
  PERFORM pg_temp.refusal('P-5 member of another org', pg_temp.tradm_sql(v_org, v_t, v_x), '42501', c_deny);
  PERFORM pg_temp.as_user('');
  PERFORM pg_temp.refusal('P-5 NULL uid', pg_temp.tradm_sql(v_org, v_t, v_x), '42501', c_deny);
  PERFORM pg_temp.as_user(pg_temp.fxv('user_owner_pa'));
  UPDATE public.organizations SET status = 'suspended' WHERE id = v_org;
  PERFORM pg_temp.refusal('P-5 org suspended', pg_temp.tradm_sql(v_org, v_t, v_x), '42501', c_deny);
  UPDATE public.organizations SET status = 'active' WHERE id = v_org;
  UPDATE public.organization_agreements SET status = 'ended' WHERE org_id = v_org AND status = 'active';
  PERFORM pg_temp.refusal('P-5 agreement ended', pg_temp.tradm_sql(v_org, v_t, v_x), '42501', c_deny);
  UPDATE public.organization_agreements SET status = 'active' WHERE org_id = v_org AND status = 'ended';
  PERFORM pg_temp.refusal('P-5 other org team', pg_temp.tradm_sql(v_org, pg_temp.fxv('team_b'), v_x), '42501', 'company_not_in_org');
  PERFORM pg_temp.refusal('P-5 null team', pg_temp.tradm_sql(v_org, NULL, v_x), '22023', 'company_required');
  v_arch := pg_temp.mkco_full('p5arch');
  UPDATE public.organization_companies SET status = 'archived', archived_at = now() WHERE team_id = v_arch;
  PERFORM pg_temp.as_user(pg_temp.fxv('user_owner_pa'));   -- mkco_full's accepts reset the caller
  PERFORM pg_temp.refusal('P-5 archived company', pg_temp.tradm_sql(v_org, v_arch, pg_temp.fxv('user_x_p5arch')), '42501', 'company_not_in_org');
  PERFORM pg_temp.as_user('');
  IF pg_temp.rl(v_t, v_o) <> 'owner' OR pg_temp.rl(v_t, v_x) <> 'member' OR pg_temp.audit_n(v_t) <> 0
     OR pg_temp.rl(v_arch, pg_temp.fxv('user_o_p5arch')) <> 'owner' OR pg_temp.audit_n(v_arch) <> 0 THEN
    RAISE EXCEPTION 'P-5 FAIL: a refusal changed roles or wrote an audit row';
  END IF;
  -- positive control: after every state was restored the same call succeeds
  PERFORM pg_temp.as_user(pg_temp.fxv('user_owner_pa'));
  v_r := public.org_admin_transfer_company_owner(v_org, v_t, v_x::uuid);
  PERFORM pg_temp.as_user('');
  IF v_r ->> 'changed' <> 'true' OR pg_temp.rl(v_t, v_x) <> 'owner' THEN
    RAISE EXCEPTION 'P-5 FAIL: control transfer after restoring state: %', v_r;
  END IF;
  INSERT INTO pg_temp.res VALUES ('P-5');
  RAISE NOTICE 'P-5 PASS';
END $$;

-- =============================================================================
-- P-6: remove_team_member on an org company
-- =============================================================================
DO $$
DECLARE
  v_t TEXT; v_o TEXT; v_x TEXT; v_a TEXT; v_mo TEXT; v_mx TEXT; v_n INTEGER; v_p RECORD; v_au RECORD;
  c_own CONSTANT TEXT := 'cannot remove the team owner';
BEGIN
  v_t := pg_temp.mkco_full('p6');
  v_o := pg_temp.fxv('user_o_p6'); v_x := pg_temp.fxv('user_x_p6'); v_a := pg_temp.fxv('user_a_p6');
  SELECT id INTO v_mo FROM public.team_members WHERE team_id = v_t AND user_id = v_o::uuid;
  SELECT id INTO v_mx FROM public.team_members WHERE team_id = v_t AND user_id = v_x::uuid;
  IF pg_temp.rl(v_t, v_o) <> 'owner' THEN RAISE EXCEPTION 'P-6 FAIL: fixture: o is not the owner'; END IF;
  v_n := pg_temp.nmem(v_t);

  PERFORM pg_temp.as_user(v_o);
  PERFORM pg_temp.refusal('P-6 owner removes self', format('SELECT public.remove_team_member(%L)', v_mo), '42501', c_own);
  PERFORM pg_temp.as_user(v_a);
  PERFORM pg_temp.refusal('P-6 admin removes owner', format('SELECT public.remove_team_member(%L)', v_mo), '42501', c_own);
  PERFORM pg_temp.as_user('');
  IF pg_temp.nmem(v_t) <> v_n OR pg_temp.rl(v_t, v_o) <> 'owner' THEN
    RAISE EXCEPTION 'P-6 FAIL: a refused removal deleted the owner row';
  END IF;
  IF EXISTS (SELECT 1 FROM public.team_member_inventory_purge_schedule WHERE user_id = v_o::uuid)
     OR EXISTS (SELECT 1 FROM public.audit_logs WHERE event_type = 'team_member:removed' AND resource = 'team_members/' || v_mo) THEN
    RAISE EXCEPTION 'P-6 FAIL: a refused removal wrote a purge or audit row';
  END IF;

  -- positive control: the owner removes a plain member
  IF EXISTS (SELECT 1 FROM public.team_member_inventory_purge_schedule WHERE user_id = v_x::uuid) THEN
    RAISE EXCEPTION 'P-6 FAIL: control: purge row exists before removal';
  END IF;
  PERFORM pg_temp.as_user(v_o);
  PERFORM public.remove_team_member(v_mx);
  PERFORM pg_temp.as_user('');
  IF EXISTS (SELECT 1 FROM public.team_members WHERE id = v_mx) OR pg_temp.nmem(v_t) <> v_n - 1
     OR pg_temp.rl(v_t, v_o) <> 'owner' THEN
    RAISE EXCEPTION 'P-6 FAIL: removal of the plain member did not land as expected';
  END IF;
  SELECT * INTO v_p FROM public.team_member_inventory_purge_schedule WHERE user_id = v_x::uuid;
  IF NOT FOUND OR v_p.departed_team_id <> v_t OR v_p.purged_at IS NOT NULL THEN
    RAISE EXCEPTION 'P-6 FAIL: purge row %', to_jsonb(v_p);
  END IF;
  SELECT * INTO v_au FROM public.audit_logs WHERE event_type = 'team_member:removed' AND resource = 'team_members/' || v_mx;
  IF NOT FOUND OR v_au.actor <> v_o OR v_au.metadata ->> 'target_role' <> 'member' OR v_au.metadata ->> 'caller_role' <> 'owner' THEN
    RAISE EXCEPTION 'P-6 FAIL: audit row %', to_jsonb(v_au);
  END IF;
  -- removing the same row again is "member not found", not a silent success
  PERFORM pg_temp.as_user(v_o);
  PERFORM pg_temp.refusal('P-6 removed twice', format('SELECT public.remove_team_member(%L)', v_mx), 'P0002', 'member not found');
  PERFORM pg_temp.as_user('');
  INSERT INTO pg_temp.res VALUES ('P-6');
  RAISE NOTICE 'P-6 PASS';
END $$;

-- =============================================================================
-- P-7: catalog
-- =============================================================================
DO $$
DECLARE v_role TEXT; v_fn OID;
BEGIN
  v_fn := 'public.org_admin_transfer_company_owner(text, text, uuid)'::regprocedure::oid;
  IF NOT has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'P-7 FAIL: authenticated lacks EXECUTE on org_admin_transfer_company_owner';
  END IF;
  IF has_function_privilege('anon', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'P-7 FAIL: anon holds EXECUTE on org_admin_transfer_company_owner';
  END IF;
  FOREACH v_fn IN ARRAY ARRAY['public.org_owner__transfer(text, uuid)'::regprocedure::oid,
                              'public.org_action__transfer_company_owner(text, uuid)'::regprocedure::oid] LOOP
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'P-7 FAIL: % holds EXECUTE on %', v_role, v_fn::regprocedure;
      END IF;
    END LOOP;
    IF NOT has_function_privilege('postgres', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'P-7 FAIL (control): postgres lacks EXECUTE on %', v_fn::regprocedure;
    END IF;
  END LOOP;
  -- instrument control: it must say true for something authenticated can execute and anon cannot, and vice versa
  IF NOT has_function_privilege('authenticated', 'public.accept_team_invitation(text)'::regprocedure::oid, 'EXECUTE')
     OR has_function_privilege('anon', 'public.accept_team_invitation(text)'::regprocedure::oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'P-7 FAIL (control): grant instrument gave an unexpected answer for accept_team_invitation';
  END IF;
  INSERT INTO pg_temp.res VALUES ('P-7');
  RAISE NOTICE 'P-7 PASS';
END $$;

-- =============================================================================
-- Summary
-- =============================================================================
DO $$
DECLARE v_missing TEXT[];
BEGIN
  SELECT array_agg(i) INTO v_missing
    FROM unnest(ARRAY['P-1', 'P-2', 'P-3', 'P-4', 'P-5', 'P-6', 'P-7']) AS i
   WHERE NOT EXISTS (SELECT 1 FROM pg_temp.res r WHERE r.id = i);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'SUMMARY REFUSED: blocks that did not record a pass: %', v_missing;
  END IF;
  RAISE NOTICE 'All owner-protocol tests passed (% blocks)', (SELECT count(*) FROM pg_temp.res);
END $$;

ROLLBACK;
