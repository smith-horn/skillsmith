-- Rollback for 20261202000000_smi7308_skills_live_last_seen_index.sql (SMI-7308)
--
-- No data loss: this drops an index only. Afterwards the indexer recheck pass-1 query falls back to
-- idx_skills_last_seen_at plus a row filter, which measured 32 s on prod (2026-12-02) and exceeds
-- PostgREST's 8 s statement timeout, so scheduled recheck runs fail again.
--
-- CONCURRENTLY cannot run inside a transaction block: run this file through the session pooler
-- (./scripts/pooler-psql-session.sh), not inside BEGIN/COMMIT.

DROP INDEX CONCURRENTLY IF EXISTS public.idx_skills_live_last_seen_at;
