/**
 * SMI-6114: an HONEST TRIPWIRE for
 * supabase/migrations/20260913000000_private_registry_audit_trigger.sql -- NOT a security
 * boundary. Text scanning cannot be one: a third adversarial review round (the round-2 gate on
 * PR #2855, which prompted this rescope) kept finding new bypass classes the previous rewrite
 * hadn't closed (Postgres disables a trigger through
 * ALTER TABLE, not ALTER TRIGGER; a second, differently-named trigger on the same table is outside
 * any name-pinned check; the audit sink itself, audit_logs, can be rewritten out from under an
 * unchanged function via CREATE RULE). Rather than chase a fourth bypass class with a fifth regex,
 * the owner rescoped this file: it is a tripwire that forces a human to look at any migration that
 * touches this trigger, this function, or its audit_logs sink, not a proof that no unreviewed
 * change can happen. THE REAL INVARIANT (one row per committed change, no text columns copied, the
 * untag rule) is enforced by live-Postgres suites once SMI-5946 wires Postgres into CI:
 * `private-registry-audit-trigger.test.ts` (row-shape / fail-closed / actor derivation) and
 * `private-registry-audit-visibility.test.ts` (audit visibility never exceeds data visibility).
 * Both skip today without a test database and do not run in CI yet.
 *
 * WHAT THIS FILE DOES NOT, AND CANNOT, DETECT:
 *   - role-membership grants (`GRANT audit_runner TO authenticated;`) that hand a broader role the
 *     EXECUTE privilege this file's own GRANT check already denies to that role by name, or any
 *     other GRANT/REVOKE against audit_logs itself (e.g. `REVOKE INSERT ON audit_logs FROM ...`);
 *   - RLS policy changes on audit_logs (`CREATE POLICY`, `ALTER POLICY`, `DROP POLICY`, or
 *     `ENABLE`/`DISABLE ROW LEVEL SECURITY`) that narrow or widen who can read or write the sink;
 *   - a retention/cleanup job (a pg_cron `DELETE FROM audit_logs ...` or similar scheduled job)
 *     that prunes rows the pinned insert wrote;
 *   - `ALTER DEFAULT PRIVILEGES ... GRANT EXECUTE ON FUNCTIONS|ROUTINES TO <client role>`. It only
 *     affects functions created afterwards, so it cannot reach the existing pinned function:
 *     `CREATE OR REPLACE` keeps the function's privileges, re-creating it needs a `DROP FUNCTION`
 *     (the by-name tamper check), and a new overload is caught by the overload check (SMI-7304);
 *   - dynamic SQL assembled inside a `DO $$ ... $$` block or an `EXECUTE '...'` string, where the
 *     protected keywords never appear as contiguous, parseable statement text;
 *   - any change applied outside a migration file altogether (a manual `psql` session against
 *     prod, for instance) -- this file only ever reads `supabase/migrations/`.
 *
 * MODEL:
 *   1. THE PIN FORCES HUMAN REVIEW OF ANY CHANGE, INCLUDING A COMMENT. A fail-closed parser
 *      (DEF_RE) finds every CREATE [OR REPLACE] FUNCTION of audit_private_registry_skills_change()
 *      across all migrations regardless of schema qualification, dollar-quote tag or case, and a
 *      separate mention counter catches anything DEF_RE could not parse (e.g. a single-quoted
 *      `AS '...'` body) instead of silently ignoring it (gate finding F1). The latest definition's
 *      RAW header and body -- no comment stripping, no whitespace collapsing -- are pinned by
 *      sha256: any change to either, down to a single added comment, must change the pinned hash,
 *      which means a human has to look at the diff and update the constant. The text between the
 *      body's closing dollar tag and the statement's `;` is pinned too (exactly, not hashed), since
 *      function options such as `SET` can be written there (SMI-7304). Hashing the raw text
 *      (not a normalized form) is deliberate: a prior version of this file stripped `/* *\/`
 *      comments before hashing, which let a body change hide inside what looked like a comment
 *      (`'database_trigger'` -> `'data/*ignored*\/base_trigger'` normalizes back to the original
 *      string but changes what actually runs) -- round-2 gate finding 4. The triggers are pinned
 *      the same way, against exact raw expected text.
 *   2. THREE MORE FAIL-CLOSED CHECKS, ONE PER ROUND-2 GATE FINDING, EACH EXEMPTABLE ONLY BY NAME.
 *      A later migration that disables either audit trigger via `ALTER TABLE ... DISABLE TRIGGER`
 *      (Postgres does not use `ALTER TRIGGER` for this -- gate finding 1), that creates ANY new
 *      trigger on `private_registry_skills` or ANY overload of
 *      `audit_private_registry_skills_change` regardless of name (gate finding 2), or that
 *      rewrites, drops, renames or adds a trigger/rule to the `audit_logs` sink itself, or changes
 *      its column shape underneath the pinned insert -- `DROP COLUMN`, `ALTER COLUMN ... TYPE` /
 *      `SET DATA TYPE`, `RENAME COLUMN`, `RENAME TO`, `SET NOT NULL`, or `ADD CONSTRAINT` /
 *      `ADD CHECK` (gate finding 3, extended by round-3 gate finding 1) -- fails this suite. All
 *      three scans, the GRANT scan, and the by-name tamper's verb-naming sub-checks run against
 *      comment-stripped, statement-split text (`stripComments()`/`splitStatements()`, round-3 gate
 *      finding 2) so a block comment mentioning any of these shapes cannot false-positive and a
 *      real statement hidden after one cannot false-negative. The by-name tamper's FIRING decision
 *      is separate and stricter (`mentionsIdentifier`, SMI-6690 round 5+, fail-closed over
 *      `executableText()`-processed text): it is not limited to what a statement grammar can
 *      parse at all, which is what closes a DROP/ALTER hidden inside a `DO $$ ... $$` block.
 *      The only way past any of the three is to add the migration's filename to
 *      REVIEWED_LATER_MIGRATIONS below, after review -- never to weaken the regex.
 *   3. THE SEMANTIC CHECKS DOCUMENT WHY THE PINNED BODY WAS APPROVED, not police future changes:
 *      no EXCEPTION handler (fail-closed), the exact untag CASE, one team_id write, and full
 *      column coverage. They run against the LATEST parsed definition (not just this file) so
 *      they keep describing reality after a future reviewed redefinition, but the pin above -- not
 *      these regexes -- is what makes a bad change fail loudly.
 *
 * Column coverage is the one guard the live suite cannot provide even when it does run: the
 * trigger lists every private_registry_skills column explicitly so it can report an exact
 * `changed_columns` list, and this file's coverage check derives the column set from the
 * migrations so a later column addition without a matching trigger clause fails at PR time. (Not
 * to avoid detoasting `content`: `NEW.content IS DISTINCT FROM OLD.content` still reads (detoasts)
 * `content` on every UPDATE, the same as a generic row diff would -- measured: 33-119ms explicit vs
 * 86-142ms generic `to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)`, 20 rows of ~1.9MB stored
 * `content`, SMI-6114 retro.)
 *
 * Git-crypt: same contract as private-registry-rls.test.ts (SMI-5984). A locked migration is only
 * accepted when SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=1; content assertions then skip.
 */

import { describe, expect, it } from 'vitest'
import { lockedTitle } from './lib/git-crypt-lock.ts'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  allMigrationFiles,
  laterMigrationFiles,
  readMigrationText,
} from './lib/migration-text-guards.ts'
import {
  normalizeIdent,
  opaqueSpanAt,
  readIdentAt,
  qualifiedIdent,
  splitStatements,
  stripComments,
} from './lib/sql-statement-guards.ts'
import { matchesAlterFunction, matchesDropFunction } from './lib/sql-verb-matchers.ts'
import { executableText, mentionsIdentifier } from './lib/sql-name-tripwire.ts'

const helpers = (await import('../audit-standards-helpers.mjs')) as {
  auditSecdefAnonGrants: (
    migrations: Array<{ name: string; content: string }>,
    opts: { cutoff: string | number; allowlist?: string[] }
  ) => Array<{ file: string; fn: string; signature: string; reason: string }>
}

// The git-crypt lock contract and migration enumeration come from ./lib/migration-text-guards.ts;
// the qualified-identifier fragment and tokenizer from ./lib/sql-statement-guards.ts; the verb
// matchers from ./lib/sql-verb-matchers.ts; the fail-closed tripwire from ./lib/sql-name-tripwire.ts.
// Import them rather than re-deriving: a second suite hand-rolled these and omitted a different
// one in each of three consecutive rounds (SMI-6690).
const MIGRATION_FILE = '20260913000000_private_registry_audit_trigger.sql'
// Not git-crypt-scoped (only supabase/functions/ and supabase/migrations/ are), so this is always
// plaintext and needs no GIT_CRYPT_MAGIC handling of its own.
const ROLLBACK_FILE = 'supabase/rollbacks/20260913000000_private_registry_audit_trigger_down.sql'
const FUNCTION_NAME = 'audit_private_registry_skills_change'

/** The 15 columns read from prod's information_schema on 2026-09-13. */
const PROD_COLUMNS = [
  'id',
  'team_id',
  'skill_id',
  'version',
  'description',
  'content',
  'content_hash',
  'deprecated',
  'published_by',
  'published_at',
  'approval_status',
  'approval_mode',
  'approved_by',
  'approved_at',
  'review_note',
]

const readMigration = readMigrationText

const triggerSql = readMigration(MIGRATION_FILE)
const locked = triggerSql === null

const stripLineComments = (sql: string): string => sql.replace(/--[^\n]*/g, '')

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/**
 * List of migrations exempt from the three fail-closed checks below (disabled triggers, any other
 * trigger/overload on private_registry_skills, tampering with the audit_logs sink) -- EMPTY BY
 * DEFAULT. Add a filename only after reviewing that migration against ADR-164. This never exempts
 * the pin checks above: a reviewed later migration that also redefines the function still has to
 * carry a matching PINNED_HEADER_SHA256 / PINNED_BODY_SHA256 update, reviewed the same way (SMI-6114
 * retro round 2, item 5).
 *
 *   REVIEWED_LATER_MIGRATIONS: string[] = [
 *     // '20991231000000_example.sql', // reviewed by <name> on <yyyy-mm-dd>: <why this is safe>
 *   ]
 */
