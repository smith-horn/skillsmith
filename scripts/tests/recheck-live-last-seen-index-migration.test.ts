/**
 * SMI-7308: idx_skills_live_last_seen_at serves the indexer recheck pass-1 query.
 *
 * Static guard over the migration text and the query code (CI has no live Postgres). The behavioural
 * proof is the staging rehearsal and prod build recorded on SMI-7308. SQL comments are stripped before
 * every match, so commenting a line out cannot keep a test green.
 *
 * SMI-7298: the migration is git-crypt encrypted, so its tests read through the shared guard. On a
 * declared lock they skip with the reason; undeclared, they throw. The rollback and the indexer code
 * are plaintext and are checked on every tree.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { describeDecrypted, readDecrypted } from './lib/git-crypt-lock.ts'

const MIG = 'supabase/migrations/20261202000000_smi7308_skills_live_last_seen_index.sql'
const DOWN = 'supabase/rollbacks/20261202000000_smi7308_skills_live_last_seen_index_down.sql'
const RECHECK = 'scripts/indexer/recheck.ts'
const HELPERS = 'scripts/indexer/recheck.helpers.ts'
const NAME = 'idx_skills_live_last_seen_at'

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '')
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
function sql(): string {
  // Only reached inside describeDecrypted(MIG): a null here means the tree changed under the suite.
  const text = readDecrypted(MIG)
  if (text === null) throw new Error(`${MIG} is git-crypt ciphertext inside a decrypted suite`)
  return stripSqlComments(text)
}

/**
 * SQL with every single-quoted literal emptied. Statement searches run on this, so the expected
 * definition string (which itself reads `CREATE INDEX ...`) can never stand in for the statement.
 */
const code = () => sql().replace(/'(?:[^']|'')*'/g, "''")

/** The in-band CREATE INDEX statement (without its semicolon), whitespace-collapsed. */
function createStatement(text: string): string {
  const m = new RegExp(`CREATE\\s+INDEX\\s+${NAME}\\b[^;]*;`, 'i').exec(text)
  return m ? squash(m[0].replace(/;$/, '')) : ''
}

/** The definition string the DO block compares pg_get_indexdef() against. */
function expectedDefinition(text: string): string {
  const m = /v_def\s*<>\s*'([^']*)'/.exec(text)
  return m ? m[1] : ''
}

