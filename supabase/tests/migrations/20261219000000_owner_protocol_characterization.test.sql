-- Characterization of public.accept_team_invitation(text) and public.remove_team_member(text)
-- for ORDINARY (self-serve) teams.
--
-- This file characterizes behaviour as of migration 20260902010000 (accept_team_invitation) and
-- migration 20260829230000 (remove_team_member), and it must pass UNCHANGED after the
-- owner-protocol amendment (lock ordering + org-company-only branch). It touches no organization
-- table: every team here has provisioned_by_org_id NULL and a non-NULL owner_id.
--
-- Assertions (one DO block per id):
--   C-1   admin invitation accepted: returned jsonb, team_members row, invitation row, one audit row
--   C-2   member invitation accepted: same shape with role 'member'
--   C-3   accept refusals (SQLSTATE + message + nothing written), plus case-insensitive email success
--   C-4   acceptance never creates an owner-role team_members row, for either invitation role
--   C-5   owner removes a member: row gone, purge schedule, audit row
--   C-6   admin removes a member
--   C-7   remove refusals (SQLSTATE + message + nothing deleted)
--   C-8   owner removes an admin
--
-- Runner (-i is required, or stdin never reaches psql and the run prints nothing):
--   docker exec -i supabase_db_app psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < supabase/tests/migrations/20261219000000_owner_protocol_characterization.test.sql
--
-- One transaction, rolled back at the end. Every refusal is asserted on SQLSTATE AND message through
-- pg_temp.refusal(), which also fails when NO error is raised. Each "nothing written" assertion has a
-- positive control: the same row/state check is shown to succeed on the success path (C-1/C-2/C-5/C-6).
-- Each block records its id in pg_temp.res only on its success path; the summary refuses otherwise.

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

-- Runs p_sql; fails unless it raises exactly p_state with message p_msg. Returns the message seen.
CREATE FUNCTION pg_temp.refusal(p_id TEXT, p_sql TEXT, p_state TEXT, p_msg TEXT) RETURNS TEXT
LANGUAGE plpgsql AS $$
DECLARE
  v_state TEXT;
  v_msg   TEXT;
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
  IF v_state <> p_state OR v_msg <> p_msg THEN
    RAISE EXCEPTION '% FAIL: expected % "%", got % "%" from: %', p_id, p_state, p_msg, v_state, v_msg, p_sql;
  END IF;
  RETURN v_msg;
END $$;

CREATE FUNCTION pg_temp.as_user(p_uid TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_uid, ''), true);
END $$;

-- A user (auth.users; the profiles row comes from the on_auth_user_created trigger).
CREATE FUNCTION pg_temp.mkuser(p_label TEXT) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE v_u UUID := gen_random_uuid();
BEGIN
  INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data)
  VALUES (v_u, 'c-' || p_label || '@example.com', '{"provider":"email"}'::jsonb, '{}'::jsonb);
  INSERT INTO pg_temp.fx VALUES ('user_' || p_label, v_u::text);
  RETURN v_u;
END $$;

