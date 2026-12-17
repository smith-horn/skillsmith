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
-- 2. REFUSES ONCE AN ORG COMPANY EXISTS. An org-provisioned team has a NULL owner_id, so
--    restoring NOT NULL would fail, and dropping the tables would orphan real customer teams. The
--    guard below refuses explicitly; SET NOT NULL is a second guard.
-- 3. DESTRUCTIVE. Every organization, member, credential (and its secret hash), audit event and
--    agreement row is dropped with its table. Take a dump first if any exist.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM public.organization_companies)
     OR EXISTS (SELECT 1 FROM public.teams WHERE provisioned_by_org_id IS NOT NULL) THEN
    RAISE EXCEPTION 'rollback refused: org companies or org-provisioned teams exist';
  END IF;
  IF to_regprocedure('public.org_api(text, text, text, text, jsonb)') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback refused: 20261218000000 is still applied; run its _down.sql first';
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
