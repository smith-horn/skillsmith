-- Rollback for 20261204000000_smi7325_recheck_deferrals.sql (SMI-7325)
--
-- ORDER: first set RECHECK_STUCK_ROW_MODE=off (gh variable set RECHECK_STUCK_ROW_MODE --body off --repo
-- smith-horn/skillsmith) and revert the SMI-7325 code. The stale sweep calls quarantine_skills_returning and has no
-- direct-update fallback, so with the function gone every sweep reports an error until the code is reverted.
--
-- DATA: recheck_deferrals holds the backoff state of every stuck live row (strikes, deferred_until, detail with
-- symlink targets and stored ref data). It is NOT recoverable once dropped, so the first statement copies it out.
-- Nothing in public.skills changes. Skills the stale sweep quarantined through quarantine_skills_returning stay
-- quarantined; to undo one run, see "Undoing one sweep run" below.
--
-- Run this file through the session pooler (./scripts/pooler-psql-session.sh), not inside BEGIN/COMMIT: the last
-- statement is DROP INDEX CONCURRENTLY, which cannot run in a transaction block, and \copy is a psql command.

\copy (SELECT * FROM public.recheck_deferrals) TO 'recheck_deferrals_backup.csv' WITH (FORMAT csv, HEADER true)

BEGIN;

DROP FUNCTION IF EXISTS public.recheck_record_deferrals(jsonb);
DROP FUNCTION IF EXISTS public.recheck_clear_deferrals(jsonb);
DROP FUNCTION IF EXISTS public.recheck_pass1_page(timestamptz, timestamptz, text, integer);
DROP FUNCTION IF EXISTS public.recheck_excluded_count(timestamptz);
DROP FUNCTION IF EXISTS public.quarantine_skills_returning(jsonb, text, jsonb);
DROP TABLE IF EXISTS public.recheck_deferrals;

COMMIT;

-- The index serves only recheck_pass1_page. Without it nothing else slows down.
DROP INDEX CONCURRENTLY IF EXISTS public.idx_skills_live_last_seen_id;

-- ---------------------------------------------------------------------------
-- Undoing one sweep run (only if the stale sweep's targeting itself must be reversed; the F6 change alone does not
-- alter which rows are targeted). The run's `op` and each row's before_reason are on its audit row:
--   SELECT metadata->>'op', metadata->'returned' FROM public.audit_logs
--    WHERE event_type = 'quarantine:stale_sweep' ORDER BY created_at DESC LIMIT 5;
-- Restore, per row, using that row's before_reason (NULL stays NULL), and remove only that run's finding:
--   UPDATE public.skills s
--      SET quarantined = false,
--          quarantine_reason = <before_reason from the audit row>,
--          security_findings = (SELECT COALESCE(jsonb_agg(f), '[]'::jsonb)
--                                 FROM jsonb_array_elements(s.security_findings) f
--                                WHERE f->>'op' IS DISTINCT FROM '<op>')
--    WHERE s.id = '<skill_id from the audit row>' AND s.quarantined
--      AND s.security_findings @> '[{"op":"<op>"}]';
-- A pre-existing 'stale' finding on the row (no op key) is kept.
-- ---------------------------------------------------------------------------