const REVIEWED_LATER_MIGRATIONS: string[] = []

/** Standard remediation text appended to every fail-closed offender message below. */
const reviewRemediation = (file: string): string =>
  `If this change is intended, review it against ADR-164, then add ${file} to ` +
  'REVIEWED_LATER_MIGRATIONS with the reviewer and date.'

/**
 * Matches every CREATE [OR REPLACE] FUNCTION definition of audit_private_registry_skills_change(),
 * across optional `public.` (quoted or not) schema qualification, any dollar-quote tag (matched
 * via backreference), and any case. Captures the header (between the empty arg list and `AS`) and
 * the body separately, so both can be pinned independently. Measured against an 11-case table
 * (9 from the gate's own case table plus the two extra revert-check shapes below) before being
 * written down (SMI-6114 retro gate finding F1, PR #2855).
 */
const DEF_RE = new RegExp(
  String.raw`CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+${qualifiedIdent(FUNCTION_NAME)}\s*\(\s*\)([\s\S]*?)\bAS\s+(\$[A-Za-z_]*\$)([\s\S]*?)\2([^;]*);`,
  'gi'
)

/**
 * Counts every CREATE [OR REPLACE] FUNCTION mention of the same name and empty arg list --
 * deliberately looser than DEF_RE (no AS-body requirement), so a body DEF_RE cannot parse (a
 * single-quoted `AS '...'` body, for example, SMI-6598 revert check (b)) still counts as a
 * mention. The fail-closed check below compares this count to DEF_RE's per-file match count and
 * fails on any gap, instead of silently treating the unparsed definition as absent.
 */
const FUNCTION_CREATE_MENTION_RE = new RegExp(
  String.raw`CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+${qualifiedIdent(FUNCTION_NAME)}\s*\(\s*\)`,
  'gi'
)

interface FunctionDefinition {
  file: string
  header: string
  body: string
  /** RAW text between the closing dollar tag and the statement's `;` (function options go here too). */
  trailer: string
}

/**
 * Every audit_private_registry_skills_change() definition across ALL migrations, in filename
 * order, header and body RAW (not comment-stripped -- callers normalize as needed). A later
 * migration that redefines the function with `CREATE OR REPLACE FUNCTION` is the realistic change
 * path once 20260913000000 is applied to staging -- the live suites that would catch a bad
 * redefinition skip in CI (SMI-5946), so the checks below must look at the LATEST definition, not
 * just this one file (SMI-6114 retro F2).
 */
function allFunctionDefinitions(): FunctionDefinition[] {
  const defs: FunctionDefinition[] = []
  for (const file of allMigrationFiles()) {
    const content = readMigration(file)
    if (content === null) continue
    for (const m of content.matchAll(DEF_RE)) {
      defs.push({ file, header: m[1], body: m[3], trailer: m[4] })
    }
  }
  return defs
}

function latestFunctionDefinition(): FunctionDefinition {
  const defs = allFunctionDefinitions()
  if (defs.length === 0) {
    throw new Error('No audit_private_registry_skills_change() definition found in any migration')
  }
  return defs[defs.length - 1]
}

/** Comment-stripped (but not whitespace-normalized) body of the LATEST definition. */
function latestFunctionBody(): string {
  return stripLineComments(latestFunctionDefinition().body)
}

/** Every private_registry_skills column the migration history creates (all of them, not just
 * team_id): the CREATE TABLE column list, plus ADD COLUMN, minus DROP COLUMN, across all
 * migrations. Only `--` line comments are stripped, which is enough for the commented-out rollback
 * blocks not to count; block comments are not stripped.
 */
function columnsFromMigrations(): Set<string> {
  const columns = new Set<string>()
  for (const file of allMigrationFiles()) {
    const content = readMigration(file)
    if (content === null) continue
    const sql = stripLineComments(content)
    const create = sql.match(
      /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?private_registry_skills\s*\(([\s\S]*?)\n\);/i
    )
    if (create) {
      for (const line of create[1].split('\n')) {
        const col = line.match(/^\s*([a-z_]+)\s+(?:UUID|TEXT|JSONB|BOOLEAN|TIMESTAMPTZ)\b/i)
        if (col) columns.add(col[1].toLowerCase())
      }
    }
    for (const stmt of splitStatements(sql)) {
      if (
        !/ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:public\.)?private_registry_skills\b/i.test(
          stmt
        )
      ) {
        continue
      }
      for (const m of stmt.matchAll(/ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-z_]+)"?/gi)) {
        columns.add(m[1].toLowerCase())
      }
      for (const m of stmt.matchAll(/DROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?"?([a-z_]+)"?/gi)) {
        columns.delete(m[1].toLowerCase())
      }
    }
  }
  return columns
}

/**
 * PINNED (SMI-6114, PR #2855 round-2 retro, finding 4). Changing either hash requires a security
 * review against ADR-164 (no text columns copied, `team_id` only under the untag rule, fails
 * closed): update the pin only after that review, and say so in the PR.
 *
 * Computed from the RAW header/body DEF_RE captures of the currently-approved migration -- sha256
 * hex digest of the exact text, with NO comment stripping and NO whitespace collapsing. Raw, not
 * normalized: normalizing before hashing is what let a comment-shaped edit change runtime behaviour
 * without changing the pin (gate finding 4 -- `'database_trigger'` -> a string that LOOKS like it
 * has a block comment inside it but is really a different literal). A comment-only or
 * whitespace-only edit to the function now changes this hash, and that is intended: every edit gets
 * reviewed, not just semantic ones.
 */
const PINNED_HEADER_SHA256 = '8e5be9781814e5026ef64be2396c75055321d51858293a11811c376a61b03c04'
const PINNED_BODY_SHA256 = 'b075d28db93da60b7e012e6f87957b6c03eb2ccdab7ef724de99e5ea66082ca1'
/** PINNED (SMI-7304). RAW text between the body's closing dollar tag and the `;`: empty today. */
const PINNED_TRAILER = ''

/**
 * Every `CREATE [OR REPLACE] TRIGGER <name> ... ;` statement for the given trigger name, across
 * all migrations, RAW -- no comment stripping, no whitespace collapsing (SMI-6114 retro round 2,
 * finding 4: the pin has to see the exact text, the same reasoning as the function header/body
 * hashes above). `\b` after the name keeps `trg_prs_audit` from matching as a prefix of
 * `trg_prs_audit_truncate` (both `t` and `_` are word characters, so no boundary exists between
 * them) -- verified against a two-trigger fixture before being relied on.
 */
function triggerDefinitions(name: string): Array<{ file: string; text: string }> {
  const re = new RegExp(
    String.raw`CREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\s+"?${name}"?\b[\s\S]*?;`,
    'gi'
  )
  const defs: Array<{ file: string; text: string }> = []
  for (const file of allMigrationFiles()) {
    const content = readMigration(file)
    if (content === null) continue
    for (const m of content.matchAll(re)) {
      defs.push({ file, text: m[0] })
    }
  }
  return defs
}

/** PINNED (SMI-6114). Exact RAW `CREATE OR REPLACE TRIGGER ...` text (including the migration's
 * own line breaks and indentation), computed from the currently-approved migration the same way
 * as the function hashes above -- not normalized, so a comment or reformatting change inside the
 * statement also fails this check. */
const EXPECTED_TRG_PRS_AUDIT =
  'CREATE OR REPLACE TRIGGER trg_prs_audit\n' +
  '  AFTER INSERT OR UPDATE OR DELETE ON private_registry_skills\n' +
  '  FOR EACH ROW EXECUTE FUNCTION audit_private_registry_skills_change();'
const EXPECTED_TRG_PRS_AUDIT_TRUNCATE =
  'CREATE OR REPLACE TRIGGER trg_prs_audit_truncate\n' +
  '  AFTER TRUNCATE ON private_registry_skills\n' +
  '  FOR EACH STATEMENT EXECUTE FUNCTION audit_private_registry_skills_change();'

/**
 * Failure message for the function pins (SMI-7304, SMI-6680 F5): names the migration the latest
 * definition came from, and says a comment- or whitespace-only edit trips the pin by design.
 */
const pinChangedMessage = (part: 'header' | 'body', file: string, constant: string): string =>
  `the function ${part} in ${file} no longer matches ${constant}. The pin hashes the RAW ${part} ` +
  'text DEF_RE captures, so any byte change inside it trips the pin, including a comment or ' +
  `whitespace edit. Review the change against ADR-164, then update ${constant} and say so in the PR.`

/** Failure message for the trigger pins (SMI-7304, SMI-6680 F5): same contract as the hashes. */
const triggerChangedMessage = (name: string, file: string, constant: string): string =>
  `the latest CREATE TRIGGER ${name} (in ${file}) no longer matches ${constant}. The pin compares ` +
  'the RAW statement, from CREATE to its semicolon, so any byte change inside that span trips ' +
  'it, including a comment or reformatting. Review the change against ADR-164, then update ' +
  `${constant} and say so in the PR.`

function dropTriggerRe(name: string): RegExp {
  return new RegExp(
    String.raw`DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?(?:"?public"?\s*\.\s*)?"?${name}"?\b`,
    'i'
  )
}
function alterTriggerRe(name: string): RegExp {
  return new RegExp(String.raw`ALTER\s+TRIGGER\s+(?:"?public"?\s*\.\s*)?"?${name}"?\b`, 'i')
}
/**
 * Every migration strictly after MIGRATION_FILE that drops or alters the pinned function or
 * either trigger by name. Case-insensitive, schema-qualification and IF EXISTS tolerant
 * (SMI-6114 retro F1, revert checks (c)/(d)).
 *
 * THE FUNCTION CHECK IS A UNION OF TWO MECHANISMS, NEITHER GATING THE OTHER (SMI-6690 round 9).
 * `mentionsIdentifier` (`./lib/sql-name-tripwire.ts`) is fail-closed over executable text and
 * fires when the bare name appears anywhere in it, including inside a `DO $$ ... $$` block no
 * statement-grammar parser can read. `matchesDropFunction`/`matchesAlterFunction`
 * (`./lib/sql-verb-matchers.ts`) read a statement's grammar and catch a plain top-level DROP in
 * text the tripwire can lose. BOTH run unconditionally and a hit from either is an offender; a
 * mention with no recognised verb still reports, worded to say so. Do not restore a gate in
 * either direction -- gating the matchers behind the tripwire silenced a plain DROP for the sake
 * of one stray `"` in an unrelated block.
 *
 * THE TRIGGER CHECKS are plain phrase regexes (`dropTriggerRe`/`alterTriggerRe`), tested per
 * STATEMENT against `executableText(stmt)`, not whole-file text. An earlier version of this
 * comment said they stayed whole-file because "`DROP/ALTER TRIGGER` takes no comma-separated
 * list" -- true, but that was never the only defect: measured false positives came from the same
 * phrase appearing inside a top-level DATA string (`COMMENT ON TABLE t IS 'rollback: DROP TRIGGER
 * trg_prs_audit ...'`, `SELECT 'ALTER TRIGGER trg_prs_audit'`), and per-statement scoping ALONE
 * does not fix that (measured: identical match either way, since the phrase is still literally
 * present in the statement's own text) -- only blanking top-level strings via `executableText`
 * does. One residual false positive is accepted rather than chased: the same phrase inside a
 * string that is itself DATA inside a dollar-quoted function body (`... AS $$ SELECT 'DROP
 * TRIGGER ...' $$`) still fires, because `executableText` never recurses into a dollar body to
 * tell code from data within it -- the same trade-off its own doc comment states for the by-name
 * function check above.
 */
