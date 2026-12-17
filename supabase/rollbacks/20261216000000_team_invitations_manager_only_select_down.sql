-- Rollback for 20261216000000_team_invitations_manager_only_select.sql
-- SMI-6653
--
-- Restores the member-wide SELECT policy and the client roles' table grants on team_invitations,
-- and removes the version row. Run as postgres (./scripts/pooler-psql-session.sh with
-- -v ON_ERROR_STOP=1, or `supabase db execute --file`).
--
-- ============================================================================
-- WARNING -- READ BEFORE RUNNING
-- ============================================================================
--
-- 1. THIS REOPENS THE EXPOSURE THE MIGRATION CLOSED. Every member of a team can again read every
--    pending invitation for that team, including invited_email AND the raw token, and the write
--    grants nothing uses come back. Running it is an incident with a follow-up, not a neutral
--    revert. Live on production since 2026-12-17 19:52 UTC.
-- 2. EXACT LINEAGE ONLY. The guard refuses unless team_invitations has exactly the policy (name,
--    command, role, permissiveness, expression) and client privileges the migration left. It also
--    restores the token column's comment, which the migration set and which was empty before.
-- 3. It restores the post-SMI-7151 shape (SELECT, INSERT, UPDATE, DELETE). Never re-grant
--    TRUNCATE, REFERENCES, TRIGGER or MAINTAIN to anon or authenticated (ADR-182).
-- 4. The website half of SMI-6653 (members no longer shown the pending list) does not depend on
--    this; reverting the database alone does not bring the list back for plain members.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
-- pg_get_expr renders names relative to the session search_path: under a hardened session
-- (search_path = pg_catalog) the policy expression reads `public.has_team_permission(...)` and the
-- lineage guard below would refuse the exact state the migration left (confirmation round,
-- 2026-12-17). Pinning it here makes the rendering, and so the guard, session-independent.
SET LOCAL search_path = public, pg_catalog;

DO $guard$
DECLARE
  v_pol  RECORD;
  v_n    INTEGER;
  v_cols TEXT[];
BEGIN
  -- Exact lineage, by definition and not by name (cross-family review, 2026-12-17): one policy,
  -- the migration's, with its command, role, permissiveness and expression.
  SELECT count(*) INTO v_n FROM pg_policy WHERE polrelid = 'public.team_invitations'::regclass;
  SELECT polname, polcmd, polpermissive, polroles::regrole[]::text[] AS roles,
         pg_get_expr(polqual, polrelid) AS qual, polwithcheck IS NULL AS no_check
    INTO v_pol
    FROM pg_policy WHERE polrelid = 'public.team_invitations'::regclass LIMIT 1;
  IF v_n <> 1
     OR v_pol.polname <> 'team_invitations_select_manager'
     OR v_pol.polcmd <> 'r'
     OR NOT v_pol.polpermissive
     OR v_pol.roles <> ARRAY['authenticated']
     OR v_pol.qual <> 'has_team_permission(team_id, ''team:manage_members''::text)'
     OR NOT v_pol.no_check THEN
    RAISE EXCEPTION 'rollback refused: team_invitations policies differ from what 20261216000000 left (% policies; first: %)',
      v_n, v_pol;
  END IF;

  -- ...and the privileges it left: no table-level privilege for anon or authenticated, no column
  -- privilege for anon, and for authenticated exactly SELECT on the ten non-token columns.
  IF EXISTS (SELECT 1 FROM information_schema.role_table_grants
              WHERE table_schema = 'public' AND table_name = 'team_invitations'
                AND grantee IN ('anon', 'authenticated')) THEN
    RAISE EXCEPTION 'rollback refused: a client role holds a table-level privilege on team_invitations';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.column_privileges
              WHERE table_schema = 'public' AND table_name = 'team_invitations'
                AND (grantee = 'anon' OR (grantee = 'authenticated' AND privilege_type <> 'SELECT'))) THEN
    RAISE EXCEPTION 'rollback refused: unexpected column privileges on team_invitations';
  END IF;
  SELECT array_agg(column_name::text ORDER BY column_name) INTO v_cols
    FROM information_schema.column_privileges
   WHERE table_schema = 'public' AND table_name = 'team_invitations'
     AND grantee = 'authenticated' AND privilege_type = 'SELECT';
  IF v_cols IS DISTINCT FROM ARRAY['accepted_at', 'accepted_by', 'created_at', 'expires_at', 'id',
                                   'invited_by', 'invited_email', 'role', 'status', 'team_id'] THEN
    RAISE EXCEPTION 'rollback refused: authenticated column SELECT is %, not the ten 20261216000000 granted', v_cols;
  END IF;
END
$guard$;

REVOKE SELECT (id, team_id, invited_email, role, invited_by, status,
               expires_at, created_at, accepted_at, accepted_by)
  ON public.team_invitations FROM authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.team_invitations TO anon, authenticated;

DROP POLICY IF EXISTS team_invitations_select_manager ON public.team_invitations;
CREATE POLICY team_invitations_select_member ON public.team_invitations
  FOR SELECT TO authenticated
  USING (team_id = ANY (ARRAY(SELECT user_team_ids())));

-- The migration set this comment; before it, the column had none.
COMMENT ON COLUMN public.team_invitations.token IS NULL;

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261216000000';

COMMIT;