-- A self-serve team: owner user, teams row (owner_id set, no org), owner team_members row.
CREATE FUNCTION pg_temp.mkteam(p_label TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_owner UUID := pg_temp.mkuser('owner_' || p_label);
  v_team  TEXT;
  v_mem   TEXT;
BEGIN
  INSERT INTO public.teams (name, owner_id) VALUES ('C Team ' || p_label, v_owner) RETURNING id INTO v_team;
  INSERT INTO public.team_members (team_id, user_id, role, joined_at)
  VALUES (v_team, v_owner, 'owner', now()) RETURNING id INTO v_mem;
  INSERT INTO pg_temp.fx VALUES ('team_' || p_label, v_team), ('ownermem_' || p_label, v_mem);
  RETURN v_team;
END $$;

-- A user who is already a member of p_team with p_role. Returns the team_members id.
CREATE FUNCTION pg_temp.addmem(p_team TEXT, p_label TEXT, p_role TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_u   UUID := pg_temp.mkuser(p_label);
  v_mem TEXT;
BEGIN
  INSERT INTO public.team_members (team_id, user_id, role, joined_at)
  VALUES (p_team, v_u, p_role, now()) RETURNING id INTO v_mem;
  INSERT INTO pg_temp.fx VALUES ('mem_' || p_label, v_mem);
  RETURN v_mem;
END $$;

-- A pending invitation (created 3 days ago) for the user p_label (who must already exist), invited by
-- the team owner. Stores token + id in fx. p_expires lets a case make it already expired.
CREATE FUNCTION pg_temp.mkinv(p_team_label TEXT, p_label TEXT, p_role TEXT, p_status TEXT, p_expires INTERVAL)
RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_tok TEXT := 'ct-' || p_label || '-' || md5(p_label || gen_random_uuid()::text);
  v_id  TEXT;
BEGIN
  INSERT INTO public.team_invitations (team_id, invited_email, role, token, invited_by, status, expires_at, created_at)
  VALUES (pg_temp.fxv('team_' || p_team_label), 'c-' || p_label || '@example.com', p_role, v_tok,
          pg_temp.fxv('user_owner_' || p_team_label)::uuid, p_status, now() + p_expires, now() - INTERVAL '3 days')
  RETURNING id INTO v_id;
  INSERT INTO pg_temp.fx VALUES ('tok_' || p_label, v_tok), ('inv_' || p_label, v_id);
  RETURN v_tok;
END $$;

CREATE FUNCTION pg_temp.acc_sql(p_tok TEXT) RETURNS TEXT LANGUAGE sql AS $$
  SELECT CASE WHEN p_tok IS NULL THEN 'SELECT public.accept_team_invitation(NULL)'
              ELSE format('SELECT public.accept_team_invitation(%L)', p_tok) END
$$;

CREATE FUNCTION pg_temp.rm_sql(p_id TEXT) RETURNS TEXT LANGUAGE sql AS $$
  SELECT CASE WHEN p_id IS NULL THEN 'SELECT public.remove_team_member(NULL)'
              ELSE format('SELECT public.remove_team_member(%L)', p_id) END
$$;

-- Invitation row state as one comparable string.
CREATE FUNCTION pg_temp.inv_state(p_label TEXT) RETURNS TEXT LANGUAGE sql AS $$
  SELECT status || '|' || COALESCE(accepted_at::text, '-') || '|' || COALESCE(accepted_by::text, '-')
    FROM public.team_invitations WHERE id = pg_temp.fxv('inv_' || p_label)
$$;

CREATE FUNCTION pg_temp.is_member(p_team TEXT, p_uid TEXT) RETURNS BOOLEAN LANGUAGE sql AS $$
  SELECT EXISTS (SELECT 1 FROM public.team_members WHERE team_id = p_team AND user_id = p_uid::uuid)
$$;

-- Fixture sanity: the two preconditions every case leans on.
DO $$
DECLARE v_t TEXT; v_org TEXT; v_owner UUID;
BEGIN
  v_t := pg_temp.mkteam('sanity');
  SELECT provisioned_by_org_id, owner_id INTO v_org, v_owner FROM public.teams WHERE id = v_t;
  IF v_org IS NOT NULL OR v_owner IS NULL THEN
    RAISE EXCEPTION 'FIXTURE FAIL: team is not self-serve (org %, owner %)', v_org, v_owner;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = pg_temp.fxv('user_owner_sanity')::uuid
                    AND email = 'c-owner_sanity@example.com') THEN
    RAISE EXCEPTION 'FIXTURE FAIL: profile row/email not created by trigger';
  END IF;
END $$;

-- =============================================================================
-- C-1 / C-2: acceptance success, both roles (these are also the positive controls for C-3).
-- =============================================================================
DO $$
DECLARE
  v_role TEXT; v_label TEXT; v_team TEXT; v_u UUID; v_ret JSONB; v_m RECORD; v_i RECORD; v_n INTEGER;
  v_tok TEXT; v_inv TEXT; v_owner UUID; v_audit RECORD;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['admin', 'member'] LOOP
    v_label := 'acc_' || v_role;
    v_team  := pg_temp.mkteam(v_label);
    v_owner := pg_temp.fxv('user_owner_' || v_label)::uuid;
    v_u     := pg_temp.mkuser('inv_' || v_label);
    v_tok   := pg_temp.mkinv(v_label, 'inv_' || v_label, v_role, 'pending', INTERVAL '2 days');
    v_inv   := pg_temp.fxv('inv_inv_' || v_label);

    IF pg_temp.is_member(v_team, v_u::text) THEN
      RAISE EXCEPTION 'C-% FAIL: control: invitee is a member before acceptance', v_role;
    END IF;

    PERFORM pg_temp.as_user(v_u::text);
    v_ret := public.accept_team_invitation(v_tok);
    PERFORM pg_temp.as_user('');

    IF v_ret <> jsonb_build_object('team_id', v_team, 'role', v_role, 'team_name', 'C Team ' || v_label) THEN
      RAISE EXCEPTION 'C-% FAIL: returned %', v_role, v_ret;
    END IF;

    SELECT * INTO v_m FROM public.team_members WHERE team_id = v_team AND user_id = v_u;
    IF NOT FOUND THEN RAISE EXCEPTION 'C-% FAIL: no team_members row', v_role; END IF;
    IF v_m.role <> v_role OR v_m.invited_by IS DISTINCT FROM v_owner
       OR v_m.invited_at <> now() - INTERVAL '3 days' OR v_m.joined_at IS DISTINCT FROM now()
       OR v_m.provisioned_via <> 'invite' OR v_m.sso_verified_at IS NOT NULL OR v_m.github_username IS NOT NULL THEN
      RAISE EXCEPTION 'C-% FAIL: member row %', v_role, to_jsonb(v_m);
    END IF;

    SELECT * INTO v_i FROM public.team_invitations WHERE id = v_inv;
    IF v_i.status <> 'accepted' OR v_i.accepted_by IS DISTINCT FROM v_u OR v_i.accepted_at IS DISTINCT FROM now() THEN
      RAISE EXCEPTION 'C-% FAIL: invitation row %', v_role, to_jsonb(v_i);
    END IF;

    SELECT count(*) INTO v_n FROM public.audit_logs
     WHERE event_type = 'team_invitation:accepted' AND resource = 'team_invitations/' || v_inv;
    IF v_n <> 1 THEN RAISE EXCEPTION 'C-% FAIL: % audit rows (want exactly 1)', v_role, v_n; END IF;
    SELECT * INTO v_audit FROM public.audit_logs
     WHERE event_type = 'team_invitation:accepted' AND resource = 'team_invitations/' || v_inv;
    IF v_audit.actor <> v_u::text OR v_audit.action <> 'update' OR v_audit.result <> 'success'
       OR v_audit.metadata <> jsonb_build_object('team_id', v_team, 'role', v_role) THEN
      RAISE EXCEPTION 'C-% FAIL: audit row %', v_role, to_jsonb(v_audit);
    END IF;

    -- C-4 half: acceptance wrote no owner-role row for this team beyond the fixture's own owner row.
    SELECT count(*) INTO v_n FROM public.team_members WHERE team_id = v_team AND role = 'owner';
    IF v_n <> 1 OR EXISTS (SELECT 1 FROM public.team_members WHERE team_id = v_team AND user_id = v_u AND role = 'owner') THEN
      RAISE EXCEPTION 'C-4 FAIL: owner-role rows after accepting a % invitation: %', v_role, v_n;
    END IF;
    INSERT INTO pg_temp.res VALUES ('C-4-' || v_role);

    INSERT INTO pg_temp.res VALUES (CASE v_role WHEN 'admin' THEN 'C-1' ELSE 'C-2' END);
    RAISE NOTICE '% PASS', CASE v_role WHEN 'admin' THEN 'C-1' ELSE 'C-2' END;
  END LOOP;
  INSERT INTO pg_temp.res VALUES ('C-4');
  RAISE NOTICE 'C-4 PASS (no owner-role row created for either invitation role)';
END $$;

-- =============================================================================
-- C-3: acceptance refusals. Each is asserted on SQLSTATE + message, and that nothing was written.
-- =============================================================================
DO $$
DECLARE
  v_team TEXT; v_u UUID; v_tok TEXT; v_before TEXT; v_rows_before BIGINT; v_audit_before BIGINT; v_msg TEXT;
BEGIN
  v_team := pg_temp.mkteam('ref');
  v_rows_before := (SELECT count(*) FROM public.team_members);
  v_audit_before := (SELECT count(*) FROM public.audit_logs WHERE event_type = 'team_invitation:accepted');

  v_u := pg_temp.mkuser('caller_ref');
  PERFORM pg_temp.as_user(v_u::text);

  -- NULL / empty / unknown token
  PERFORM pg_temp.refusal('C-3 null', pg_temp.acc_sql(NULL), '22023', 'invalid invitation');
  PERFORM pg_temp.refusal('C-3 empty', pg_temp.acc_sql(''), '22023', 'invalid invitation');
  PERFORM pg_temp.refusal('C-3 unknown', pg_temp.acc_sql('no-such-token-' || md5('x')), 'P0002', 'invalid invitation');

  -- non-pending invitations (accepted, revoked, expired): each refused as unknown, untouched
  PERFORM pg_temp.mkuser('np_a'); PERFORM pg_temp.mkuser('np_r'); PERFORM pg_temp.mkuser('np_e');
  PERFORM pg_temp.mkinv('ref', 'np_a', 'member', 'accepted', INTERVAL '2 days');
  PERFORM pg_temp.mkinv('ref', 'np_r', 'member', 'revoked', INTERVAL '2 days');
  PERFORM pg_temp.mkinv('ref', 'np_e', 'member', 'expired', INTERVAL '2 days');
  FOREACH v_msg IN ARRAY ARRAY['np_a', 'np_r', 'np_e'] LOOP
    v_before := pg_temp.inv_state(v_msg);
    PERFORM pg_temp.as_user(pg_temp.fxv('user_' || v_msg));   -- the invited user themself
    PERFORM pg_temp.refusal('C-3 non-pending ' || v_msg, pg_temp.acc_sql(pg_temp.fxv('tok_' || v_msg)), 'P0002', 'invalid invitation');
    IF pg_temp.inv_state(v_msg) <> v_before OR pg_temp.is_member(v_team, pg_temp.fxv('user_' || v_msg)) THEN
      RAISE EXCEPTION 'C-3 FAIL: non-pending % changed state or created a member', v_msg;
    END IF;
  END LOOP;

  -- expired-but-still-pending: refusal, and the lazy UPDATE to 'expired' is rolled back
  PERFORM pg_temp.mkuser('exp');
  PERFORM pg_temp.mkinv('ref', 'exp', 'member', 'pending', INTERVAL '-1 hour');
  v_before := pg_temp.inv_state('exp');
  PERFORM pg_temp.as_user(pg_temp.fxv('user_exp'));
  PERFORM pg_temp.refusal('C-3 expired', pg_temp.acc_sql(pg_temp.fxv('tok_exp')), '22023', 'invitation expired');
  IF pg_temp.inv_state('exp') <> v_before OR split_part(pg_temp.inv_state('exp'), '|', 1) <> 'pending' THEN
    RAISE EXCEPTION 'C-3 FAIL: expired invitation is now % (want unchanged pending)', pg_temp.inv_state('exp');
  END IF;
  IF pg_temp.is_member(v_team, pg_temp.fxv('user_exp')) THEN RAISE EXCEPTION 'C-3 FAIL: expired created a member'; END IF;

  -- caller with a profile whose email is empty, and caller with no profile at all
  PERFORM pg_temp.mkuser('noemail');
  PERFORM pg_temp.mkinv('ref', 'noemail', 'member', 'pending', INTERVAL '2 days');
  UPDATE public.profiles SET email = '' WHERE id = pg_temp.fxv('user_noemail')::uuid;
  v_before := pg_temp.inv_state('noemail');
  PERFORM pg_temp.as_user(pg_temp.fxv('user_noemail'));
  PERFORM pg_temp.refusal('C-3 empty profile email', pg_temp.acc_sql(pg_temp.fxv('tok_noemail')), '42501', 'invitation is for a different email');
  IF pg_temp.inv_state('noemail') <> v_before OR pg_temp.is_member(v_team, pg_temp.fxv('user_noemail')) THEN
    RAISE EXCEPTION 'C-3 FAIL: empty-email refusal wrote something';
  END IF;

  PERFORM pg_temp.mkuser('noprof');
  PERFORM pg_temp.mkinv('ref', 'noprof', 'member', 'pending', INTERVAL '2 days');
  v_before := pg_temp.inv_state('noprof');
  PERFORM pg_temp.as_user(gen_random_uuid()::text);   -- a uid with no profiles row
  PERFORM pg_temp.refusal('C-3 no profile', pg_temp.acc_sql(pg_temp.fxv('tok_noprof')), '42501', 'invitation is for a different email');
  PERFORM pg_temp.as_user('');                        -- anonymous (auth.uid() NULL)
  PERFORM pg_temp.refusal('C-3 anonymous', pg_temp.acc_sql(pg_temp.fxv('tok_noprof')), '42501', 'invitation is for a different email');
  IF pg_temp.inv_state('noprof') <> v_before OR pg_temp.is_member(v_team, pg_temp.fxv('user_noprof')) THEN
    RAISE EXCEPTION 'C-3 FAIL: no-profile refusal wrote something';
  END IF;

  -- caller whose email differs
  PERFORM pg_temp.mkuser('target'); PERFORM pg_temp.mkinv('ref', 'target', 'member', 'pending', INTERVAL '2 days');
  v_before := pg_temp.inv_state('target');
  PERFORM pg_temp.as_user(v_u::text);
  PERFORM pg_temp.refusal('C-3 different email', pg_temp.acc_sql(pg_temp.fxv('tok_target')), '42501', 'invitation is for a different email');
  IF pg_temp.inv_state('target') <> v_before OR pg_temp.is_member(v_team, v_u::text) THEN
    RAISE EXCEPTION 'C-3 FAIL: different-email refusal wrote something';
  END IF;

  -- caller already a member (existing member of role 'member'; invitation for the same email)
  PERFORM pg_temp.addmem(v_team, 'already', 'member');
  PERFORM pg_temp.mkinv('ref', 'already', 'admin', 'pending', INTERVAL '2 days');
  v_before := pg_temp.inv_state('already');
  PERFORM pg_temp.as_user(pg_temp.fxv('user_already'));
  PERFORM pg_temp.refusal('C-3 already member', pg_temp.acc_sql(pg_temp.fxv('tok_already')), '23505', 'already a member');
  IF pg_temp.inv_state('already') <> v_before
     OR (SELECT role FROM public.team_members WHERE team_id = v_team AND user_id = pg_temp.fxv('user_already')::uuid) <> 'member'
     OR (SELECT count(*) FROM public.team_members WHERE team_id = v_team AND user_id = pg_temp.fxv('user_already')::uuid) <> 1 THEN
    RAISE EXCEPTION 'C-3 FAIL: already-member refusal wrote something';
  END IF;

  -- aggregate: refusals created no member rows beyond the two fixtures' own, and no accepted audit rows
  PERFORM pg_temp.as_user('');
  IF (SELECT count(*) FROM public.audit_logs WHERE event_type = 'team_invitation:accepted') <> v_audit_before THEN
    RAISE EXCEPTION 'C-3 FAIL: a refusal wrote a team_invitation:accepted audit row';
  END IF;
  IF (SELECT count(*) FROM public.team_members) <> v_rows_before + 1 THEN   -- +1 = the 'already' fixture member
    RAISE EXCEPTION 'C-3 FAIL: team_members grew by % (want 1, the fixture)', (SELECT count(*) FROM public.team_members) - v_rows_before;
  END IF;
  -- positive control for those two checks: C-1/C-2 above showed an acceptance DOES add a member and an audit row.
  IF (SELECT count(*) FROM public.audit_logs WHERE event_type = 'team_invitation:accepted') < 2 THEN
    RAISE EXCEPTION 'C-3 FAIL: positive control missing (C-1/C-2 audit rows)';
  END IF;

  -- case-insensitive email: profile email upper-cased (invited_email is stored lower) must SUCCEED
  PERFORM pg_temp.mkuser('upper'); PERFORM pg_temp.mkinv('ref', 'upper', 'member', 'pending', INTERVAL '2 days');
  UPDATE public.profiles SET email = upper(email) WHERE id = pg_temp.fxv('user_upper')::uuid;
  IF (SELECT email FROM public.profiles WHERE id = pg_temp.fxv('user_upper')::uuid) <> 'C-UPPER@EXAMPLE.COM' THEN
    RAISE EXCEPTION 'C-3 FAIL: control: profile email not upper-cased';
  END IF;
  PERFORM pg_temp.as_user(pg_temp.fxv('user_upper'));
  IF public.accept_team_invitation(pg_temp.fxv('tok_upper'))->>'role' <> 'member'
     OR NOT pg_temp.is_member(v_team, pg_temp.fxv('user_upper'))
     OR split_part(pg_temp.inv_state('upper'), '|', 1) <> 'accepted' THEN
    RAISE EXCEPTION 'C-3 FAIL: upper-case profile email was not accepted';
  END IF;
  -- and the mirror: lower-case profile email vs the stored lower-case invitation succeeded in C-1/C-2.

  PERFORM pg_temp.as_user('');
  INSERT INTO pg_temp.res VALUES ('C-3');
  RAISE NOTICE 'C-3 PASS';
END $$;

-- =============================================================================
-- C-5 / C-6 / C-8: removals that succeed (also the positive controls for C-7).
-- =============================================================================
DO $$
DECLARE
  v_case TEXT; v_caller_role TEXT; v_target_role TEXT; v_id TEXT;
  v_team TEXT; v_label TEXT; v_caller UUID; v_target UUID; v_mem TEXT; v_n INTEGER; v_p RECORD; v_a RECORD;
BEGIN
  FOREACH v_case IN ARRAY ARRAY['C-5:owner:member', 'C-6:admin:member', 'C-8:owner:admin'] LOOP
    v_id := split_part(v_case, ':', 1);
    v_caller_role := split_part(v_case, ':', 2);
    v_target_role := split_part(v_case, ':', 3);
    v_label := 'rm_' || replace(v_id, '-', '');
    v_team := pg_temp.mkteam(v_label);
    IF v_caller_role = 'owner' THEN
      v_caller := pg_temp.fxv('user_owner_' || v_label)::uuid;
    ELSE
      PERFORM pg_temp.addmem(v_team, 'caller_' || v_label, 'admin');
      v_caller := pg_temp.fxv('user_caller_' || v_label)::uuid;
    END IF;
    v_mem := pg_temp.addmem(v_team, 'target_' || v_label, v_target_role);
    v_target := pg_temp.fxv('user_target_' || v_label)::uuid;

    IF EXISTS (SELECT 1 FROM public.team_member_inventory_purge_schedule WHERE user_id = v_target) THEN
      RAISE EXCEPTION '% FAIL: control: purge row exists before removal', v_id;
    END IF;

    PERFORM pg_temp.as_user(v_caller::text);
    PERFORM public.remove_team_member(v_mem);
    PERFORM pg_temp.as_user('');

    IF EXISTS (SELECT 1 FROM public.team_members WHERE id = v_mem) THEN
      RAISE EXCEPTION '% FAIL: member row still present', v_id;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.team_members WHERE id = pg_temp.fxv('ownermem_' || v_label)) THEN
      RAISE EXCEPTION '% FAIL: owner row went missing', v_id;
    END IF;

    SELECT count(*) INTO v_n FROM public.team_member_inventory_purge_schedule WHERE user_id = v_target;
    IF v_n <> 1 THEN RAISE EXCEPTION '% FAIL: % purge rows', v_id, v_n; END IF;
    SELECT * INTO v_p FROM public.team_member_inventory_purge_schedule WHERE user_id = v_target;
    IF v_p.scheduled_purge_at <> now() + INTERVAL '30 days' OR v_p.departed_team_id IS DISTINCT FROM v_team
       OR v_p.purged_at IS NOT NULL OR v_p.cancelled_reason IS NOT NULL THEN
      RAISE EXCEPTION '% FAIL: purge row %', v_id, to_jsonb(v_p);
    END IF;

    SELECT count(*) INTO v_n FROM public.audit_logs WHERE event_type = 'team_member:removed' AND resource = 'team_members/' || v_mem;
    IF v_n <> 1 THEN RAISE EXCEPTION '% FAIL: % audit rows', v_id, v_n; END IF;
    SELECT * INTO v_a FROM public.audit_logs WHERE event_type = 'team_member:removed' AND resource = 'team_members/' || v_mem;
    IF v_a.actor <> v_caller::text OR v_a.action <> 'delete' OR v_a.result <> 'success'
       OR v_a.metadata <> jsonb_build_object('team_id', v_team, 'removed_member_id', v_mem,
            'caller_role', v_caller_role, 'target_role', v_target_role,
            'inventory_purge_scheduled_at', v_p.scheduled_purge_at) THEN
      RAISE EXCEPTION '% FAIL: audit row %', v_id, to_jsonb(v_a);
    END IF;

    INSERT INTO pg_temp.res VALUES (v_id);
    RAISE NOTICE '% PASS', v_id;
  END LOOP;