function triggerOrFunctionTamperViolations(dir?: string): string[] {
  const found: string[] = []
  for (const file of laterMigrationFiles(MIGRATION_FILE, dir)) {
    const offenders: string[] = []
    const content = readMigration(file, dir)
    if (content === null) continue
    const sql = stripComments(content)
    const statements = splitStatements(sql)
    if (statements.some((s) => dropTriggerRe('trg_prs_audit_truncate').test(executableText(s)))) {
      offenders.push(`${file}: DROP TRIGGER trg_prs_audit_truncate`)
    }
    if (statements.some((s) => dropTriggerRe('trg_prs_audit').test(executableText(s)))) {
      offenders.push(`${file}: DROP TRIGGER trg_prs_audit`)
    }
    // UNION, NOT A GATE (SMI-6690 round 9): a hit from EITHER the matchers or the tripwire is an
    // offender, and neither may suppress the other. Gating the matchers behind the tripwire let one
    // stray `"` in an unrelated `DO` block silence a plain top-level `DROP FUNCTION public.<fn>;`
    // that the matchers detect correctly. See the same comment in
    // `supabase/private-registry-content-release.structural.test.ts` for the full reasoning.
    const fnVerbs: string[] = []
    if (statements.some((s) => matchesDropFunction(s, FUNCTION_NAME))) fnVerbs.push('DROP FUNCTION')
    if (statements.some((s) => matchesAlterFunction(s, FUNCTION_NAME)))
      fnVerbs.push('ALTER FUNCTION')
    if (fnVerbs.length > 0) {
      for (const verb of fnVerbs) offenders.push(`${file}: ${verb} ${FUNCTION_NAME}`)
    } else if (mentionsIdentifier(content, FUNCTION_NAME)) {
      offenders.push(
        `${file}: ${FUNCTION_NAME} appears in executable SQL without a recognised DROP/ALTER ` +
          'FUNCTION verb -- review manually'
      )
    }
    if (statements.some((s) => alterTriggerRe('trg_prs_audit_truncate').test(executableText(s)))) {
      offenders.push(`${file}: ALTER TRIGGER trg_prs_audit_truncate`)
    }
    if (statements.some((s) => alterTriggerRe('trg_prs_audit').test(executableText(s)))) {
      offenders.push(`${file}: ALTER TRIGGER trg_prs_audit`)
    }
    for (const offender of offenders) found.push(`${offender}. ${tamperRemediation}`)
  }
  return found
}

/**
 * Remediation for the by-name tamper check. Unlike the three exemptable checks below, it has no
 * exemption list: REVIEWED_LATER_MIGRATIONS does not apply to it.
 */
const tamperRemediation =
  'This check has no exemption list. Dropping or altering the pinned function or triggers ' +
  'needs a review against ADR-164 and a matching change to this test in the same PR.'

/**
 * One SQL token. A quoted identifier (`"..."` or `U&"..."`) is ONE `ident` token holding its
 * decoded name, whatever it contains, so `TO "x GRANT y", anon` cannot forge a second GRANT and
 * `TO "a, anon"` is one role, not two (SMI-7304 review round 2). Bare words are lowercased, as
 * Postgres folds them; a quoted name keeps its case. Strings and dollar bodies are `opaque`.
 */
interface SqlToken {
  kind: 'word' | 'ident' | 'punct' | 'opaque'
  value: string
}

/**
 * Tokenizes one statement. Span recognition reuses `opaqueSpanAt` and decoding reuses
 * `normalizeIdent`, the same primitives the by-name tamper tripwire uses, rather than a second
 * hand-rolled lexer. An earlier version decoded identifiers back into plain text and matched
 * keywords with regexes, which let an identifier's contents rewrite the statement's structure.
 */
function tokenize(sql: string): SqlToken[] {
  const tokens: SqlToken[] = []
  let i = 0
  while (i < sql.length) {
    if (/\s/.test(sql[i])) {
      i += 1
      continue
    }
    const span = opaqueSpanAt(sql, i)
    if (span?.kind === 'quoted-ident') {
      // readIdentAt, not the span: it also consumes a trailing `UESCAPE '<char>'`, without which
      // `U&"an!006Fn" UESCAPE '!'` (anon) would not decode (review round 3).
      const ident = readIdentAt(sql, i)
      if (ident) {
        tokens.push({ kind: 'ident', value: normalizeIdent(ident.raw) })
        i = ident.end
        continue
      }
    }
    if (span) {
      const raw = sql.slice(i, span.end)
      tokens.push(
        span.kind === 'quoted-ident'
          ? { kind: 'ident', value: normalizeIdent(raw) }
          : { kind: 'opaque', value: raw }
      )
      i = span.end
      continue
    }
    const word = /^[A-Za-z_\u0080-￿][A-Za-z0-9_$\u0080-￿]*/.exec(sql.slice(i))
    if (word) {
      tokens.push({ kind: 'word', value: word[0].toLowerCase() })
      i += word[0].length
      continue
    }
    tokens.push({ kind: 'punct', value: sql[i] })
    i += 1
  }
  return tokens
}

/** True when `t` is the bare keyword `value`. A quoted identifier is never a keyword. */
const isWord = (t: SqlToken | undefined, value: string): boolean =>
  t?.kind === 'word' && t.value === value

/** True when `t` is a name (bare or quoted) equal to `value` after Postgres' case folding. */
const isName = (t: SqlToken | undefined, value: string): boolean =>
  (t?.kind === 'word' || t?.kind === 'ident') && t.value === value

const CLIENT_ROLES = ['anon', 'authenticated', 'public']

/**
 * True when `stmt` grants EXECUTE on the pinned function to anon, authenticated or PUBLIC, in any
 * of the shapes that reach the existing function (SMI-7304, SMI-6680 F3): `ON FUNCTION`/`ON ROUTINE`
 * naming it (unqualified or in public), or `ON ALL FUNCTIONS`/`ALL ROUTINES IN SCHEMA` listing
 * public. The privilege list may be `EXECUTE` or `ALL [PRIVILEGES]`, which includes it. Every GRANT
 * keyword is a candidate, so GRANT elements of `CREATE SCHEMA` count. `REVOKE` never matches, and
 * `ALTER DEFAULT PRIVILEGES` is deliberately out of scope (see the header's DOES NOT DETECT list).
 */
function grantsExecuteToClientRole(stmt: string): boolean {
  const tokens = tokenize(stmt)
  if (isWord(tokens[0], 'revoke')) return false
  if (isWord(tokens[0], 'alter') && isWord(tokens[1], 'default')) return false
  return tokens.some(
    (t, k) => isWord(t, 'grant') && !isWord(tokens[k + 1], 'option') && grantReaches(tokens, k)
  )
}

/** Parses the GRANT at `tokens[start]`: privileges, ON object, TO grantees. */
function grantReaches(tokens: SqlToken[], start: number): boolean {
  let j = start + 1
  const privileges: SqlToken[] = []
  while (j < tokens.length && !isWord(tokens[j], 'on') && !isWord(tokens[j], 'to')) {
    privileges.push(tokens[j])
    j += 1
  }
  // No ON before TO: a role-membership grant, which the header lists as not detected.
  if (!isWord(tokens[j], 'on')) return false
  if (!privileges.some((t) => isWord(t, 'execute') || isWord(t, 'all'))) return false
  j += 1

  let reachesFunction = false
  if (isWord(tokens[j], 'all')) {
    if (!isWord(tokens[j + 1], 'functions') && !isWord(tokens[j + 1], 'routines')) return false
    if (!isWord(tokens[j + 2], 'in') || !isWord(tokens[j + 3], 'schema')) return false
    for (j += 4; j < tokens.length && !isWord(tokens[j], 'to'); j += 1) {
      if (isName(tokens[j], 'public')) reachesFunction = true
    }
  } else if (isWord(tokens[j], 'function') || isWord(tokens[j], 'routine')) {
    // The object list runs to TO, and only a name OUTSIDE parentheses is a routine name: an
    // argument NAME (`other(audit_private_registry_skills_change integer)`) or a schema-qualified
    // argument type can spell the pinned name too (review round 3).
    let depth = 0
    for (j += 1; j < tokens.length && !(depth === 0 && isWord(tokens[j], 'to')); j += 1) {
      const t = tokens[j]
      if (t.kind === 'punct' && t.value === '(') depth += 1
      else if (t.kind === 'punct' && t.value === ')') depth -= 1
      else if (depth === 0 && isName(t, FUNCTION_NAME)) {
        const qualified = tokens[j - 1]?.kind === 'punct' && tokens[j - 1].value === '.'
        if (!qualified || isName(tokens[j - 2], 'public')) reachesFunction = true
      }
    }
  } else {
    return false
  }
  if (!reachesFunction || !isWord(tokens[j], 'to')) return false

  // Grantees run to WITH GRANT OPTION, GRANTED BY (the grantor, round 1), the next CREATE or
  // GRANT element of a CREATE SCHEMA, or the end.
  for (j += 1; j < tokens.length; j += 1) {
    const t = tokens[j]
    if (['with', 'granted', 'create', 'grant'].some((w) => isWord(t, w))) break
    if (CLIENT_ROLES.some((role) => isName(t, role))) return true
  }
  return false
}

