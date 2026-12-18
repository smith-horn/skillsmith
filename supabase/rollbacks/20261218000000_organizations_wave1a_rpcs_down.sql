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
-- 1. ORDER. Run 20261219000000_organizations_wave1a_owner_protocol_down.sql FIRST if that migration
--    is applied (the guard refuses otherwise), and run this BEFORE
--    20261217000000_organizations_wave1a_schema_down.sql, which refuses while these functions exist.
-- 2. REFUSES WHILE ANY ORGANIZATION STATE EXISTS: a row in any of the seven org tables (including
--    org_secret's), or an org-provisioned team. Once there is such state the layer is in use, and
--    removing it would strand that state with nothing able to read or change it.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $guard$
BEGIN
  -- Ordering: 20261219000000 (owner protocol) redefines org_api and adds three functions that call
  -- into this layer. Dropping org_api under it would strand them. Run its _down.sql first.
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace
              AND proname = ANY (ARRAY['org_owner__transfer', 'org_action__transfer_company_owner',
                                       'org_admin_transfer_company_owner']))
     OR EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261219000000') THEN
    RAISE EXCEPTION 'rollback refused: 20261219000000 is still applied; run 20261219000000_organizations_wave1a_owner_protocol_down.sql first';
  END IF;
  -- Refuse while ANY organization state exists, not only audit rows (cross-family review,
  -- 2026-12-17): audit rows are deletable, and org_issue_credential creates credentials without
  -- one. Removing the functions while such state exists strands it with nothing able to use it.
  IF EXISTS (SELECT 1 FROM public.organizations)
     OR EXISTS (SELECT 1 FROM public.organization_members)
     OR EXISTS (SELECT 1 FROM public.organization_companies)
     OR EXISTS (SELECT 1 FROM public.organization_credentials)
     OR EXISTS (SELECT 1 FROM org_secret.organization_credential_secrets)
     OR EXISTS (SELECT 1 FROM public.organization_audit_events)
     OR EXISTS (SELECT 1 FROM public.organization_agreements)
     OR EXISTS (SELECT 1 FROM public.teams WHERE provisioned_by_org_id IS NOT NULL) THEN
    RAISE EXCEPTION 'rollback refused: organization data exists; the RPC layer is in use';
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
