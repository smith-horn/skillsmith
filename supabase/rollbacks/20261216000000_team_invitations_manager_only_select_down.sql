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
-- 2. EXACT LINEAGE ONLY. It assumes nothing changed team_invitations' policies or grants after the
--    migration. The guard below refuses unless the policy the migration created is the only one.
-- 3. It restores the post-SMI-7151 shape (SELECT, INSERT, UPDATE, DELETE). Never re-grant
--    TRUNCATE, REFERENCES, TRIGGER or MAINTAIN to anon or authenticated (ADR-182).
-- 4. The website half of SMI-6653 (members no longer shown the pending list) does not depend on
--    this; reverting the database alone does not bring the list back for plain members.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $guard$
BEGIN
  IF (SELECT array_agg(polname ORDER BY polname) FROM pg_policy
       WHERE polrelid = 'public.team_invitations'::regclass)
     IS DISTINCT FROM ARRAY['team_invitations_select_manager']::name[] THEN
    RAISE EXCEPTION 'rollback refused: team_invitations policies are not exactly the migration''s '
      '(found %); something changed after 20261216000000',
      (SELECT array_agg(polname ORDER BY polname) FROM pg_policy
        WHERE polrelid = 'public.team_invitations'::regclass);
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

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261216000000';

COMMIT;