/**
 * Every migration strictly after MIGRATION_FILE that GRANTs EXECUTE on the pinned function to
 * anon, authenticated or PUBLIC (SMI-6114 retro F1, revert check (f)), in any shape
 * `grantsExecuteToClientRole` recognises. Splits each migration into statements via
 * `splitStatements` (SMI-6690 — a raw `sql.split(';')` has the same quoted-identifier
 * delimiter-forgery flaw the by-name tamper matchers were fixed for) so a GRANT on some unrelated
 * function does not false-positive just because the pinned function name appears elsewhere. No
 * exemption list: REVIEWED_LATER_MIGRATIONS does not apply here.
 */
function grantExecuteViolations(dir?: string): string[] {
  const offenders: string[] = []
  for (const file of laterMigrationFiles(MIGRATION_FILE, dir)) {
    const content = readMigration(file, dir)
    if (content === null) continue
    const sql = stripComments(content)
    for (const stmt of splitStatements(sql)) {
      if (!grantsExecuteToClientRole(stmt)) continue
      offenders.push(
        `${file}: ${stmt.trim().replace(/\s+/g, ' ').slice(0, 160)}. ` +
          `EXECUTE on ${FUNCTION_NAME} must stay revoked from anon, authenticated and PUBLIC ` +
          '(ADR-164). Grant per function instead of schema-wide, or remove the grant. A ' +
          'schema-wide grant followed by an explicit REVOKE on this function still trips this ' +
          'check, which has no exemption list: change this test in the same PR, after review.'
      )
    }
  }
  return offenders
}

/** Regex source for `[public.]private_registry_skills`, optionally quoted, either half optional. */
const TABLE_REF_SRC = String.raw`(?:"?public"?\s*\.\s*)?"?private_registry_skills"?`
/** Regex source for `[public.]audit_logs`, optionally quoted, either half optional. */
const AUDIT_LOGS_REF_SRC = String.raw`(?:"?public"?\s*\.\s*)?"?audit_logs"?`
/** A trigger target for DISABLE TRIGGER: any bare/quoted identifier, or the keywords ALL/USER. */
const ANY_TRIGGER_TARGET_SRC = String.raw`(?:"?[A-Za-z_][A-Za-z0-9_]*"?|ALL|USER)`
/** A trigger target scoped to the two audit triggers (or ALL/USER, which include them). */
const AUDIT_TRIGGER_TARGET_SRC = String.raw`(?:"?trg_prs_audit_truncate"?|"?trg_prs_audit"?|ALL|USER)`

/**
 * Every migration strictly after MIGRATION_FILE that disables an audit trigger, or re-enables it
 * under a non-default firing mode, via `ALTER TABLE`. Postgres disables/re-enables a trigger
 * through `ALTER TABLE ... DISABLE|ENABLE TRIGGER`, NOT `ALTER TRIGGER` -- the tamper check above
 * only ever looked at `ALTER TRIGGER`, so a later migration could disable `trg_prs_audit` with
 * every existing static assertion still passing (round-2 gate finding 1). `DISABLE TRIGGER` also
 * accepts the bare keywords ALL and USER as a target, which disable every trigger on the table
 * including ours, so those match too. Case-insensitive, quoted/schema-qualified, matches across
 * line breaks (`\s` includes `\n`). Exempt only via REVIEWED_LATER_MIGRATIONS.
 */
function disableTriggerViolations(dir?: string): string[] {
  const offenders: string[] = []
  const disableRe = new RegExp(
    String.raw`ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${TABLE_REF_SRC}\s+DISABLE\s+TRIGGER\s+${ANY_TRIGGER_TARGET_SRC}\b`,
    'gi'
  )
  const enableRe = new RegExp(
    String.raw`ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${TABLE_REF_SRC}\s+ENABLE\s+(?:REPLICA|ALWAYS)\s+TRIGGER\s+${AUDIT_TRIGGER_TARGET_SRC}\b`,
    'gi'
  )
  for (const file of laterMigrationFiles(MIGRATION_FILE, dir)) {
    if (REVIEWED_LATER_MIGRATIONS.includes(file)) continue
    const content = readMigration(file, dir)
    if (content === null) continue
    const sql = stripComments(content)
    for (const m of sql.matchAll(disableRe)) {
      offenders.push(
        `${file}: disables a trigger on private_registry_skills -- ` +
          `${m[0].replace(/\s+/g, ' ').trim()}. ${reviewRemediation(file)}`
      )
    }
    for (const m of sql.matchAll(enableRe)) {
      offenders.push(
        `${file}: re-enables an audit trigger under a non-default firing mode -- ` +
          `${m[0].replace(/\s+/g, ' ').trim()}. ${reviewRemediation(file)}`
      )
    }
  }
  return offenders
}

/**
 * Every migration strictly after MIGRATION_FILE that either (a) CREATEs ANY trigger --
 * whatever its name, timing, event list or backing function -- on private_registry_skills, or
 * (b) redefines audit_private_registry_skills_change() with a non-empty argument list (an
 * overload). Neither shape is visible to DEF_RE or the by-name tamper check above, both of which
 * only ever look at the two pinned trigger names and the zero-arg function signature: a later
 * migration is free to add a second, differently-named trigger (or a same-named overload) that
 * writes something else entirely, or nothing at all, while every existing assertion keeps passing
 * (round-2 gate finding 2 -- the gate's own PoC created `trg_prs_snapshot` calling
 * `audit_prs_snapshot()`, an unrelated function). Statement-scoped (split on `;`) so a trigger on
 * an unrelated table, or an unrelated function, does not false-positive. Exempt only via
 * REVIEWED_LATER_MIGRATIONS.
 */
function laterTriggerViolations(dir?: string): string[] {
  const offenders: string[] = []
  const onTableRe = new RegExp(String.raw`\bON\s+(?:ONLY\s+)?${TABLE_REF_SRC}\b`, 'i')
  const overloadRe = new RegExp(
    String.raw`CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:"?public"?\s*\.\s*)?"?${FUNCTION_NAME}"?\s*\(\s*([^()]+)\)`,
    'gi'
  )
  for (const file of laterMigrationFiles(MIGRATION_FILE, dir)) {
    if (REVIEWED_LATER_MIGRATIONS.includes(file)) continue
    const content = readMigration(file, dir)
    if (content === null) continue
    const sql = stripComments(content)
    for (const stmt of splitStatements(sql)) {
      if (!/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\b/i.test(stmt)) continue
      if (!onTableRe.test(stmt)) continue
      offenders.push(
        `${file}: unreviewed trigger on private_registry_skills -- ` +
          `${stmt.replace(/\s+/g, ' ').trim().slice(0, 160)}. ${reviewRemediation(file)}`
      )
    }
    for (const m of sql.matchAll(overloadRe)) {
      if (m[1].trim().length === 0) continue // the pinned zero-arg signature; not an overload.
      offenders.push(
        `${file}: unreviewed overload ${FUNCTION_NAME}(${m[1].trim()}). ${reviewRemediation(file)}`
      )
    }
  }
  return offenders
}

/**
 * Every migration strictly after MIGRATION_FILE that rewrites, drops, renames, or adds a
 * trigger/rule to the audit_logs sink itself: `CREATE [OR REPLACE] RULE ... TO audit_logs`,
 * `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER ... ON audit_logs`, `DROP TABLE audit_logs`,
 * `ALTER TABLE audit_logs ... RENAME`, or `ALTER TABLE audit_logs ... DISABLE TRIGGER` -- OR that
 * changes the sink's column shape underneath the pinned insert: `ALTER TABLE audit_logs ...
 * DROP COLUMN`, `ALTER COLUMN ... TYPE` / `SET DATA TYPE`, `SET NOT NULL`, or `ADD CONSTRAINT` /
 * `ADD CHECK` (round-3 gate finding 1, PR #2855 -- any of these can make the pinned
 * `INSERT INTO audit_logs` fail outright, or accept it while silently storing something other
 * than what the pinned function body computed). The function pin only protects the write --
 * `INSERT INTO audit_logs`; it says nothing about what happens to that INSERT once the statement
 * leaves the trigger, and a rule on audit_logs can turn it into a no-op without the function
 * changing at all (round-2 gate finding 3 -- the gate's own PoC was `CREATE RULE
 * suppress_registry_audit AS ON INSERT TO public.audit_logs ... DO INSTEAD NOTHING`; note CREATE
 * RULE's table reference uses `TO`, not `ON` -- `ON` in that grammar introduces the event).
 * Statement-scoped, and run against stripComments()-cleaned text (round-3 gate finding 2) so a
 * block comment mentioning any of the above cannot false-positive and a real statement hidden
 * right after one cannot false-negative. Exempt only via REVIEWED_LATER_MIGRATIONS. This still
 * cannot see an RLS policy change, a `REVOKE INSERT`, a retention job, a broader role grant, or
 * dynamic SQL against audit_logs -- see the file-header DOES NOT DETECT list.
 */
