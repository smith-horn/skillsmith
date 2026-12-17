-- Rollback for 20261217000000_organizations_wave1a_schema.sql
-- SMI-6636
--
-- Drops the six organization tables, the org_secret schema and its table, the two owner-trigger
-- functions, and the D17 change to teams; restores teams.owner_id NOT NULL; removes the version
-- row. Run as postgres (./scripts/pooler-psql-session.sh with -v ON_ERROR_STOP=1, or
-- `supabase db execute --file`).
--
-- ============================================================================
-- WARNING -- READ BEFORE RUNNING
-- ============================================================================
--
-- 1. ORDER. Run 20261218000000_organizations_wave1a_rpcs_down.sql FIRST if that migration is
--    applied. Its functions name these tables; dropping the tables first leaves them broken.
-- 2. REFUSES WHILE ANY ORGANIZATION DATA EXISTS: a row in any of the seven tables it drops, or an
--    org-provisioned team (whose NULL owner_id would also make SET NOT NULL fail). There is no
--    data-preserving path in this file; removing real organization data needs its own reviewed
--    export-and-restore procedure.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

DO $guard$
BEGIN
  -- Ordering: refuse while ANY of the RPC layer's 25 functions (by name, any signature) or its
  -- version row remains. Named exactly, so an unrelated later public org_* function does not block
  -- this rollback (cross-family review and its confirmation round, 2026-12-17).
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace
              AND proname = ANY (ARRAY['org_action__count_pending_submissions',
                       'org_action__list_companies',
                       'org_action__list_company_members',
                       'org_action__list_company_workspaces',
                       'org_action__list_skill_metadata',
                       'org_action__provision_company',
                       'org_admin_count_pending_submissions',
                       'org_admin_list_audit_events',
                       'org_admin_list_companies',
                       'org_admin_list_company_members',
                       'org_admin_list_company_workspaces',
                       'org_admin_list_skill_metadata',
                       'org_api',
                       'org_api_known_actions',
                       'org_assert_access',
                       'org_assert_admin',
                       'org_issue_credential',
                       'org_read__companies',
                       'org_read__company_members',
                       'org_read__company_workspaces',
                       'org_read__pending_submissions',
                       'org_read__skill_metadata',
                       'org_resolve_credential',
                       'org_revoke_credential',
                       'org_scoped_actions']))
     OR EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261218000000') THEN
    RAISE EXCEPTION 'rollback refused: 20261218000000 is still applied (its functions or its version row remain); run its _down.sql first';
  END IF;
  -- Data: refuse while ANY row exists in the seven tables this drops, or an org-provisioned team.
  IF EXISTS (SELECT 1 FROM public.organizations)
     OR EXISTS (SELECT 1 FROM public.organization_members)
     OR EXISTS (SELECT 1 FROM public.organization_companies)
     OR EXISTS (SELECT 1 FROM public.organization_credentials)
     OR EXISTS (SELECT 1 FROM org_secret.organization_credential_secrets)
     OR EXISTS (SELECT 1 FROM public.organization_audit_events)
     OR EXISTS (SELECT 1 FROM public.organization_agreements)
     OR EXISTS (SELECT 1 FROM public.teams WHERE provisioned_by_org_id IS NOT NULL) THEN
    RAISE EXCEPTION 'rollback refused: organization data exists';
  END IF;
END
$guard$;

ALTER TABLE public.organization_companies DROP CONSTRAINT IF EXISTS organization_companies_team_org_fkey;
ALTER TABLE public.teams DROP CONSTRAINT IF EXISTS teams_id_provisioned_by_org_key;
ALTER TABLE public.teams DROP CONSTRAINT IF EXISTS teams_ownership_shape_check;
ALTER TABLE public.teams DROP COLUMN IF EXISTS provisioned_by_org_id;
ALTER TABLE public.teams ALTER COLUMN owner_id SET NOT NULL;

DROP TABLE IF EXISTS org_secret.organization_credential_secrets;
DROP SCHEMA IF EXISTS org_secret;
DROP TABLE IF EXISTS public.organization_agreements, public.organization_audit_events,
  public.organization_credentials, public.organization_companies,
  public.organization_members, public.organizations;

DROP FUNCTION IF EXISTS public.enforce_org_has_owner();
DROP FUNCTION IF EXISTS public.enforce_org_requires_owner();

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261217000000';

COMMIT;
