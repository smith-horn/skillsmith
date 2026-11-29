#!/usr/bin/env npx tsx
/**
 * SMI-7279: read-only measurement of the typosquat reference list against the
 * whole registry. Prints, for each of three lists, its size, how many distinct
 * names the detector flags and how many registry rows carry those names:
 *
 *   1. the shipped snapshot (packages/mcp-server/src/assets/typosquat-reference-snapshot.json)
 *   2. the list the NEW builder produces now (the real `fetchTyposquatReferenceSet`,
 *      so this script measures what ships, not a reimplementation)
 *   3. the new list with the verified-repo exemption (rows from a verified
 *      (owner, repo) are not scanned, as the indexer does after SMI-7279)
 *
 * Only rules 1 and 2 are counted (lookalike characters, edit distance); the
 * authority-affix rule doesn't use the list. The registry read is keyset-paged
 * and checked against an exact count: a short read throws, it never measures a
 * partial registry.
 *
 * Writes nothing. Run by hand, never in CI:
 *   varlock run -- npx tsx scripts/measure-typosquat-reference.mts
 */

import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { fetchTyposquatReferenceSet } from './indexer/typosquat-reference.ts'
import { HIGH_TRUST_AUTHORS } from './indexer/high-trust-authors.ts'
import { scanTyposquat } from '../packages/core/src/security/scanner/typosquat.ts'

const PAGE = 1000
const SNAPSHOT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'packages',
  'mcp-server',
  'src',
  'assets',
  'typosquat-reference-snapshot.json'
)

interface Row {
  id: string
  name: string | null
  repo_url: string | null
}

const bareUrl = (u: string | null): string =>
  (u ?? '').split('/tree/')[0].replace(/\/+$/, '').toLowerCase()

const VERIFIED = new Set(
  HIGH_TRUST_AUTHORS.map((a) => `https://github.com/${a.owner}/${a.repo}`.toLowerCase())
)

/**
 * Every `skills` row, keyset-paged, checked against the exact count. The count
 * is its own head request: combined with the first page, an exact count over
 * the whole table sits close to PostgREST's 8 s statement timeout.
 */
async function readRegistry(sb: SupabaseClient): Promise<Row[]> {
  const head = await sb.from('skills').select('id', { count: 'exact', head: true })
  if (head.error) throw new Error(`registry count: ${head.error.message}`)
  if (typeof head.count !== 'number') throw new Error('registry count: no exact count returned')
  const expected = head.count
  const rows: Row[] = []
  let last = ''
  for (;;) {
    let q = sb
      .from('skills')
      .select('id, name, repo_url')
      .order('id', { ascending: true })
      .limit(PAGE)
    if (last) q = q.gt('id', last)
    const r = await q
    if (r.error) throw new Error(`registry read: ${r.error.message}`)
    const data = (r.data ?? []) as Row[]
    if (data.length === 0) break
    rows.push(...data)
    last = data[data.length - 1].id
  }
  if (rows.length < expected) {
    throw new Error(`registry read: short read, collected ${rows.length}, exact count ${expected}`)
  }
  console.log(`registry rows read ${rows.length} (exact count ${expected})`)
  return rows
}

function tally(
  label: string,
  rows: Row[],
  list: ReadonlySet<string>,
  exemptVerified: boolean
): void {
  const flaggedByName = new Map<string, boolean>()
  const flaggedNames = new Set<string>()
  let flaggedRows = 0
  for (const row of rows) {
    if (!row.name) continue
    if (exemptVerified && VERIFIED.has(bareUrl(row.repo_url))) continue
    let flagged = flaggedByName.get(row.name)
    if (flagged === undefined) {
      flagged = scanTyposquat(row.name, list).some(
        (f) => f.category !== 'typosquat:authority-affix'
      )
      flaggedByName.set(row.name, flagged)
    }
    if (flagged) {
      flaggedRows++
      flaggedNames.add(row.name)
    }
  }
  console.log(
    `${label}: list ${list.size} names, names flagged ${flaggedNames.size}, rows flagged ${flaggedRows}`
  )
}

async function main(): Promise<void> {
  const url = process.env.SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) {
    throw new Error(
      'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required. Run via: ' +
        'varlock run -- npx tsx scripts/measure-typosquat-reference.mts'
    )
  }
  const sb = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })

  const rows = await readRegistry(sb)
  const shipped = new Set<string>(JSON.parse(readFileSync(SNAPSHOT, 'utf-8')).names as string[])
  const fresh = await fetchTyposquatReferenceSet(sb)

  tally('shipped snapshot', rows, shipped, false)
  tally('new builder', rows, fresh, false)
  tally('new builder + verified-repo exemption', rows, fresh, true)

  const probe = ['github', 'docx', 'xlsx', 'tailwind']
  console.log('new list contains:', probe.map((n) => `${n}=${fresh.has(n)}`).join(' '))
  console.log(
    `shipped names missing from the new list: ${[...shipped].filter((n) => !fresh.has(n)).length}`
  )
}

main().catch((err) => {
  console.error('[measure-typosquat-reference] failed:', err)
  process.exit(1)
})