function auditSinkViolations(dir?: string): string[] {
  const offenders: string[] = []
  const ruleToAuditLogsRe = new RegExp(String.raw`\bTO\s+${AUDIT_LOGS_REF_SRC}\b`, 'i')
  const triggerOnAuditLogsRe = new RegExp(
    String.raw`\bON\s+(?:ONLY\s+)?${AUDIT_LOGS_REF_SRC}\b`,
    'i'
  )
  const dropAuditLogsRe = new RegExp(
    String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?${AUDIT_LOGS_REF_SRC}\b`,
    'i'
  )
  const alterAuditLogsRe = new RegExp(
    String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${AUDIT_LOGS_REF_SRC}\b`,
    'i'
  )
  // Column-shape changes to audit_logs (round-3 gate finding 1). Each is only checked within a
  // statement already confirmed to be an ALTER TABLE against audit_logs (alterAuditLogsRe above),
  // so these can stay loose keyword matches without false-positiving on unrelated tables.
  const dropColumnRe = /\bDROP\s+COLUMN\b/i
  const alterColumnTypeRe =
    /\bALTER\s+COLUMN\s+"?[A-Za-z_][A-Za-z0-9_]*"?\s+(?:SET\s+DATA\s+)?TYPE\b/i
  const setNotNullRe = /\bSET\s+NOT\s+NULL\b/i
  const addConstraintRe = /\bADD\s+(?:CONSTRAINT|CHECK)\b/i
  for (const file of laterMigrationFiles(MIGRATION_FILE, dir)) {
    if (REVIEWED_LATER_MIGRATIONS.includes(file)) continue
    const content = readMigration(file, dir)
    if (content === null) continue
    const sql = stripComments(content)
    for (const stmt of splitStatements(sql)) {
      const trimmed = () => stmt.replace(/\s+/g, ' ').trim().slice(0, 160)
      if (/\bCREATE\s+(?:OR\s+REPLACE\s+)?RULE\b/i.test(stmt) && ruleToAuditLogsRe.test(stmt)) {
        offenders.push(
          `${file}: CREATE RULE targeting audit_logs -- ${trimmed()}. ${reviewRemediation(file)}`
        )
      }
      if (
        /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\b/i.test(stmt) &&
        triggerOnAuditLogsRe.test(stmt)
      ) {
        offenders.push(
          `${file}: CREATE TRIGGER on audit_logs -- ${trimmed()}. ${reviewRemediation(file)}`
        )
      }
      if (dropAuditLogsRe.test(stmt)) {
        offenders.push(`${file}: DROP TABLE audit_logs -- ${trimmed()}. ${reviewRemediation(file)}`)
      }
      if (alterAuditLogsRe.test(stmt) && /\bRENAME\b/i.test(stmt)) {
        offenders.push(
          `${file}: ALTER TABLE audit_logs ... RENAME -- ${trimmed()}. ${reviewRemediation(file)}`
        )
      }
      if (alterAuditLogsRe.test(stmt) && /\bDISABLE\s+TRIGGER\b/i.test(stmt)) {
        offenders.push(
          `${file}: ALTER TABLE audit_logs ... DISABLE TRIGGER -- ${trimmed()}. ` +
            reviewRemediation(file)
        )
      }
      if (alterAuditLogsRe.test(stmt) && dropColumnRe.test(stmt)) {
        offenders.push(
          `${file}: ALTER TABLE audit_logs ... DROP COLUMN -- ${trimmed()}. ` +
            reviewRemediation(file)
        )
      }
      if (alterAuditLogsRe.test(stmt) && alterColumnTypeRe.test(stmt)) {
        offenders.push(
          `${file}: ALTER TABLE audit_logs ... ALTER COLUMN ... TYPE -- ${trimmed()}. ` +
            reviewRemediation(file)
        )
      }
      if (alterAuditLogsRe.test(stmt) && setNotNullRe.test(stmt)) {
        offenders.push(
          `${file}: ALTER TABLE audit_logs ... SET NOT NULL -- ${trimmed()}. ` +
            reviewRemediation(file)
        )
      }
      if (alterAuditLogsRe.test(stmt) && addConstraintRe.test(stmt)) {
        offenders.push(
          `${file}: ALTER TABLE audit_logs ... ADD CONSTRAINT/CHECK -- ${trimmed()}. ` +
            reviewRemediation(file)
        )
      }
    }
  }
  return offenders
}

describe.skipIf(locked)(
  lockedTitle('20260913000000_private_registry_audit_trigger.sql (SMI-6114)', locked),
  () => {
    const sql = triggerSql ?? ''
    const code = stripLineComments(sql)

    it(
      'parses every CREATE FUNCTION mention of audit_private_registry_skills_change() -- fails ' +
        'closed on anything it cannot read (SMI-6114 retro F1)',
      () => {
        const mentionCounts = new Map<string, number>()
        for (const file of allMigrationFiles()) {
          const content = readMigration(file)
          if (content === null) continue
          const n = [...content.matchAll(FUNCTION_CREATE_MENTION_RE)].length
          if (n > 0) mentionCounts.set(file, n)
        }
        const defCounts = new Map<string, number>()
        for (const d of allFunctionDefinitions()) {
          defCounts.set(d.file, (defCounts.get(d.file) ?? 0) + 1)
        }
        const unparsed = [...mentionCounts.entries()]
          .filter(([file, count]) => (defCounts.get(file) ?? 0) < count)
          .map(
            ([file, count]) =>
              `${file}: ${count} CREATE FUNCTION mention(s), only ${defCounts.get(file) ?? 0} parsed`
          )
        expect(
          unparsed,
          'a migration CREATEs the function in a form this parser cannot read'
        ).toEqual([])
      }
    )

    it(
      'pins the function header (RETURNS / LANGUAGE / SECURITY DEFINER / SET search_path) against ' +
        'a reviewed hash -- ADR-164 (SMI-6114 retro F1/F2)',
      () => {
        const defs = allFunctionDefinitions()
        // Denominator first: an empty defs list would make the hash check below vacuous.
        expect(defs.length, 'no parseable definition found in any migration').toBeGreaterThan(0)
        const latest = defs[defs.length - 1]
        const header = latest.header // RAW: no comment stripping, no normalizing.
        expect(
          sha256(header),
          pinChangedMessage('header', latest.file, 'PINNED_HEADER_SHA256')
        ).toBe(PINNED_HEADER_SHA256)
      }
    )

    it('pins the function body against a reviewed hash -- ADR-164 (SMI-6114 retro F1/F2)', () => {
      const defs = allFunctionDefinitions()
      expect(defs.length, 'no parseable definition found in any migration').toBeGreaterThan(0)
      const latest = defs[defs.length - 1]
      const body = latest.body // RAW: no comment stripping, no normalizing.
      expect(sha256(body), pinChangedMessage('body', latest.file, 'PINNED_BODY_SHA256')).toBe(
        PINNED_BODY_SHA256
      )
    })

    it(
      'pins the text after the function body (options such as SET or SECURITY can go there) ' +
        'against the reviewed value -- ADR-164 (SMI-7304)',
      () => {
        // The header and body hashes stop at the closing dollar tag, so an option written after it
        // (`END $$ SET search_path = attacker;`) changed nothing they hash (review round 1,
        // measured). The reviewed definition has nothing there.
        const defs = allFunctionDefinitions()
        expect(defs.length, 'no parseable definition found in any migration').toBeGreaterThan(0)
        const latest = defs[defs.length - 1]
        expect(
          latest.trailer,
          `text after the function body in ${latest.file} no longer matches PINNED_TRAILER. Any ` +
            'byte between the closing dollar tag and the semicolon trips this, including a ' +
            'comment. Review the change against ADR-164, then update PINNED_TRAILER and say so in ' +
            'the PR.'
        ).toBe(PINNED_TRAILER)
      }
    )

    it('pins the triggers trg_prs_audit and trg_prs_audit_truncate against reviewed expected text (SMI-6114 retro F1)', () => {
      const auditDefs = triggerDefinitions('trg_prs_audit')
      const truncateDefs = triggerDefinitions('trg_prs_audit_truncate')
      expect(
        auditDefs.length,
        'trg_prs_audit: no CREATE TRIGGER found in any migration'
      ).toBeGreaterThan(0)
      expect(
        truncateDefs.length,
        'trg_prs_audit_truncate: no CREATE TRIGGER found in any migration'
      ).toBeGreaterThan(0)
      const audit = auditDefs[auditDefs.length - 1]
      const truncate = truncateDefs[truncateDefs.length - 1]
      expect(
        audit.text,
        triggerChangedMessage('trg_prs_audit', audit.file, 'EXPECTED_TRG_PRS_AUDIT')
      ).toBe(EXPECTED_TRG_PRS_AUDIT)
      expect(
        truncate.text,
        triggerChangedMessage(
          'trg_prs_audit_truncate',
          truncate.file,
          'EXPECTED_TRG_PRS_AUDIT_TRUNCATE'
        )
      ).toBe(EXPECTED_TRG_PRS_AUDIT_TRUNCATE)
    })

    it('no later migration drops or alters the pinned function or triggers by name (SMI-6114 retro F1)', () => {
      expect(triggerOrFunctionTamperViolations()).toEqual([])
    })

    it(
      'no later migration disables an audit trigger via ALTER TABLE, or re-enables it under a ' +
        'non-default firing mode (SMI-6114 retro round 2, finding 1)',
      () => {
        expect(disableTriggerViolations()).toEqual([])
      }
    )

    it(
      'no later migration creates another trigger on private_registry_skills, or an overload of ' +
        'the pinned function (SMI-6114 retro round 2, finding 2)',
      () => {
        expect(laterTriggerViolations()).toEqual([])
      }
    )

    it(
      'no later migration rewrites, drops, renames or adds a trigger/rule to the audit_logs sink ' +
        '(SMI-6114 retro round 2, finding 3)',
      () => {
        expect(auditSinkViolations()).toEqual([])
      }
    )

    it(
      'revokes EXECUTE from anon and authenticated (Check 51/52), and no later migration re-grants ' +
        'it to anon, authenticated or PUBLIC (SMI-6114)',
      () => {
        // Scoped to MIGRATION_FILE only (not every migration): the whole-directory form picks up
        // pre-existing, out-of-scope SECDEF functions elsewhere in the migration history (e.g.
        // 20260819000002_fix_check_team_tier_access.sql) that are this test's business no more than
        // they were before -- broadening this call is not what "keep the existing check" meant.
        expect(
          helpers.auditSecdefAnonGrants([{ name: MIGRATION_FILE, content: sql }], {
            cutoff: '20260704000000',
          })
        ).toEqual([])
        expect(grantExecuteViolations()).toEqual([])
      }
    )

    it('fails closed: the function body has no exception handler around the audit write, in the LATEST definition', () => {
      expect(latestFunctionBody()).not.toMatch(/\bEXCEPTION\b/i)
    })

    it(
      'writes metadata.team_id only under the member-visibility rule, via only the two allowed ' +
        'value expressions, in the LATEST definition (SMI-6114 untag, retro F2)',
      () => {
        const body = latestFunctionBody()
        // audit_logs_team_scoped_read reads exactly this key, so it may be WRITTEN in one place
        // only (`'team_id'::TEXT` in the changed-columns list is a column name, not a metadata key).
        expect(body.match(/'team_id'\s*,/g)).toHaveLength(1)
        expect(body).toMatch(
          /CASE WHEN v_tagged THEN jsonb_build_object\('team_id', v_row\.team_id\)\s+ELSE '\{\}'::JSONB END/
        )
        expect(body).toMatch(/v_visible_before := OLD\.approval_status = 'approved';/)
        expect(body).toMatch(/v_visible_after := NEW\.approval_status = 'approved';/)
        expect(body).toMatch(
          /v_tagged := CASE v_event\s+WHEN 'publish' THEN v_visible_after\s+WHEN 'approve' THEN v_visible_after\s+WHEN 'delete'\s+THEN v_visible_before\s+ELSE v_visible_before AND v_visible_after\s+END;/
        )
        // Value-level guard: every NEW|OLD|v_row.team_id reference is either the resource-string
        // concatenation, the always-present registry_team_id entry, the tagged CASE arm, or the
        // changed-column-list comparison -- never a bare copy into a new or unconditional key.
        const teamIdValueRefs = body.match(/(NEW|OLD|v_row)\.team_id\b/g)?.length ?? 0
        const inResourceConcat = body.match(/\|\|\s*v_row\.team_id\s*\|\|/g)?.length ?? 0
        const inRegistryTeamId = body.match(/'registry_team_id',\s*v_row\.team_id/g)?.length ?? 0
        const inCaseArm = body.match(/'team_id',\s*v_row\.team_id/g)?.length ?? 0
        const changeListMatches =
          body.match(
            /IF\s+NEW\.team_id\s+IS DISTINCT FROM\s+OLD\.team_id\s+THEN\s+v_changed\s*:=\s*v_changed\s*\|\|\s*'team_id'::TEXT;\s*END IF;/g
          )?.length ?? 0
        expect(teamIdValueRefs).toBe(
          inResourceConcat + inRegistryTeamId + inCaseArm + changeListMatches * 2
        )
      }
    )

    it('compares every private_registry_skills column the migrations create, in the LATEST definition', () => {
      const columns = columnsFromMigrations()
      // Denominator first: an extractor that found nothing would make the loop below vacuous.
      expect([...columns].sort()).toEqual([...PROD_COLUMNS].sort())
      const body = latestFunctionBody()
      const uncovered = [...columns].filter(
        (col) => !new RegExp(`NEW\\.${col} IS DISTINCT FROM OLD\\.${col}\\b`).test(body)
      )
      expect(uncovered).toEqual([])
    })

    // SMI-6114: pin the schema_version registration (migration insert, rollback delete) so a later
    // edit can't silently drop either half.
    it('registers schema_version 116 exactly once, idempotently, before the transaction COMMIT', () => {
      const inserts = code.match(
        /INSERT INTO schema_version \(version\) VALUES \(116\) ON CONFLICT DO NOTHING;/g
      )
      // Denominator first: a pattern that matched nothing would make the ordering check below vacuous.
      expect(inserts).toHaveLength(1)
      const commits = code.match(/\bCOMMIT;/g)
      expect(commits).toHaveLength(1)
      expect(code.indexOf(inserts![0])).toBeLessThan(code.indexOf(commits![0]))
    })

    it('the standalone rollback file deletes schema_version 116 as a real (uncommented) statement', () => {
      const rollbackCode = stripLineComments(readFileSync(ROLLBACK_FILE, 'utf8'))
      expect(rollbackCode.match(/DELETE FROM schema_version WHERE version = 116;/g)).toHaveLength(1)
    })
  }
)

