-- Rollback for 20261215000001_smi7348_vacuum_overdue_monitor_pg_cron.sql
-- SMI-7348
--
-- Unschedules the vacuum-overdue-monitor cron job and drops the dispatch function. Safe to apply via
-- `supabase db execute --file`.
--
-- ============================================================================
-- WARNING -- READ BEFORE RUNNING
-- ============================================================================
--
-- 1. ORDER. Roll back in this order: THIS file first, then
--    20261215000000_smi7348_vacuum_overdue_state_down.sql.
-- 2. Reverting stops the vacuum-overdue monitor. Nothing else reports autovacuum falling behind
--    (SMI-7348), and no dead-man watches this job (SMI-7351), so a revert is silent. Treat it as an
--    incident with a follow-up, not a clean revert.
-- 3. The edge function is NOT removed (it auto-deploys); uncalled, it returns 401 without the
--    service-role bearer. The Vault secrets are NOT deleted.
-- 4. schema_version: the forward migration inserts no row (plan D11), so there is nothing to delete.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- Unschedule the cron job (idempotent -- only if registered).
SELECT cron.unschedule('vacuum-overdue-monitor')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'vacuum-overdue-monitor');

DROP FUNCTION IF EXISTS public.invoke_vacuum_overdue_monitor();

COMMIT;
