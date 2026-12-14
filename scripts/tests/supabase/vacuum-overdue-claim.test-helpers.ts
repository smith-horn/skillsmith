/**
 * SMI-7348: live-Postgres harness for the vacuum-overdue monitor's claim protocol and statistics RPC
 * (migration 20261215000000) and its dispatcher (20261215000001).
 *
 * CONNECTION (five-var convention): SMI7348_TEST_PGHOST/PORT/USER/PASSWORD/DATABASE. From the
 * worktree's dev container, against a throwaway Postgres (14 or later) reachable as
 * `host.docker.internal`; the database is rebuilt from scratch on every run, so never point it at
 * anything real:
 *
 *   docker run -d --rm --name smi7348-pg-test -e POSTGRES_PASSWORD=testpass \
 *     -e POSTGRES_DB=postgres -p 15731:5432 postgres:17.6
 *   ./scripts/worktree-docker.sh exec -- env SMI7348_TEST_PGHOST=host.docker.internal \
 *     SMI7348_TEST_PGPORT=15731 SMI7348_TEST_PGUSER=postgres SMI7348_TEST_PGPASSWORD=testpass \
 *     SMI7348_TEST_PGDATABASE=postgres npx vitest run scripts/tests/supabase/vacuum-overdue-claim
 *
 * REAL vs STUBBED. REAL (read verbatim from the repo at run time): migrations A and B in full (so this
 * suite also proves they apply and pass their own smoke blocks), and the three state functions again
 * via `extractLatestFunction` (so a later migration redefining one is the body under test, not a stale
 * copy). STUBBED: the Supabase-only schemas `cron`, `vault` and `net` (a job table, a secrets table, an
 * http_post that records its arguments). The `CREATE EXTENSION pg_net` line of migration B is the one
 * statement removed, because the stock image has no pg_net; the removal is asserted to have happened.
 * The watched tables are created per test as fixtures (the stats function reads the real catalog).
 *
 * Hosted Supabase grants EXECUTE on every new function AND ALL on every new table to
 * anon/authenticated/service_role by default. Both defaults are emulated: without them the
 * migrations' REVOKEs would have nothing to revoke and their tests could not bite.
 *
 * TIME IS NEVER PASSED IN. Each time-dependent arm seeds and calls inside ONE transaction (`inTxn`),
 * so `now()` is the same instant for the seed and every call and the 24h and 2h boundaries are exact.
 *
 * @module scripts/tests/supabase/vacuum-overdue-claim.test-helpers
 */

import { join } from 'node:path'
import { extractLatestFunction, type TestConn, type PsqlSession } from './pg-session.ts'
import { readUnlocked } from '../lib/git-crypt-lock.ts'

export { PsqlSession, type TestConn } from './pg-session.ts'

export const MIG_A = '20261215000000_smi7348_vacuum_overdue_state.sql'
export const MIG_B = '20261215000001_smi7348_vacuum_overdue_monitor_pg_cron.sql'
const LABEL = 'SMI-7348'

export const STATE_FNS = [
  'vacuum_overdue_stats',
  'claim_vacuum_overdue_alerts',
  'settle_vacuum_overdue_alert',
] as const
export const WATCHED = [
  'skills',
  'skill_transformations',
  'skills_category_rank',
  'skill_categories',
  'skills_search_tiered',
] as const

// ============================================================================
// Connection env
// ============================================================================

export function testConnFromEnv(env: NodeJS.ProcessEnv = process.env): TestConn | null {
  const host = env.SMI7348_TEST_PGHOST
  const port = env.SMI7348_TEST_PGPORT
  const user = env.SMI7348_TEST_PGUSER
  const password = env.SMI7348_TEST_PGPASSWORD
  const database = env.SMI7348_TEST_PGDATABASE
  if (!host || !port || !user || !password || !database) return null
  return { host, port, user, password, database }
}

export const noLiveTestPg = !testConnFromEnv()

if (noLiveTestPg) {
  console.warn(
    '[smi7348-vacuum-overdue] no live test Postgres configured (SMI7348_TEST_PGHOST/PORT/USER/' +
      'PASSWORD/DATABASE unset), so the live-Postgres half of this suite (.pg.test.ts) will SKIP. ' +
      'The PG-free assertions live in the sibling .structural.test.ts. The skipped half is the ' +
      'ONLY coverage that executes the shipped claim/settle/stats bodies.'
  )
}