describeDecrypted(MIG, 'SMI-7308: recheck live last_seen_at index migration', () => {
  it('the index it creates is the definition it checks for (presence control first)', () => {
    const created = createStatement(code())
    const expected = expectedDefinition(sql())
    expect(created).not.toBe('')
    expect(expected).not.toBe('')
    // pg_get_indexdef renders exactly this statement. If the two drift apart, the DO block raises on
    // every environment that built the index out of band, and the migration can never apply.
    expect(created).toBe(expected)
    expect(expected).toBe(
      `CREATE INDEX ${NAME} ON public.skills USING btree (last_seen_at) WHERE (NOT quarantined)`
    )
  })

  it('never uses CREATE INDEX IF NOT EXISTS, which takes ShareLock on skills even as a no-op', () => {
    // Measured on staging 2026-12-02: the no-op holds ShareLock on public.skills to COMMIT.
    expect(code()).toMatch(/CREATE\s+INDEX\s+idx_skills_live_last_seen_at\b/i)
    expect(code()).not.toMatch(/CREATE\s+INDEX\s+(CONCURRENTLY\s+)?IF\s+NOT\s+EXISTS/i)
  })

  it('creates the index only when the name is absent, and raises on a different definition', () => {
    const text = code()
    const lookup = text.search(
      /SELECT\s+pg_get_indexdef\(c\.oid\),\s*i\.indisvalid,\s*i\.indisready\s+INTO\s+v_def,\s*v_valid,\s*v_ready/i
    )
    const guard = text.search(/IF\s+v_def\s+IS\s+NULL\s+THEN/i)
    const create = text.search(/CREATE\s+INDEX\s+idx_skills_live_last_seen_at\b/i)
    const raise = text.search(/ELSIF\s+v_def\s*<>[\s\S]*?RAISE\s+EXCEPTION/i)
    expect(lookup).toBeGreaterThan(-1)
    expect(guard).toBeGreaterThan(lookup)
    expect(create).toBeGreaterThan(guard)
    expect(raise).toBeGreaterThan(create)
  })

  it('refuses an index that exists with the right definition but is not valid and ready', () => {
    // A cancelled CONCURRENTLY build leaves exactly that, and the planner never uses it (PR #3319 gate).
    const text = code()
    // Exactly this join and nothing more: a filter such as AND i.indisvalid would hide an invalid
    // index from the lookup, so the block would reach CREATE INDEX instead of the repair message
    // (PR #3319 confirmation round).
    expect(text).toMatch(/JOIN\s+pg_index\s+i\s+ON\s+i\.indexrelid\s*=\s*c\.oid\s+WHERE\s/i)
    expect(text).not.toMatch(/i\.indisvalid\s*(AND|\bWHERE\b|=)|AND\s+i\.indis(valid|ready)/i)
    const defRaise = text.search(/ELSIF\s+v_def\s*<>/i)
    const validRaise = text.search(
      /ELSIF\s+NOT\s+\(\s*v_valid\s+AND\s+v_ready\s*\)\s+THEN\s+RAISE\s+EXCEPTION/i
    )
    expect(defRaise).toBeGreaterThan(-1)
    expect(validRaise).toBeGreaterThan(defRaise)
  })

  it('runs in one bounded transaction, with CONCURRENTLY kept out of it', () => {
    // The statement form only: the COMMENT ON INDEX text and a RAISE message mention CONCURRENTLY.
    expect(code()).not.toMatch(/\b(CREATE|DROP)\s+INDEX\s+CONCURRENTLY\b/i)
    const text = code()
    const begin = text.search(/^\s*BEGIN\s*;/im)
    const doBlock = text.search(/^\s*DO\s+\$\$/im)
    const comment = text.search(/COMMENT\s+ON\s+INDEX\s+public\.idx_skills_live_last_seen_at\b/i)
    const commit = text.search(/^\s*COMMIT\s*;/im)
    expect(begin).toBeGreaterThan(-1)
    expect(doBlock).toBeGreaterThan(begin)
    expect(comment).toBeGreaterThan(doBlock)
    expect(commit).toBeGreaterThan(comment)
    // The raw text: code() empties literals. The fallback build (a missing index on a small table)
    // needs a usable statement budget; the lock wait stays short.
    expect(sql()).toMatch(/SET\s+LOCAL\s+lock_timeout\s*=\s*'3s'/i)
    expect(sql()).toMatch(/SET\s+LOCAL\s+statement_timeout\s*=\s*'60s'/i)
  })
})

describe('SMI-7308: rollback and query code (plaintext, every tree)', () => {
  it('the rollback drops the same index concurrently', () => {
    const down = stripSqlComments(readFileSync(DOWN, 'utf8'))
    expect(down).toMatch(
      new RegExp(`DROP\\s+INDEX\\s+CONCURRENTLY\\s+IF\\s+EXISTS\\s+public\\.${NAME}\\b`, 'i')
    )
    expect(down).not.toMatch(/\bBEGIN\b/i)
  })

  it('the pass-1 query still matches the index: live rows only, ordered by last_seen_at ascending', () => {
    // The partial predicate (NOT quarantined) serves the query only while pass 1 filters
    // quarantined = false; the index column serves it only while pages are ordered by last_seen_at.
    const recheck = readFileSync(RECHECK, 'utf8')
    const pass1 =
      /pageCandidates\(db,\s*'pass1-prevention'[\s\S]*?\n\s*\)\n/.exec(recheck)?.[0] ?? ''
    expect(pass1).not.toBe('')
    expect(pass1).toMatch(/\.eq\('quarantined',\s*false\)/)
    expect(pass1).toMatch(/\.lt\('last_seen_at',\s*cutoff\)/)
    const helpers = readFileSync(HELPERS, 'utf8')
    expect(helpers).toMatch(/\.order\('last_seen_at',\s*\{\s*ascending:\s*true\s*\}\)/)
  })
})
