/**
 * SMI-7348 -- the PG-FREE half of the vacuum-overdue monitor's database suite. It reads migration and
 * rollback text only, carries no Postgres gate and runs everywhere. Its one gate is the git-crypt lock
 * state (SMI-5984): the suite is wrapped in `describeDecrypted`, so on a DECLARED locked checkout it
 * registers a skipped suite, and an UNDECLARED lock throws, so a real unlock failure cannot hide inside
 * a skip. Every read goes through `readDecrypted` (scripts/tests/lib/git-crypt-lock.ts).
 *
 * THIS IS A TRIPWIRE, NOT A SECURITY PROOF. Text checks are lexical stand-ins for properties only the
 * live-Postgres half (vacuum-overdue-claim.pg.test.ts) proves. Each check is paired with a
 * known-negative: the same predicate run on a deliberately broken copy of the text must FAIL, so a
 * predicate that cannot see the thing it guards cannot pass silently.
 *
 * @module scripts/tests/supabase/vacuum-overdue-monitor.structural
 */

import { expect, it } from 'vitest'
import { describeDecrypted, readDecrypted } from '../lib/git-crypt-lock.ts'
import { allMigrationFiles } from '../lib/migration-text-guards.ts'
import { stripComments } from '../lib/sql-statement-guards.ts'

const MIG_A = '20261215000000_smi7348_vacuum_overdue_state.sql'
const MIG_B = '20261215000001_smi7348_vacuum_overdue_monitor_pg_cron.sql'
const DOWN_A = '20261215000000_smi7348_vacuum_overdue_state_down.sql'
const DOWN_B = '20261215000001_smi7348_vacuum_overdue_monitor_pg_cron_down.sql'
const PATH_A = `supabase/migrations/${MIG_A}`
const PATH_B = `supabase/migrations/${MIG_B}`
const PATH_DOWN_A = `supabase/rollbacks/${DOWN_A}`
const PATH_DOWN_B = `supabase/rollbacks/${DOWN_B}`

const TABLE = 'vacuum_overdue_alert_state'
const JOB = 'vacuum-overdue-monitor'
const DISPATCHER = 'invoke_vacuum_overdue_monitor'
const WATCHED = [
  'skills',
  'skill_transformations',
  'skills_category_rank',
  'skill_categories',
  'skills_search_tiered',
]
const STATS_COLUMNS = [
  'out_relname',
  'out_state',
  'out_n_dead_tup',
  'out_reltuples',
  'out_vac_threshold',
  'out_vac_scale',
  'out_effective_threshold',
  'out_ratio',
  'out_autovacuum_enabled',
  'out_reloption_parse_error',
  'out_last_vacuum',
  'out_last_autovacuum',
  'out_stats_reset',
  'out_stale_claim',
]
/** Function name -> argument list exactly as the REVOKE / GRANT statements spell it. */
const FNS: Record<string, string> = {
  vacuum_overdue_stats: '',
  claim_vacuum_overdue_alerts: 'TEXT\\[\\], BOOLEAN',
  settle_vacuum_overdue_alert: 'TEXT, UUID, TEXT',
}
const STATE_FNS = Object.keys(FNS)
const ROLES = 'FROM PUBLIC, anon, authenticated'

function load(path: string): string {
  const text = readDecrypted(path)
  // describeDecrypted already skipped a declared lock, so a null here is a mixed tree: an infra failure.
  if (text === null) throw new Error(`${path} is git-crypt ciphertext inside a decrypted suite`)
  return text
}