export function requireTestConn(): TestConn {
  const conn = testConnFromEnv()
  if (!conn) throw new Error('SMI-7348: no live test Postgres configured (SMI7348_TEST_PG*).')
  return conn
}

export const readMigration = (file: string): string =>
  readUnlocked(join(process.cwd(), 'supabase/migrations', file))

/** Migration B without its pg_net line; asserts the line existed so the strip cannot be a no-op. */
export function migrationBForHarness(): string {
  const src = readMigration(MIG_B)
  const stripped = src.replace(/^CREATE EXTENSION IF NOT EXISTS pg_net[^;]*;/m, '-- (pg_net stub)')
  if (stripped === src)
    throw new Error('migration B no longer contains the pg_net CREATE EXTENSION')
  return stripped
}

// ============================================================================
// Schema
// ============================================================================

const FIXTURE_TABLES = WATCHED.map((t) => `public.${t}`).join(', ')

export function baseSchemaSql(): string {
  return `
RESET ROLE;
SET TIME ZONE 'UTC';
DO $roles$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $roles$;

DROP SCHEMA IF EXISTS cron CASCADE;
DROP SCHEMA IF EXISTS vault CASCADE;
DROP SCHEMA IF EXISTS net CASCADE;
DROP SCHEMA IF EXISTS extensions CASCADE;
DROP TABLE IF EXISTS ${FIXTURE_TABLES}, public.vacuum_overdue_alert_state CASCADE;
DO $drop$ DECLARE r RECORD; BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('invoke_vacuum_overdue_monitor', '${STATE_FNS.join("', '")}')
  LOOP EXECUTE 'DROP FUNCTION ' || r.sig || ' CASCADE'; END LOOP;
END $drop$;

-- Hosted Supabase defaults, both kinds.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;

CREATE SCHEMA extensions;
CREATE SCHEMA cron;
CREATE TABLE cron.job (jobid SERIAL PRIMARY KEY, jobname TEXT UNIQUE, schedule TEXT, command TEXT,
  username TEXT DEFAULT current_user, active BOOLEAN DEFAULT true);
CREATE FUNCTION cron.schedule(job_name TEXT, schedule TEXT, command TEXT) RETURNS BIGINT
  LANGUAGE sql AS $s$ INSERT INTO cron.job (jobname, schedule, command)
    VALUES (job_name, schedule, command) RETURNING jobid::bigint $s$;
CREATE FUNCTION cron.unschedule(job_name TEXT) RETURNS BOOLEAN
  LANGUAGE sql AS $u$ DELETE FROM cron.job WHERE jobname = job_name RETURNING true $u$;
CREATE SCHEMA vault;
CREATE TABLE vault.decrypted_secrets (name TEXT, decrypted_secret TEXT);
CREATE SCHEMA net;
CREATE TABLE net.calls (url TEXT, headers JSONB, body JSONB, timeout_ms INT);
CREATE FUNCTION net.http_post(url TEXT, headers JSONB, body JSONB, timeout_milliseconds INT DEFAULT 5000) RETURNS BIGINT
  LANGUAGE sql AS $h$ INSERT INTO net.calls VALUES (url, headers, body, timeout_milliseconds) RETURNING 1::bigint $h$;
`
}

/** The three state functions again from the LATEST migration defining each (CREATE OR REPLACE keeps ACLs). */
export function latestStateFunctionsSql(): string {
  return STATE_FNS.map((f) => extractLatestFunction(`public.${f}`, LABEL)).join('\n\n')
}

/** Per-test reset: no state rows, no fixture tables, no vault secrets, no recorded calls. */
export function fixtureSql(): string {
  return `
RESET ROLE;
SET TIME ZONE 'UTC';
DELETE FROM vacuum_overdue_alert_state;
DROP TABLE IF EXISTS ${FIXTURE_TABLES} CASCADE;
DELETE FROM vault.decrypted_secrets;
DELETE FROM net.calls;
`
}

/** The harness's build: base stubs, migration A, latest bodies, migration B (pg_net line stubbed). */
export function buildSql(migrationA: string = readMigration(MIG_A)): string {
  return [baseSchemaSql(), migrationA, latestStateFunctionsSql(), migrationBForHarness()].join('\n')
}

// ============================================================================
// Call + read helpers
// ============================================================================

export const SKILLS = 'skills'
export const CATS = 'skill_categories'
export const WRONG_TOKEN = '00000000-0000-0000-0000-00000000dead'