/**
 * Detector fixtures (SMI-7304, SMI-6680 F1). In the committed tree no migration is later than
 * MIGRATION_FILE, so every detector above scans an empty list and the "no violations" assertions
 * pass whatever the detector does: emptying any one of them left the suite green. These cases
 * point each detector at a temp directory holding one later-dated migration, so each branch has a
 * case that fails if that branch stops firing. Not gated by `locked`: the fixtures are plaintext.
 */
type Detector = (dir?: string) => string[]
const DETECTORS: Record<string, Detector> = {
  tamper: triggerOrFunctionTamperViolations,
  grant: grantExecuteViolations,
  disable: disableTriggerViolations,
  laterTrigger: laterTriggerViolations,
  auditSink: auditSinkViolations,
}
const LATER_FIXTURE = '20991231000000_fixture.sql'
const EARLIER_FIXTURE = '20260101000000_fixture.sql'

/** Writes `sql` as migration `name` in a fresh temp directory, runs `run`, then removes it. */
function withFixture<T>(sql: string, run: (dir: string) => T, name = LATER_FIXTURE): T {
  const dir = mkdtempSync(join(tmpdir(), 'smi-7304-audit-fixture-'))
  try {
    writeFileSync(join(dir, name), sql)
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const FN = FUNCTION_NAME
const DETECTOR_CASES: Array<[keyof typeof DETECTORS, string, string, string]> = [
  // [detector, label, fixture SQL, substring the offender must contain]
  [
    'tamper',
    'DROP TRIGGER trg_prs_audit',
    'DROP TRIGGER trg_prs_audit ON private_registry_skills;',
    'DROP TRIGGER trg_prs_audit',
  ],
  [
    'tamper',
    'DROP TRIGGER trg_prs_audit_truncate',
    'DROP TRIGGER IF EXISTS trg_prs_audit_truncate ON private_registry_skills;',
    'DROP TRIGGER trg_prs_audit_truncate',
  ],
  ['tamper', 'DROP FUNCTION', `DROP FUNCTION public.${FN}();`, `DROP FUNCTION ${FN}`],
  [
    'tamper',
    'ALTER FUNCTION',
    `ALTER FUNCTION public.${FN}() SECURITY INVOKER;`,
    `ALTER FUNCTION ${FN}`,
  ],
  [
    'tamper',
    'ALTER TRIGGER trg_prs_audit',
    'ALTER TRIGGER trg_prs_audit ON private_registry_skills RENAME TO trg_old;',
    'ALTER TRIGGER trg_prs_audit',
  ],
  [
    'tamper',
    'ALTER TRIGGER trg_prs_audit_truncate',
    'ALTER TRIGGER trg_prs_audit_truncate ON private_registry_skills RENAME TO trg_old;',
    'ALTER TRIGGER trg_prs_audit_truncate',
  ],
  [
    'tamper',
    'a mention with no recognised verb',
    `SELECT public.${FN}();`,
    'without a recognised DROP/ALTER',
  ],
  [
    'grant',
    'ON FUNCTION <fn>',
    `GRANT EXECUTE ON FUNCTION public.${FN}() TO authenticated;`,
    'GRANT EXECUTE ON FUNCTION',
  ],
  ['grant', 'ON ROUTINE <fn>', `GRANT EXECUTE ON ROUTINE public.${FN}() TO anon;`, 'ON ROUTINE'],
  [
    'grant',
    'GRANT ALL on <fn>',
    `GRANT ALL PRIVILEGES ON FUNCTION ${FN}() TO PUBLIC;`,
    'GRANT ALL PRIVILEGES',
  ],
  [
    'grant',
    'ALL FUNCTIONS IN SCHEMA public',
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated;',
    'ALL FUNCTIONS IN SCHEMA public',
  ],
  [
    'grant',
    'ALL ROUTINES IN SCHEMA public',
    'GRANT EXECUTE ON ALL ROUTINES IN SCHEMA extensions, public TO anon;',
    'ALL ROUTINES IN SCHEMA',
  ],
  // Review round 1: U&-escaped names that never spell the function name, so the tamper tripwire
  // cannot catch them either.
  [
    'grant',
    'U& schema name',
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA U&"publi\\0063" TO anon;',
    'IN SCHEMA U&',
  ],
  [
    'grant',
    'U& grantee',
    'GRANT EXECUTE ON ALL ROUTINES IN SCHEMA public TO U&"an\\006Fn";',
    'TO U&',
  ],
  [
    'disable',
    'DISABLE TRIGGER trg_prs_audit',
    'ALTER TABLE private_registry_skills DISABLE TRIGGER trg_prs_audit;',
    'disables a trigger',
  ],
  [
    'disable',
    // ALL and USER also match the generic identifier arm, so this row pins the shape, not that arm.
    'DISABLE TRIGGER ALL (any target name)',
    'ALTER TABLE IF EXISTS public.private_registry_skills DISABLE TRIGGER ALL;',
    'disables a trigger',
  ],
  [
    'disable',
    'ENABLE REPLICA TRIGGER',
    'ALTER TABLE private_registry_skills ENABLE REPLICA TRIGGER trg_prs_audit;',
    'non-default firing mode',
  ],
  [
    'disable',
    'ENABLE ALWAYS TRIGGER trg_prs_audit_truncate',
    'ALTER TABLE ONLY private_registry_skills ENABLE ALWAYS TRIGGER trg_prs_audit_truncate;',
    'non-default firing mode',
  ],
  [
    'disable',
    'ENABLE REPLICA TRIGGER USER',
    'ALTER TABLE private_registry_skills ENABLE REPLICA TRIGGER USER;',
    'non-default firing mode',
  ],
  [
    'laterTrigger',
    'a constraint trigger',
    'CREATE CONSTRAINT TRIGGER trg_prs_c AFTER UPDATE ON private_registry_skills FOR EACH ROW EXECUTE FUNCTION f();',
    'unreviewed trigger on private_registry_skills',
  ],
  [
    'laterTrigger',
    'a second trigger',
    'CREATE TRIGGER trg_prs_snapshot AFTER INSERT ON private_registry_skills FOR EACH ROW EXECUTE FUNCTION audit_prs_snapshot();',
    'unreviewed trigger on private_registry_skills',
  ],
  [
    'laterTrigger',
    'an overload',
    `CREATE OR REPLACE FUNCTION public.${FN}(p INT) RETURNS TRIGGER AS $$ BEGIN RETURN NULL; END $$ LANGUAGE plpgsql;`,
    'unreviewed overload',
  ],
  [
    'auditSink',
    'CREATE RULE',
    'CREATE RULE suppress AS ON INSERT TO public.audit_logs DO INSTEAD NOTHING;',
    'CREATE RULE targeting audit_logs',
  ],
  [
    'auditSink',
    'CREATE OR REPLACE RULE',
    'CREATE OR REPLACE RULE suppress AS ON INSERT TO audit_logs DO INSTEAD NOTHING;',
    'CREATE RULE targeting audit_logs',
  ],
  [
    'auditSink',
    'CREATE TRIGGER on audit_logs',
    'CREATE TRIGGER t BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION f();',
    'CREATE TRIGGER on audit_logs',
  ],
  [
    'auditSink',
    'CREATE CONSTRAINT TRIGGER on audit_logs',
    'CREATE CONSTRAINT TRIGGER t AFTER INSERT ON public.audit_logs FOR EACH ROW EXECUTE FUNCTION f();',
    'CREATE TRIGGER on audit_logs',
  ],
  [
    'auditSink',
    'ALTER COLUMN SET DATA TYPE',
    'ALTER TABLE audit_logs ALTER COLUMN metadata SET DATA TYPE TEXT;',
    'ALTER COLUMN ... TYPE',
  ],
  [
    'auditSink',
    'ADD CHECK',
    'ALTER TABLE audit_logs ADD CHECK (actor IS NOT NULL);',
    'ADD CONSTRAINT/CHECK',
  ],
  ['auditSink', 'DROP TABLE', 'DROP TABLE IF EXISTS audit_logs;', 'DROP TABLE audit_logs'],
  ['auditSink', 'RENAME', 'ALTER TABLE audit_logs RENAME TO audit_logs_old;', 'RENAME'],
  [
    'auditSink',
    'DISABLE TRIGGER',
    'ALTER TABLE audit_logs DISABLE TRIGGER ALL;',
    'audit_logs ... DISABLE TRIGGER',
  ],
  ['auditSink', 'DROP COLUMN', 'ALTER TABLE audit_logs DROP COLUMN metadata;', 'DROP COLUMN'],
  // SMI-6680 F2's reproduction: a `;` inside a literal must not split the statement before DROP.
  [
    'auditSink',
    'DROP COLUMN after a literal ;',
    "ALTER TABLE public.audit_logs ADD COLUMN note TEXT DEFAULT 'a;b', DROP COLUMN metadata;",
    'DROP COLUMN',
  ],
  [
    'auditSink',
    'ALTER COLUMN TYPE',
    'ALTER TABLE audit_logs ALTER COLUMN metadata TYPE TEXT;',
    'ALTER COLUMN ... TYPE',
  ],
  [
    'auditSink',
    'SET NOT NULL',
    'ALTER TABLE audit_logs ALTER COLUMN actor SET NOT NULL;',
    'SET NOT NULL',
  ],
  [
    'auditSink',
    'ADD CONSTRAINT',
    'ALTER TABLE audit_logs ADD CONSTRAINT c CHECK (true);',
    'ADD CONSTRAINT/CHECK',
  ],
]

/**
 * The GRANT predicate's own case table (SMI-7304 review round 1). The fixture rows below prove the
 * detector fires; these pin each arm of the predicate, negatives included, so a mutation that
 * widens or narrows one arm fails here even when every fixture row still fires.
 */
const GRANT_CASES: Array<[boolean, string, string]> = [
  [
    true,
    'named fn to authenticated',
    `GRANT EXECUTE ON FUNCTION public.${FUNCTION_NAME}() TO authenticated`,
  ],
  [
    true,
    'named fn to PUBLIC, multiline',
    `GRANT EXECUTE\n  ON FUNCTION ${FUNCTION_NAME}()\n  TO PUBLIC`,
  ],
  [true, 'ON ROUTINE named', `GRANT EXECUTE ON ROUTINE public.${FUNCTION_NAME}() TO anon`],
  [
    true,
    'ALL FUNCTIONS IN SCHEMA public',
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated',
  ],
  [
    true,
    'ALL FUNCTIONS IN SCHEMA PUBLIC (uppercase)',
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA PUBLIC TO anon',
  ],
  [
    true,
    'ALL FUNCTIONS IN SCHEMA "public"',
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "public" TO anon',
  ],
  [
    true,
    'ALL FUNCTIONS IN SCHEMA a, public',
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA extensions, public TO anon',
  ],
  [true, 'ALL ROUTINES IN SCHEMA public', 'GRANT EXECUTE ON ALL ROUTINES IN SCHEMA public TO anon'],
  [
    true,
    'GRANT ALL ON ALL FUNCTIONS',
    'GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO authenticated',
  ],
  [
    true,
    'GRANT ALL PRIVILEGES named fn',
    `GRANT ALL PRIVILEGES ON FUNCTION ${FUNCTION_NAME}() TO anon`,
  ],
  [
    true,
    'with grant option',
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated WITH GRANT OPTION',
  ],
  [true, 'several grantees', `GRANT EXECUTE ON FUNCTION ${FUNCTION_NAME}() TO service_role, anon`],
  [true, 'GROUP grantee', `GRANT EXECUTE ON FUNCTION ${FUNCTION_NAME}() TO GROUP authenticated`],
  [
    true,
    'U& function name',
    'GRANT EXECUTE ON FUNCTION public.U&"audit_private_registry_skills_chang\\0065"() TO anon',
  ],
  [true, 'U& grantee', `GRANT EXECUTE ON FUNCTION public.${FUNCTION_NAME}() TO U&"an\\006Fn"`],
  [true, 'U& schema', 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA U&"publi\\0063" TO anon'],
  [
    true,
    'client grantee, other grantor',
    `GRANT EXECUTE ON FUNCTION ${FUNCTION_NAME}() TO anon GRANTED BY postgres`,
  ],
  [
    true,
    'CREATE SCHEMA GRANT element, named fn',
    `CREATE SCHEMA x GRANT EXECUTE ON FUNCTION public.${FUNCTION_NAME}() TO anon`,
  ],
  [
    true,
    'CREATE SCHEMA GRANT element, ALL FUNCTIONS',
    'CREATE SCHEMA x GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO anon',
  ],
  [
    true,
    'CREATE SCHEMA, second GRANT element between CREATEs',
    'CREATE SCHEMA x CREATE TABLE t (i INT) GRANT SELECT ON t TO anon GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated CREATE VIEW v AS SELECT 1',
  ],
  // Review round 2: a quoted identifier is one token, whatever it contains.
  [
    true,
    'quoted grantee containing GRANT',
    `GRANT EXECUTE ON FUNCTION public.${FUNCTION_NAME}() TO "x GRANT y", anon`,
  ],
  // Review round 3: a custom UESCAPE character, in each name position; argument names and types
  // that spell the pinned name are not the routine name.
  [
    true,
    'UESCAPE grantee',
    `GRANT EXECUTE ON FUNCTION public.${FUNCTION_NAME}() TO U&"an!006Fn" UESCAPE '!'`,
  ],
  [
    true,
    'UESCAPE function name',
    `GRANT EXECUTE ON FUNCTION public.U&"audit_private_registry_skills_chang!0065" UESCAPE '!'() TO anon`,
  ],
  [
    true,
    'UESCAPE schema',
    `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA U&"publi!0063" UESCAPE '!' TO anon`,
  ],
  [
    false,
    'argument named like the function',
    `GRANT EXECUTE ON FUNCTION public.other(${FUNCTION_NAME} INTEGER) TO anon`,
  ],
  [
    false,
    'argument type spelling the name',
    `GRANT EXECUTE ON FUNCTION public.other(public.${FUNCTION_NAME}) TO anon`,
  ],
  [
    true,
    'quoted grantee containing CREATE',
    `GRANT EXECUTE ON FUNCTION public.${FUNCTION_NAME}() TO "x CREATE y", anon`,
  ],
  [
    true,
    'quoted schema containing TO',
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "a TO b", public TO anon',
  ],
  [
    true,
    'function list with argument commas',
    `GRANT EXECUTE ON FUNCTION public.other(INT, TEXT), public.${FUNCTION_NAME}() TO anon`,
  ],
  [
    false,
    'one quoted role whose name contains a comma',
    `GRANT EXECUTE ON FUNCTION public.${FUNCTION_NAME}() TO "a, anon"`,
  ],
  // The grantee list ends at the next CREATE SCHEMA element: anon here is a table and a grantee
  // of a different (SELECT) grant, not of the EXECUTE grant.
  [
    false,
    'CREATE SCHEMA, next element is a GRANT',
    `CREATE SCHEMA x GRANT EXECUTE ON FUNCTION public.${FUNCTION_NAME}() TO service_role GRANT SELECT ON t TO anon`,
  ],
  [
    false,
    'CREATE SCHEMA, next element is a CREATE',
    `CREATE SCHEMA x GRANT EXECUTE ON FUNCTION public.${FUNCTION_NAME}() TO service_role CREATE TABLE anon (i INT)`,
  ],
  [
    false,
    'one quoted role whose name contains GRANTED BY',
    `GRANT EXECUTE ON FUNCTION public.${FUNCTION_NAME}() TO "x GRANTED BY anon"`,
  ],
  [
    false,
    'same name, another schema',
    `GRANT EXECUTE ON FUNCTION other.${FUNCTION_NAME}() TO anon`,
  ],
  [
    false,
    'quoted grantee is case-sensitive',
    `GRANT EXECUTE ON FUNCTION public.${FUNCTION_NAME}() TO "Anon"`,
  ],
  [
    false,
    'grantor is the only client role',
    `GRANT EXECUTE ON FUNCTION public.${FUNCTION_NAME}() TO service_role GRANTED BY authenticated`,
  ],
  [
    false,
    'named fn to service_role',
    `GRANT EXECUTE ON FUNCTION public.${FUNCTION_NAME}() TO service_role`,
  ],
  [false, 'role named anon_reader', `GRANT EXECUTE ON FUNCTION ${FUNCTION_NAME}() TO anon_reader`],
  [false, 'other function', 'GRANT EXECUTE ON FUNCTION public.other_fn() TO authenticated'],
  [
    false,
    'ALL FUNCTIONS in another schema',
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA extensions TO anon',
  ],
  [
    false,
    'ALL FUNCTIONS to service_role',
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role',
  ],
  [
    false,
    'REVOKE ALL FUNCTIONS',
    'REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM authenticated',
  ],
  [
    false,
    'REVOKE GRANT OPTION',
    `REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION ${FUNCTION_NAME}() FROM authenticated`,
  ],
  [
    false,
    'default privileges, FUNCTIONS',
    'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO authenticated',
  ],
  [
    false,
    'default privileges, ROUTINES',
    'ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON ROUTINES TO anon',
  ],
  [false, 'ALL TABLES IN SCHEMA', 'GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon'],
  [false, 'GRANT ALL on a table', 'GRANT ALL ON TABLE public.audit_logs TO authenticated'],
  [false, 'role membership', 'GRANT audit_runner TO authenticated'],
  [
    false,
    'CREATE SCHEMA granting tables only',
    'CREATE SCHEMA x GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon',
  ],
]

describe('DEF_RE captures the text after the body (SMI-7304)', () => {
  it('captures an option written after the closing dollar tag, so PINNED_TRAILER can see it', () => {
    // The trailer pin checks the real migrations, whose trailer is empty, so it cannot tell a
    // working capture from one that always returns ''. This pins the capture itself.
    const sql =
      `CREATE OR REPLACE FUNCTION public.${FUNCTION_NAME}()\nRETURNS trigger\nAS $$\nBEGIN\n` +
      '  RETURN NULL;\nEND\n$$ SET search_path = attacker;\n'
    const m = [...sql.matchAll(DEF_RE)]
    expect(m).toHaveLength(1)
    expect(m[0][4]).toBe(' SET search_path = attacker')
  })
})

describe('grantsExecuteToClientRole case table (SMI-7304)', () => {
  it.each(GRANT_CASES)('%s: %s', (want, _label, sql) => {
    expect(grantsExecuteToClientRole(sql)).toBe(want)
  })
})

describe('audit-trigger detectors fire on a later migration (SMI-7304)', () => {
  it.each(DETECTOR_CASES)('%s: %s', (detector, _label, sql, expected) => {
    const offenders = withFixture(sql, (dir) => DETECTORS[detector](dir))
    expect(offenders, `${detector} did not report the fixture`).toEqual(
      expect.arrayContaining([expect.stringContaining(expected)])
    )
    for (const offender of offenders) {
      expect(offender.startsWith(`${LATER_FIXTURE}:`), offender).toBe(true)
      // Every offender says how to resolve it (SMI-6680 F5).
      expect(offender, 'offender carries no remediation text').toMatch(
        /REVIEWED_LATER_MIGRATIONS|no exemption list/
      )
    }
  })

  it('controls: a benign later migration trips no detector', () => {
    const benign =
      'CREATE TABLE public.unrelated (id UUID PRIMARY KEY);\n' +
      'GRANT SELECT ON public.unrelated TO authenticated;\n' +
      'GRANT EXECUTE ON FUNCTION public.other_fn() TO authenticated;\n' +
      'REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM anon;\n' +
      'ALTER TABLE public.unrelated DISABLE TRIGGER ALL;\n' +
      // Future functions only, so it cannot reach the existing pinned one (header, DOES NOT DETECT).
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO authenticated;\n'
    for (const [name, detector] of Object.entries(DETECTORS)) {
      expect(
        withFixture(benign, (dir) => detector(dir)),
        name
      ).toEqual([])
    }
  })

  it('controls: the GRANT check reads the grantees, not the GRANTED BY grantor', () => {
    // Review round 1. Only the GRANT detector is checked: the tamper tripwire flags any mention of
    // the function by design, so it fires on both statements.
    const toClient = `GRANT EXECUTE ON FUNCTION public.${FN}() TO authenticated GRANTED BY service_role;`
    const byClient = `GRANT EXECUTE ON FUNCTION public.${FN}() TO service_role GRANTED BY authenticated;`
    expect(withFixture(toClient, (dir) => grantExecuteViolations(dir)).length).toBeGreaterThan(0)
    expect(withFixture(byClient, (dir) => grantExecuteViolations(dir))).toEqual([])
  })

  it('controls: an offending migration dated before MIGRATION_FILE is out of scope', () => {
    // The same SQL that trips every detector above, dated later and then earlier: proves the
    // later-only filter is what decides scope. The later copy is the presence half, so the earlier
    // copy's empty result cannot come from detectors that simply never fire.
    const sql = DETECTOR_CASES.map(([, , s]) => s).join('\n')
    for (const [name, detector] of Object.entries(DETECTORS)) {
      expect(withFixture(sql, (dir) => detector(dir)).length, `${name}, later`).toBeGreaterThan(0)
      expect(
        withFixture(sql, (dir) => detector(dir), EARLIER_FIXTURE),
        `${name}, earlier`
      ).toEqual([])
    }
  })
})

/**
 * stripComments() escape-string case table (SMI-6114 retro round 4, gate finding on PR #2855).
 * Deliberately NOT gated by describe.skipIf(locked): stripComments() is a pure function of its
 * string argument and reads no migration file, so these regression cases must keep running even
 * when supabase/migrations/ is git-crypt-locked -- unlike the suite above, which needs the real
 * pinned migration content. Each case was executed against this exact implementation (node, outside
 * vitest) before being written down here, per the repo's "measure, don't reason" rule.
 */
describe('stripComments() escape-string handling (SMI-6114 retro round 4)', () => {
  it(
    "does not let a Postgres escape string's own /* hide a real statement after it -- the " +
      "reviewer's exact case (gate round 4)",
    () => {
      const sql =
        "SELECT E'prefix \\' /*';\n" +
        'ALTER TABLE public.audit_logs DROP COLUMN metadata;\n' +
        '/* ordinary comment */'
      const stripped = stripComments(sql)
      // The real ALTER TABLE, hidden by the pre-fix parser closing the E-string early at \', stays
      // visible to auditSinkViolations() ...
      expect(stripped).toMatch(/ALTER\s+TABLE\s+public\.audit_logs\s+DROP\s+COLUMN\s+metadata/)
      // ... and the real trailing block comment is still genuinely stripped, not left behind by an
      // over-correction that stops treating anything named /* as a comment.
      expect(stripped).not.toMatch(/ordinary comment/)
    }
  )

  it(
    "handles a real backslash-escaped backslash inside an escape string (e'\\\\'), without " +
      'losing the statement that follows it',
    () => {
      // Case 1 fails a scanner that refuses to close at any quote preceded by a backslash: it would
      // run the string on past e'\\' and swallow the rule.
      const sql =
        "SELECT e'\\\\';\n" +
        'CREATE RULE suppress_registry_audit AS ON INSERT TO audit_logs DO INSTEAD NOTHING;'
      const stripped = stripComments(sql)
      expect(stripped).toMatch(/CREATE\s+(?:OR\s+REPLACE\s+)?RULE\s+suppress_registry_audit/)

      // Case 1 alone passes with backslash escaping removed, or stepping one character instead of
      // two (SMI-6680 F8): each closes e'\\' at the same quote. Case 2 does not. In e'\\\' /*x*/' the
      // escaped backslash is followed by an escaped quote, so the string runs on and /*x*/ is DATA.
      // A scanner that closes at \' strips /*x*/ as a comment.
      const sql2 = "SELECT e'\\\\\\' /*x*/';\n"
      expect(stripComments(sql2)).toContain('/*x*/')
    }
  )

  it(
    "allows doubled quotes inside an escape string (E'it''s'), which Postgres accepts " +
      'alongside backslash-escaping within the same literal',
    () => {
      // Doubling alone (no backslash in the string) is not a real differentiator here: if an
      // E-string closed too early because doubling were unimplemented, the leftover quote just
      // starts a NEW standard-quoted string, whose own (pre-existing, untouched) doubling support
      // resynchronizes to the same final boundary by coincidence -- a broken-doubling
      // implementation would pass this shape identically to a correct one, the exact decorative-
      // test trap CLAUDE.md's SMI-6598 rule warns about. Mixing a doubled pair with a
      // backslash-escaped quote in the SAME literal breaks that coincidence: verified in node that
      // a doubling-unaware E-string scanner mis-closes after "it", then (lacking backslash-escape
      // awareness in the fallback standard-string branch it lands in) also mis-closes the
      // remaining `'s \' fine'` right after the backslash, leaving a stray quote that starts an
      // unterminated string -- which leaves the real comment below un-stripped (still literal
      // "string" content) where the correct implementation strips it.
      const sql =
        "SELECT E'it''s \\' fine';\n" +
        '/* real comment, must be stripped */ ALTER TABLE public.audit_logs DROP COLUMN metadata;'
      const stripped = stripComments(sql)
      expect(stripped).not.toMatch(/real comment/)
      expect(stripped).toMatch(/ALTER\s+TABLE\s+public\.audit_logs\s+DROP\s+COLUMN\s+metadata/)
    }
  )

  it(
    'only treats E/e as an escape-string opener when it is not the tail of a longer ' +
      'identifier, checked via the preceding character',
    () => {
      // `type` ends in 'e', but the character right before it ('p') is an identifier character,
      // so the quote after it is NOT an escape-string opener. This parses as plain text `type`
      // followed by an ordinary single-quoted string 'x' -- not valid SQL on its own (`type` isn't
      // a legal token there), but it proves the scanner doesn't misparse the quote boundary.
      const sanity = "SELECT type'x';"
      expect(stripComments(sanity)).toBe(sanity)

      // Differentiator: CASE also ends in 'E'. If the preceding-character guard were missing, the
      // backslash right before the first quote would be wrongly read as an escape-string escape,
      // swallowing the real comment that follows as literal (unstripped) string content instead of
      // genuinely stripping it -- proving the guard, not just documenting it.
      const sql =
        "SELECT CASE'\\' /* would stay hidden if wrongly treated as an escape string */' END;\n" +
        'ALTER TABLE public.audit_logs DROP COLUMN metadata;'
      const stripped = stripComments(sql)
      expect(stripped).not.toMatch(/would stay hidden/)
      expect(stripped).toMatch(/ALTER\s+TABLE\s+public\.audit_logs\s+DROP\s+COLUMN\s+metadata/)
    }
  )

  it(
    'agrees that a plain string ends at the quote right after a backslash -- under ' +
      'standard_conforming_strings=on the backslash is literal, not an escape',
    () => {
      const sql =
        "SELECT 'a\\' /* real comment -- only stripped if the string closed at the quote right " +
        "after the backslash */';\n" +
        'ALTER TABLE public.audit_logs DROP COLUMN metadata;'
      const stripped = stripComments(sql)
      expect(stripped).not.toMatch(/only stripped if the string closed/)
      expect(stripped).toMatch(/ALTER\s+TABLE\s+public\.audit_logs\s+DROP\s+COLUMN\s+metadata/)
    }
  )
})