END $$;

-- =============================================================================
-- C-7: removal refusals; each asserts SQLSTATE + message and that nothing was deleted or written.
-- =============================================================================
DO $$
DECLARE
  v_team TEXT; v_other TEXT; v_m_member TEXT; v_m_admin TEXT; v_m_admin2 TEXT; v_m_owner TEXT; v_m_foreign TEXT;
  v_members BIGINT; v_purges BIGINT; v_audits BIGINT;
  c_forbid CONSTANT TEXT := 'forbidden: only team owners or admins can remove members';
BEGIN
  v_team := pg_temp.mkteam('r7');
  v_m_owner := pg_temp.fxv('ownermem_r7');
  v_m_member := pg_temp.addmem(v_team, 'r7_member', 'member');
  v_m_admin := pg_temp.addmem(v_team, 'r7_admin', 'admin');
  v_m_admin2 := pg_temp.addmem(v_team, 'r7_admin2', 'admin');
  v_other := pg_temp.mkteam('r7other');
  v_m_foreign := pg_temp.addmem(v_other, 'r7_foreign', 'member');
  PERFORM pg_temp.mkuser('r7_stranger');

  v_members := (SELECT count(*) FROM public.team_members);
  v_purges  := (SELECT count(*) FROM public.team_member_inventory_purge_schedule);
  v_audits  := (SELECT count(*) FROM public.audit_logs WHERE event_type = 'team_member:removed');

  -- NULL / empty / unknown id (as the owner, so authorization is not the reason)
  PERFORM pg_temp.as_user(pg_temp.fxv('user_owner_r7'));
  PERFORM pg_temp.refusal('C-7 null', pg_temp.rm_sql(NULL), '22023', 'member_id required');
  PERFORM pg_temp.refusal('C-7 empty', pg_temp.rm_sql(''), '22023', 'member_id required');
  PERFORM pg_temp.refusal('C-7 unknown', pg_temp.rm_sql('no-such-member'), 'P0002', 'member not found');

  -- caller not a member of the target's team: a stranger, another team's owner, and anonymous
  PERFORM pg_temp.as_user(pg_temp.fxv('user_r7_stranger'));
  PERFORM pg_temp.refusal('C-7 stranger', pg_temp.rm_sql(v_m_member), '42501', c_forbid);
  PERFORM pg_temp.as_user(pg_temp.fxv('user_owner_r7other'));
  PERFORM pg_temp.refusal('C-7 other team owner', pg_temp.rm_sql(v_m_member), '42501', c_forbid);
  PERFORM pg_temp.as_user('');
  PERFORM pg_temp.refusal('C-7 anonymous', pg_temp.rm_sql(v_m_member), '42501', c_forbid);

  -- caller a plain member
  PERFORM pg_temp.as_user(pg_temp.fxv('user_r7_member'));
  PERFORM pg_temp.refusal('C-7 plain member removing a member', pg_temp.rm_sql(v_m_admin), '42501', c_forbid);
  PERFORM pg_temp.refusal('C-7 plain member removing self', pg_temp.rm_sql(v_m_member), '42501', c_forbid);

  -- target is the owner: refused even when the owner calls, and when an admin calls
  PERFORM pg_temp.as_user(pg_temp.fxv('user_owner_r7'));
  PERFORM pg_temp.refusal('C-7 owner removing owner', pg_temp.rm_sql(v_m_owner), '42501', 'cannot remove the team owner');
  PERFORM pg_temp.as_user(pg_temp.fxv('user_r7_admin'));
  PERFORM pg_temp.refusal('C-7 admin removing owner', pg_temp.rm_sql(v_m_owner), '42501', 'cannot remove the team owner');

  -- admin removing another admin
  PERFORM pg_temp.refusal('C-7 admin removing admin', pg_temp.rm_sql(v_m_admin2), '42501', 'forbidden: admins can only remove members');

  PERFORM pg_temp.as_user('');
  IF (SELECT count(*) FROM public.team_members) <> v_members THEN
    RAISE EXCEPTION 'C-7 FAIL: team_members count changed % -> %', v_members, (SELECT count(*) FROM public.team_members);
  END IF;
  IF (SELECT count(*) FROM public.team_member_inventory_purge_schedule) <> v_purges THEN
    RAISE EXCEPTION 'C-7 FAIL: a refusal wrote a purge row';
  END IF;
  IF (SELECT count(*) FROM public.audit_logs WHERE event_type = 'team_member:removed') <> v_audits THEN
    RAISE EXCEPTION 'C-7 FAIL: a refusal wrote an audit row';
  END IF;
  IF (SELECT count(*) FROM public.team_members WHERE id IN (v_m_owner, v_m_member, v_m_admin, v_m_admin2, v_m_foreign)) <> 5 THEN
    RAISE EXCEPTION 'C-7 FAIL: a targeted row is missing';
  END IF;
  -- positive control: C-5/C-6/C-8 showed a successful removal DOES delete the row, add a purge row and an audit row.
  IF (SELECT count(*) FROM public.audit_logs WHERE event_type = 'team_member:removed') < 3
     OR (SELECT count(*) FROM public.team_member_inventory_purge_schedule) < 3 THEN
    RAISE EXCEPTION 'C-7 FAIL: positive control missing (C-5/C-6/C-8 rows)';
  END IF;

  INSERT INTO pg_temp.res VALUES ('C-7');
  RAISE NOTICE 'C-7 PASS';
END $$;

-- =============================================================================
-- Summary: congratulates only if every block above recorded itself.
-- =============================================================================
DO $$
DECLARE v_missing TEXT[];
BEGIN
  SELECT array_agg(i) INTO v_missing
    FROM unnest(ARRAY['C-1', 'C-2', 'C-3', 'C-4', 'C-4-admin', 'C-4-member', 'C-5', 'C-6', 'C-7', 'C-8']) AS i
   WHERE NOT EXISTS (SELECT 1 FROM pg_temp.res r WHERE r.id = i);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'SUMMARY REFUSED: blocks that did not record a pass: %', v_missing;
  END IF;
  RAISE NOTICE 'All owner-protocol characterization tests passed (% blocks)', (SELECT count(*) FROM pg_temp.res);
END $$;

ROLLBACK;