/** One `CREATE OR REPLACE FUNCTION public.<name>(...) ... $function$ ... $function$` block. */
function fnText(sql: string, name: string): string {
  const start = sql.search(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\s*\\(`))
  if (start < 0) throw new Error(`${name} is not defined`)
  const open = sql.indexOf('$function$', start)
  const close = sql.indexOf('$function$', open + '$function$'.length)
  if (open < 0 || close < 0) throw new Error(`${name} has no $function$ body`)
  return sql.slice(start, close + '$function$'.length)
}

const args = (fn: string) =>
  new RegExp(`FUNCTION public\\.\\w+\\(([^)]*)\\)\\s*RETURNS`).exec(fn)?.[1]

const revokeRe = (name: string, sig: string) =>
  new RegExp(`REVOKE EXECUTE ON FUNCTION public\\.${name}\\(${sig}\\)\\s+${ROLES};`)
const grantRe = (name: string, sig: string) =>
  new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${name}\\(${sig}\\)\\s+TO service_role;`)

/** Names the body calls without `pg_catalog.` (the D6 qualification rule). Empty means clean. */
const UNQUALIFIED_CALLS =
  /(?<![\w.])(unnest|split_part|current_setting|current_database|now|round|gen_random_uuid)\s*\(/g
const UNQUALIFIED_RELS = /(?<![\w.])(pg_class|pg_stat_user_tables|pg_stat_database)\b/g
const STATE_REF = /(?<![\w.])vacuum_overdue_alert_state\b/g
function unqualified(body: string): string[] {
  const unqualifiedRel = (body.match(UNQUALIFIED_RELS) ?? []).map((m) => m)
  const unqualifiedFn = [...body.matchAll(UNQUALIFIED_CALLS)].map((m) => m[1])
  // The state table is public-qualified everywhere; `public.` precedes it, so a bare hit is a miss.
  const bareState = body.match(STATE_REF) ?? []
  return [...unqualifiedFn, ...unqualifiedRel, ...bareState]
}

const watchedList = (body: string): string[] => {
  const arr = /v_watched\s+CONSTANT\s+TEXT\[\]\s*:=\s*ARRAY\[([^\]]*)\]/.exec(body)?.[1] ?? ''
  return [...arr.matchAll(/'([a-z_]+)'/g)].map((m) => m[1])
}

const returnsTableColumns = (fn: string): string[] =>
  (/RETURNS TABLE \(([\s\S]*?)\)\s*LANGUAGE/.exec(fn)?.[1] ?? '')
    .split(',')
    .map((c) => c.trim().split(/\s+/)[0])
    .filter((c) => c.length > 0)

/** The THEN-labels of the state CASE, in written order. */
const stateOrder = (stats: string): string[] => {
  const kase = /CASE WHEN k\.reloid IS NULL[\s\S]*?ELSE 'ok' END/.exec(stats)?.[0] ?? ''
  return [...kase.matchAll(/THEN '(\w+)'/g)].map((m) => m[1])
}

const SCHEDULE_CALL =
  /cron\.schedule\(\s*'vacuum-overdue-monitor',\s*'37 \* \* \* \*',\s*\$\$SELECT public\.invoke_vacuum_overdue_monitor\(\)\$\$\s*\);/

describeDecrypted(
  [PATH_A, PATH_B],
  'SMI-7348 -- vacuum-overdue state + dispatcher migrations (PG-free)',
  () => {
    const rawA = load(PATH_A)
    const rawB = load(PATH_B)
    const a = stripComments(rawA)
    const b = stripComments(rawB)
    const stats = fnText(a, 'vacuum_overdue_stats')
    const claim = fnText(a, 'claim_vacuum_overdue_alerts')
    const settle = fnText(a, 'settle_vacuum_overdue_alert')

    it('presence: the corpus holds both migrations and their paired rollbacks, none empty', () => {
      const files = allMigrationFiles()
      expect(files, 'migration A is in the corpus').toContain(MIG_A)
      expect(files, 'migration B is in the corpus').toContain(MIG_B)
      for (const [name, text] of [
        [MIG_A, rawA],
        [MIG_B, rawB],
        [DOWN_A, load(PATH_DOWN_A)],
        [DOWN_B, load(PATH_DOWN_B)],
      ] as const)
        expect(text.length, `${name} is not empty`).toBeGreaterThan(500)
      expect(MIG_A < MIG_B, 'A applies before B').toBe(true)
    })

    it('D11: no schema_version row, and every file takes the 3s lock and 30s statement timeouts', () => {
      for (const [name, text] of [
        [MIG_A, a],
        [MIG_B, b],
        [DOWN_A, stripComments(load(PATH_DOWN_A))],
        [DOWN_B, stripComments(load(PATH_DOWN_B))],
      ] as const) {
        expect(text, `${name}: no schema_version write`).not.toMatch(/schema_version/)
        expect(text, `${name}: lock_timeout`).toMatch(/SET LOCAL lock_timeout = '3s';/)
        expect(text, `${name}: statement_timeout`).toMatch(/SET LOCAL statement_timeout = '30s';/)
        expect(text, `${name}: one transaction`).toMatch(/^\s*BEGIN;[\s\S]*COMMIT;\s*$/m)
      }
    })

    it('the state table: RLS on, no policy, ALL revoked from every API role, both Check 77 markers', () => {
      expect(a).toMatch(
        new RegExp(
          `CREATE TABLE IF NOT EXISTS public\\.${TABLE} \\(\\s*relname\\s+TEXT\\s+PRIMARY KEY`
        )
      )
      expect(a).toMatch(new RegExp(`ALTER TABLE public\\.${TABLE} ENABLE ROW LEVEL SECURITY;`))
      const revoke = new RegExp(
        `REVOKE ALL ON TABLE public\\.${TABLE}\\s+FROM PUBLIC, anon, authenticated, service_role;`
      )
      expect(a).toMatch(revoke)
      expect(a, 'known-negative: dropping service_role from the REVOKE is visible').not.toMatch(
        new RegExp(revoke.source.replace(', service_role', ''))
      )
      expect(a).not.toMatch(/CREATE POLICY/)
      expect(a).not.toMatch(new RegExp(`GRANT [A-Z, ]+ ON (TABLE )?public\\.${TABLE}`))
      // The markers are comments, so they are read from the raw text, each alone on its line.
      for (const kind of ['service_role', 'clients'])
        expect(rawA, `${kind} marker`).toMatch(
          new RegExp(`^-- audit:check-77-ack ${kind} none public\\.${TABLE}: \\S.{17,}$`, 'm')
        )
    })

    it.each(STATE_FNS)(
      '%s: SECURITY DEFINER, exact search_path, service_role only, no timestamp argument',
      (name) => {
        const body = fnText(a, name)
        expect(body, 'positive control: the slice is the function').toContain(`public.${name}(`)
        expect(body).toMatch(/\bSECURITY DEFINER\b/)
        expect(body).toMatch(/SET search_path = pg_catalog, public, pg_temp\n/)
        expect(args(body), 'argument list parsed').toBeDefined()
        expect(args(body), 'no timestamp parameter').not.toMatch(/TIMESTAMP/i)
        expect(a).toMatch(revokeRe(name, FNS[name]))
        expect(a).toMatch(grantRe(name, FNS[name]))
        expect(a).not.toMatch(
          new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${name}[^;]*(anon|authenticated|PUBLIC)`)
        )
        expect(unqualified(body), 'every reference is schema-qualified').toEqual([])
      }
    )

    it('known-negatives: a removed revoke, an unqualified call and a bare state reference are all visible', () => {
      const noRevoke = a.replace(
        revokeRe('claim_vacuum_overdue_alerts', FNS.claim_vacuum_overdue_alerts),
        ''
      )
      expect(noRevoke).not.toMatch(
        revokeRe('claim_vacuum_overdue_alerts', FNS.claim_vacuum_overdue_alerts)
      )
      expect(noRevoke, 'the other revokes survive the mutation').toMatch(
        revokeRe('settle_vacuum_overdue_alert', FNS.settle_vacuum_overdue_alert)
      )
      expect(claim, 'positive control: the claim calls pg_catalog.now()').toContain(
        'pg_catalog.now()'
      )
      expect(unqualified(claim.replace('pg_catalog.now()', 'now()'))).toEqual(['now'])
      expect(
        unqualified(
          claim.replace('public.vacuum_overdue_alert_state', 'vacuum_overdue_alert_state')
        )
      ).toEqual(['vacuum_overdue_alert_state'])
      expect(unqualified(stats.replace('pg_catalog.pg_class', 'pg_class'))).toEqual(['pg_class'])
    })

    it('the RETURNS TABLE columns all carry the out_ prefix (P-3); the stats columns are exactly the plan list', () => {
      expect(returnsTableColumns(stats)).toEqual(STATS_COLUMNS)
      expect(returnsTableColumns(claim)).toEqual(['out_relname', 'out_claim_token'])
      expect(
        returnsTableColumns(stats.replace('out_state ', 'state ')),
        'known-negative'
      ).not.toEqual(STATS_COLUMNS)
    })

    it('D4: the watched list is the same five names in the stats and claim functions; the claim raises 22023 outside it', () => {
      expect(watchedList(stats)).toEqual(WATCHED)
      expect(watchedList(claim)).toEqual(WATCHED)
      expect(watchedList(stats.replace("'skill_categories'", "'skill_categoriez'"))).not.toEqual(
        WATCHED
      )
      expect(claim).toMatch(/u\.n <> ALL \(v_watched\)/)
      expect(claim).toMatch(/names a table outside the watched list' USING ERRCODE = '22023'/)
    })

    it('D3: one CASE in the fixed order, the ceiling is skills-only at 60000, the overdue factor is 1.5', () => {
      expect(stateOrder(stats)).toEqual(['missing', 'disabled', 'ceiling', 'unanalyzed', 'overdue'])
      const swapped = stats
        .replace("THEN 'ceiling'", "THEN 'XX'")
        .replace("THEN 'unanalyzed'", "THEN 'ceiling'")
      expect(stateOrder(swapped), 'known-negative: a reordered CASE is visible').not.toEqual([
        'missing',
        'disabled',
        'ceiling',
        'unanalyzed',
        'overdue',
      ])
      expect(stats).toMatch(/v_skills_dead_ceiling\s+CONSTANT BIGINT\s*:= 60000;/)
      expect(stats).toMatch(
        /WHEN k\.relname = 'skills' AND k\.dead >= v_skills_dead_ceiling THEN 'ceiling'/
      )
      expect(stats).toMatch(/v_overdue_factor\s+CONSTANT NUMERIC\s*:= 1\.5;/)
      expect(stats).toMatch(/k\.dead >= v_overdue_factor \* k\.eff THEN 'overdue'/)
      expect(stats).toMatch(/WHEN k\.reltuples < 0\s+THEN 'unanalyzed'/)
      expect(stats).toMatch(/ELSE 'ok' END/)
    })

    it('D6: reloptions are parsed by exact key, cast only after the numeric regex, boolean read as false/off/0', () => {
      for (const key of [
        'autovacuum_vacuum_threshold',
        'autovacuum_vacuum_scale_factor',
        'autovacuum_enabled',
      ])
        expect(stats.split(`split_part(o, '=', 1) = '${key}'`).length - 1, `${key} read once`).toBe(
          1
        )
      expect(stats).toMatch(
        /CASE WHEN r\.raw_thr ~ v_option_re THEN r\.raw_thr::NUMERIC ELSE v_global_thr END/
      )
      expect(stats).toMatch(
        /CASE WHEN r\.raw_scale ~ v_option_re THEN r\.raw_scale::NUMERIC ELSE v_global_scale END/
      )
      expect(stats).toMatch(
        /btrim\(r\.raw_enabled\) ~\* v_bool_re\s+THEN NOT pg_catalog\.btrim\(r\.raw_enabled\)::BOOLEAN/
      )
      expect(stats, 'F3: the old exact-string read is gone').not.toMatch(/raw_enabled IN \('false'/)
      expect(stats, 'F3: an unparseable boolean sets the parse error').toMatch(
        /r\.raw_enabled IS NOT NULL AND pg_catalog\.btrim\(r\.raw_enabled\) !~\* v_bool_re/
      )
      expect(stats).toMatch(/AS parse_error/)
      expect(stats).toMatch(/c\.relnamespace = 'public'::pg_catalog\.regnamespace/)
      expect(stats).toMatch(
        /LEFT JOIN pg_catalog\.pg_stat_user_tables AS s ON s\.relid = p\.reloid/
      )
    })

    /** The SQL literal of a `v_x CONSTANT TEXT := '...';` declaration, as a JS RegExp. */
    const sqlRegex = (body: string, name: string, flags = ''): RegExp => {
      const lit = new RegExp(`${name}\\s+CONSTANT TEXT\\s+:= '([^']*)';`).exec(body)?.[1]
      if (lit === undefined) throw new Error(`${name} literal not found`)
      return new RegExp(lit, flags)
    }

    it('F5: the numeric reloption regex accepts .05 and 5e-2 and still rejects malformed values', () => {
      const re = sqlRegex(stats, 'v_option_re')
      for (const ok of ['0.2', '5', '.05', '5e-2', '5E+3', '5.', '100'])
        expect(re.test(ok), `accepts ${ok}`).toBe(true)
      for (const bad of ['', '.', 'e5', '5e', '-1', '0.2.3', 'abc', '1e9999', '5 '])
        expect(re.test(bad), `rejects ${JSON.stringify(bad)}`).toBe(false)
      // Known-negative: the pre-fix pattern cannot see the new forms, so this predicate can fail.
      const oldRe = /^[0-9]+(\.[0-9]+)?$/
      expect(oldRe.test('.05') || oldRe.test('5e-2')).toBe(false)
    })

    it('F3: autovacuum_enabled is read as a Postgres boolean literal, case-insensitively, else parse error', () => {
      const re = sqlRegex(stats, 'v_bool_re', 'i')
      for (const f of ['false', 'FALSE', 'f', 'fa', 'off', 'of', 'no', 'n', '0'])
        expect(re.test(f), `accepts ${f}`).toBe(true)
      for (const t of ['true', 'on', 'yes', 'y', 't', '1'])
        expect(re.test(t), `accepts ${t}`).toBe(true)
      for (const bad of ['o', '', 'nope', 'disabled', '2', 'falsey', 'ofx'])
        expect(re.test(bad), `rejects ${JSON.stringify(bad)}`).toBe(false)
      // Known-negative: a regex that drops the 'of' prefix is visible to this predicate.
      expect(
        new RegExp(re.source.replace('|of|', '|'), 'i').test('of'),
        'known-negative: dropping of is visible'
      ).toBe(false)
      expect(stats).toMatch(/pg_catalog\.btrim\(r\.raw_enabled\)::BOOLEAN/)
    })

    it('F4: overdue needs a positive effective threshold; F8: the disabled branch tests NOT v_global_on', () => {
      expect(stats).toMatch(
        /WHEN k\.eff IS NOT NULL AND k\.eff > 0 AND k\.dead >= v_overdue_factor \* k\.eff THEN 'overdue'/
      )
      expect(
        stats.replace(' AND k.eff > 0', ''),
        'known-negative: removing the guard is visible'
      ).not.toMatch(/k\.eff > 0 AND k\.dead/)
      expect(stats).toMatch(/WHEN NOT v_global_on OR k\.tbl_disabled\s+THEN 'disabled'/)
      expect(
        stats.replace('NOT v_global_on OR ', ''),
        'known-negative: dropping the global test is visible'
      ).not.toMatch(/WHEN NOT v_global_on OR k\.tbl_disabled/)
      expect(stats).toMatch(
        /v_global_on\s+BOOLEAN := pg_catalog\.current_setting\('autovacuum'\) = 'on';/
      )
    })

    it('F10: the header says settle matches relname AND token, never "token only"', () => {
      expect(rawA).toMatch(/settle a claim, matched on relname AND the claim token/)
      expect(rawA).not.toMatch(/token only/)
    })

    it('F9: the dispatcher passes a 60000 ms pg_net timeout, and the harness stub accepts the named parameter', () => {
      expect(b).toMatch(/body\s+:= '\{\}'::jsonb,\s+timeout_milliseconds := 60000\s+\);/)
      expect(b.replace('timeout_milliseconds := 60000', ''), 'known-negative').not.toMatch(
        /timeout_milliseconds := 60000/
      )
      const helpers = load('scripts/tests/supabase/vacuum-overdue-claim.test-helpers.ts')
      expect(helpers, 'presence: the stub is read').toContain('CREATE FUNCTION net.http_post(')
      expect(helpers).toMatch(/net\.http_post\([^)]*timeout_milliseconds INT/)
    })

    it('P-5 claim: sorted per-name loop, named conflict target, strict 24h and 2h comparisons, p_live over shadow', () => {
      expect(claim).toMatch(/ORDER BY d\.n COLLATE "C"\s+LOOP/)
      expect(
        claim.replace(/ORDER BY d\.n COLLATE "C"/, ''),
        'known-negative: ORDER BY removed'
      ).not.toMatch(/ORDER BY d\.n COLLATE "C"/)
      expect(claim).toMatch(/ON CONFLICT \(relname\) DO UPDATE/)
      expect(claim, 'no bare ON CONFLICT').not.toMatch(/ON CONFLICT\s+DO\b/)
      expect(claim).toMatch(
        /WHERE \(st\.claim_token IS NULL OR st\.claimed_at < pg_catalog\.now\(\) - interval '2 hours'\)/
      )
      expect(claim).toMatch(/st\.last_alerted_at < pg_catalog\.now\(\) - interval '24 hours'/)
      expect(claim).toMatch(/OR \(p_live AND st\.last_outcome = 'shadow'\)/)
      expect(claim, 'no <= comparison').not.toMatch(/<=/)
      expect(claim).toMatch(/RETURNING st\.claim_token INTO v_token;/)
      expect(claim).toMatch(/v_token := NULL;/)
      expect(claim).toMatch(/RETURN NEXT;/)
      expect(claim).toMatch(
        /RAISE EXCEPTION 'p_relnames and p_live are required' USING ERRCODE = '22023'/
      )
      expect(claim.replace('ON CONFLICT (relname) DO UPDATE', 'ON CONFLICT DO UPDATE')).toMatch(
        /ON CONFLICT\s+DO\b/
      )
    })

    it('P-5 settle: matched on relname and token, failed keeps last_alerted_at and last_outcome, outcome validated', () => {
      expect(settle).toMatch(
        /WHERE st\.relname = p_relname\s+AND st\.claim_token = p_token\s+RETURNING true INTO v_matched;/
      )
      expect(settle).toMatch(
        /last_alerted_at = CASE WHEN p_outcome = 'failed' THEN st\.last_alerted_at/
      )
      expect(settle).toMatch(
        /last_outcome\s+= CASE WHEN p_outcome = 'failed' THEN st\.last_outcome/
      )
      expect(settle).toMatch(/p_outcome NOT IN \('sent', 'shadow', 'unconfirmed', 'failed'\)/)
      expect(settle).toMatch(/USING ERRCODE = '22023'/)
      expect(settle).toMatch(/RETURN COALESCE\(v_matched, false\);/)
      expect(settle.replace('AND st.claim_token = p_token', ''), 'known-negative').not.toMatch(
        /AND st\.claim_token = p_token/
      )
    })

    it('the migration A smoke asserts the catalog and calls the statistics RPC', () => {
      expect(a).toMatch(/DO \$smoke\$/)
      for (const needle of [
        'prosecdef',
        "= 'search_path=pg_catalog,public,pg_temp'",
        'PUBLIC holds EXECUTE',
        'has_table_privilege',
        'public.vacuum_overdue_stats() s',
        'SMI-7348 smoke: passed',
      ])
        expect(a, needle).toContain(needle)
    })

    it('migration B: dispatcher locked to postgres + service_role, hourly at :37, own Vault names, one job only', () => {
      expect(b).toMatch(revokeRe(DISPATCHER, ''))
      expect(b).toMatch(grantRe(DISPATCHER, ''))
      expect(b).not.toMatch(/FROM anon;/)
      expect(b).toMatch(SCHEDULE_CALL)
      expect(
        b.replace("'37 * * * *'", "'*/30 * * * *'"),
        'known-negative: the same predicate rejects a changed schedule'
      ).not.toMatch(SCHEDULE_CALL)
      expect(b.split('cron.schedule(').length - 1, 'D9: exactly one job, no dead-man').toBe(1)
      expect(b).toMatch(/SECURITY DEFINER/)
      expect(b).toMatch(/SET search_path = public, net, vault, extensions, pg_temp\n/)
      for (const s of [
        'vacuum_overdue_monitor_functions_base_url',
        'vacuum_overdue_monitor_service_role_key',
      ]) {
        expect(b.split(`'${s}'`).length - 1, `${s} is read by name`).toBe(1)
        expect(b).toContain(`RAISE EXCEPTION '${s} not found in vault'`)
      }
      expect(b).toMatch(
        /SELECT j\.schedule INTO v_schedule FROM cron\.job j WHERE j\.jobname = 'vacuum-overdue-monitor'/
      )
    })

    it('migration B: unschedules before scheduling, and the POST path equals the job name', () => {
      const unsched = b.search(new RegExp(`cron\\.unschedule\\('${JOB}'\\)`))
      expect(unsched, 'presence: unschedule-if-present').toBeGreaterThanOrEqual(0)
      expect(b).toMatch(
        new RegExp(
          `cron\\.unschedule\\('${JOB}'\\)\\s+WHERE EXISTS \\(SELECT 1 FROM cron\\.job WHERE jobname = '${JOB}'\\);`
        )
      )
      expect(b.search(SCHEDULE_CALL), 'schedule comes after the unschedule').toBeGreaterThan(
        unsched
      )
      const url = /v_base_url \|\| '(\/functions\/v1\/[a-z-]+)'/.exec(b)?.[1]
      expect(url, 'presence: the dispatcher builds a /functions/v1 URL').toBeDefined()
      expect(url).toBe(`/functions/v1/${JOB}`)
      expect(b.replace(`/functions/v1/${JOB}`, '/functions/v1/other')).not.toContain(
        `'/functions/v1/${JOB}'`
      )
    })

    it('rollback A drops the three functions before the table; rollback B unschedules before it drops', () => {
      const downA = stripComments(load(PATH_DOWN_A))
      const idx = (sql: string, re: RegExp) => sql.search(re)
      const lastFn = Math.max(
        ...STATE_FNS.map((fn) =>
          idx(downA, new RegExp(`DROP FUNCTION IF EXISTS public\\.${fn}\\(`))
        )
      )
      for (const fn of STATE_FNS)
        expect(
          idx(downA, new RegExp(`DROP FUNCTION IF EXISTS public\\.${fn}\\(`)),
          `drops ${fn}`
        ).toBeGreaterThanOrEqual(0)
      expect(
        idx(downA, new RegExp(`DROP TABLE IF EXISTS public\\.${TABLE};`)),
        'table after every function'
      ).toBeGreaterThan(lastFn)
      const downB = stripComments(load(PATH_DOWN_B))
      const unsched = idx(downB, new RegExp(`cron\\.unschedule\\('${JOB}'\\)`))
      const drop = idx(downB, new RegExp(`DROP FUNCTION IF EXISTS public\\.${DISPATCHER}\\(\\);`))
      expect(unsched, 'unschedules').toBeGreaterThanOrEqual(0)
      expect(drop, 'drops the dispatcher after the unschedule').toBeGreaterThan(unsched)
    })
  }
)
