-- Rollback for 20261218000000_organizations_wave1a_rpcs.sql
-- SMI-6636
--
-- Drops the 25 functions of the organization RPC layer and removes the version row. Functions
-- only: no table, row or grant on a table changes. Run as postgres
-- (./scripts/pooler-psql-session.sh with -v ON_ERROR_STOP=1, or `supabase db execute --file`).
--
-- ============================================================================
-- WARNING -- READ BEFORE RUNNING
-- ============================================================================
--
-- 1. ORDER. Run this BEFORE 20261217000000_organizations_wave1a_schema_down.sql; that file refuses
--    while these functions exist.
-- 2. REFUSES ONCE THE API HAS BEEN USED. If organization_audit_events has rows, org_api has served
--    calls and something depends on it; removing it then is an outage, not a revert.
-- 3. Credentials issued through org_issue_credential stay in their tables, but nothing can resolve
--    them until this migration is re-applied.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM public.organization_audit_events) THEN
    RAISE EXCEPTION 'rollback refused: organization_audit_events has rows (org_api has been used)';
  END IF;
END
$guard$;

DROP FUNCTION IF EXISTS public.org_admin_list_audit_events(TEXT, INTEGER, TIMESTAMPTZ, BIGINT);
DROP FUNCTION IF EXISTS public.org_admin_count_pending_submissions(TEXT, TEXT);
DROP FUNCTION IF EXISTS public.org_admin_list_skill_metadata(TEXT, TEXT);
DROP FUNCTION IF EXISTS public.org_admin_list_company_workspaces(TEXT, TEXT);
DROP FUNCTION IF EXISTS public.org_admin_list_company_members(TEXT, TEXT);
DROP FUNCTION IF EXISTS public.org_admin_list_companies(TEXT);
DROP FUNCTION IF EXISTS public.org_api(TEXT, TEXT, TEXT, TEXT, JSONB);
DROP FUNCTION IF EXISTS public.org_action__count_pending_submissions(TEXT);
DROP FUNCTION IF EXISTS public.org_action__list_skill_metadata(TEXT);
DROP FUNCTION IF EXISTS public.org_action__list_company_workspaces(TEXT);
DROP FUNCTION IF EXISTS public.org_action__list_company_members(TEXT);
DROP FUNCTION IF EXISTS public.org_action__list_companies(TEXT);
DROP FUNCTION IF EXISTS public.org_action__provision_company(TEXT, TEXT, TEXT, TEXT, TEXT[]);
DROP FUNCTION IF EXISTS public.org_read__pending_submissions(TEXT);
DROP FUNCTION IF EXISTS public.org_read__skill_metadata(TEXT);
DROP FUNCTION IF EXISTS public.org_read__company_workspaces(TEXT);
DROP FUNCTION IF EXISTS public.org_read__company_members(TEXT);
DROP FUNCTION IF EXISTS public.org_read__companies(TEXT);
DROP FUNCTION IF EXISTS public.org_assert_admin(TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.org_assert_access(TEXT, TEXT, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.org_revoke_credential(TEXT);
DROP FUNCTION IF EXISTS public.org_issue_credential(TEXT, TEXT[], TIMESTAMPTZ, UUID);
DROP FUNCTION IF EXISTS public.org_resolve_credential(TEXT);
DROP FUNCTION IF EXISTS public.org_scoped_actions();
DROP FUNCTION IF EXISTS public.org_api_known_actions();

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261218000000';

COMMIT;
