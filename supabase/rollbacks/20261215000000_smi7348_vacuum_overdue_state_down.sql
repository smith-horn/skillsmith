-- Rollback for 20261215000000_smi7348_vacuum_overdue_state.sql
-- SMI-7348
--
-- Drops the three functions, then the state table. Safe to apply via `supabase db execute --file`.
--
-- ============================================================================
-- WARNING -- READ BEFORE RUNNING
-- ============================================================================
--
-- 1. ORDER. Run 20261215000001_smi7348_vacuum_overdue_monitor_pg_cron_down.sql FIRST. While the
--    hourly job is scheduled and this migration is gone, the edge function's statistics call fails
--    every tick (it audits the failure, returns 500 and sends nothing).
-- 2. DESTRUCTIVE. The state table is dropped with its rows: every per-table dedup window is lost.
--    Re-applying the forward migration starts every table with no recorded alert, so a table that is
--    still overdue alerts again immediately.
-- 3. Reverting leaves the monitor without its dedup state. Do not leave the cron job scheduled.
-- 4. schema_version: the forward migration inserts no row (plan D11), so there is nothing to delete.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DROP FUNCTION IF EXISTS public.settle_vacuum_overdue_alert(TEXT, UUID, TEXT);
DROP FUNCTION IF EXISTS public.claim_vacuum_overdue_alerts(TEXT[], BOOLEAN);
DROP FUNCTION IF EXISTS public.vacuum_overdue_stats();

DROP TABLE IF EXISTS public.vacuum_overdue_alert_state;

COMMIT;
