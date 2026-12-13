-- Rollback for 20261213000000_smi7348_skills_autovacuum_tuning.sql (SMI-7348)
--
-- Returns public.skills to the cluster autovacuum defaults (vacuum at 20% dead rows, analyze at 10% changed rows).
-- Catalog-only; takes ShareUpdateExclusiveLock on skills (measured on staging 2026-12-13), which does not block
-- reads or indexer writes. Fails fast after 3 s if a VACUUM, ANALYZE or CREATE INDEX CONCURRENTLY holds the table.
--
-- WARNING: with the defaults, skills went 9 days without a vacuum on the smaller compute size, and a query over old
-- live rows slowed from 8.1 s to 55 s (SMI-7348). Break-glass only.

BEGIN;

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

ALTER TABLE public.skills RESET (
  autovacuum_vacuum_scale_factor,
  autovacuum_analyze_scale_factor
);

COMMIT;