export const q = (s: string): string => `'${s.replace(/'/g, "''")}'`
const arr = (names: string[]): string => `ARRAY[${names.map(q).join(', ')}]::text[]`

/** One labelled line: the names this call claimed, in name order. */
export const claim = (names: string[], live = false): string =>
  `SELECT 'claim=' || coalesce(string_agg(c.out_relname, ',' ORDER BY c.out_relname), '') ` +
  `FROM public.claim_vacuum_overdue_alerts(${arr(names)}, ${live}) AS c;`

/** Claim into a temp table `tmp` (so a later settle can use the returned token), then print the names. */
export const claimInto = (tmp: string, names: string[], live = false): string =>
  `DROP TABLE IF EXISTS pg_temp.${tmp};\n` +
  `CREATE TEMP TABLE ${tmp} AS SELECT * FROM public.claim_vacuum_overdue_alerts(${arr(names)}, ${live});\n` +
  `SELECT 'claim=' || coalesce(string_agg(t.out_relname, ',' ORDER BY t.out_relname), '') FROM ${tmp} t;`

const tokenOf = (tmp: string, name: string): string =>
  `(SELECT t.out_claim_token FROM ${tmp} t WHERE t.out_relname = ${q(name)})`

export const settle = (tmp: string, name: string, outcome: string): string =>
  `SELECT 'settle=' || public.settle_vacuum_overdue_alert(${q(name)}, ${tokenOf(tmp, name)}, ${q(outcome)});`

export const settleWith = (name: string, token: string, outcome: string): string =>
  `SELECT 'settle=' || public.settle_vacuum_overdue_alert(${q(name)}, ${q(token)}::uuid, ${q(outcome)});`

/** `ago` is a SQL interval literal body, e.g. "24 hours 1 microsecond". */
export const seedRow = (name: string, ago: string | null, outcome: string | null): string =>
  `INSERT INTO vacuum_overdue_alert_state (relname, last_alerted_at, last_outcome) VALUES ` +
  `(${q(name)}, ${ago === null ? 'NULL' : `now() - interval ${q(ago)}`}, ${outcome === null ? 'NULL' : q(outcome)});`
export const seedClaimed = (name: string, ago: string): string =>
  `UPDATE vacuum_overdue_alert_state SET claim_token = ${q(WRONG_TOKEN)}::uuid, ` +
  `claimed_at = now() - interval ${q(ago)} WHERE relname = ${q(name)};`

/** One labelled line describing a state row, computed by Postgres in the same transaction. */
export const rowState = (name: string): string =>
  `SELECT 'row[${name}]=' || coalesce((SELECT 'token=' || (claim_token IS NOT NULL) ` +
  `|| ',alerted=' || (last_alerted_at IS NOT NULL) || ',outcome=' || coalesce(last_outcome, 'null') ` +
  `FROM vacuum_overdue_alert_state WHERE relname = ${q(name)}), 'absent');`

/** Run statements in ONE transaction that is always rolled back. Returns Postgres's output lines. */
export async function inTxn(
  ctl: PsqlSession,
  stmts: string[]
): Promise<{ lines: string[]; stderr: string }> {
  const res = await ctl.send(`BEGIN;\n${stmts.join('\n')}\nROLLBACK;`)
  return { lines: res.stdout.split('\n').filter((l) => l.length > 0), stderr: res.stderr }
}

/** Same, but the statements are expected to RAISE; the txn is rolled back either way. */
export async function inTxnExpectingError(
  ctl: PsqlSession,
  stmts: string[]
): Promise<{ state: string | null; stderr: string }> {
  const res = await ctl.send(`BEGIN;\n${stmts.join('\n')}\nROLLBACK;`)
  return { state: sqlstate(res), stderr: res.stderr }
}

export function sqlstate(res: { stderr: string }): string | null {
  const m = /ERROR:\s+([0-9A-Z]{5}):/.exec(res.stderr)
  return m ? m[1] : null
}

export async function scalarQuery(ctl: PsqlSession, sql: string): Promise<string> {
  const res = await ctl.send(sql)
  const line = res.stdout.split('\n').find((l) => l.length > 0)
  if (line === undefined) throw new Error(`no scalar returned for: ${sql}\nstderr: ${res.stderr}`)
  return line
}

/** Shared by the arm modules. */
export interface Ctx {
  ctl: () => PsqlSession
  /** A second and third independent session, for the interleaving arms. */
  s1: () => PsqlSession
  s2: () => PsqlSession
}
