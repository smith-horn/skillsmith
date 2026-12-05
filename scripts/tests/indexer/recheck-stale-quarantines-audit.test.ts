/**
 * SMI-7325 T19: the read-only re-check of stale quarantines.
 * Fixtures are synthetic (`acme`/`example` names only).
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { runAudit } from '../../indexer/recheck-stale-quarantines-audit.lib.ts'
import type { AuditRecord } from '../../indexer/recheck-stale-quarantines-audit.lib.ts'
import {
  blob,
  lines,
  makeFs,
  makeWorld,
  tsv,
} from './recheck-stale-quarantines-audit.test-helpers.ts'
import type { FakeRepo, RowSpec } from './recheck-stale-quarantines-audit.test-helpers.ts'

const IN = '/snap.tsv'
const OUT = '/out.jsonl'
const CP = '/cp.txt'
const opts = (reserve = 10) => ({ inPath: IN, outPath: OUT, checkpointPath: CP, reserve })
const records = (t: string | undefined): AuditRecord[] => lines(t).map((l) => JSON.parse(l))
const SKILL = 'skills/foo/SKILL.md'
const okRepo = (): FakeRepo => ({ trees: { main: { entries: [blob(SKILL)] } } })
const manyRepos = (n: number): Record<string, FakeRepo> =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`acme/r${i}`, okRepo()]))
const manyRows = (n: number): RowSpec[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `id${i}`,
    repo_url: `https://github.com/acme/r${i}`,
    skill_path: 'skills/foo',
  }))

describe('T19 recheck-stale-quarantines-audit', () => {
  it('has no database access: no supabase import in either source file, and it runs with no env', async () => {
    const dir = new URL('../../indexer/', import.meta.url)
    for (const f of [
      'recheck-stale-quarantines-audit.lib.ts',
      'recheck-stale-quarantines-audit.ts',
    ]) {
      const src = readFileSync(new URL(f, dir), 'utf8')
      const imports = src.split('\n').filter((l) => /^\s*(import|export)\b.*\bfrom\b/.test(l))
      expect(imports.length).toBeGreaterThan(0) // presence: the scan saw import lines
      expect(imports.some((l) => /supabase/i.test(l))).toBe(false)
      expect(src).not.toMatch(/createClient|SUPABASE_/)
    }
    const libSrc = readFileSync(new URL('recheck-stale-quarantines-audit.lib.ts', dir), 'utf8')
    expect(libSrc).toMatch(/from '\.\/_shared\/skill-md-fetch\.ts'/) // the scan reads the real file
    for (const k of Object.keys(process.env)) {
      if (/SUPABASE|GITHUB|GH_/.test(k)) delete process.env[k]
    }
    const world = makeWorld({ 'acme/a': okRepo() })
    const fs = makeFs({
      [IN]: tsv([{ id: 'a1', repo_url: 'https://github.com/acme/a', skill_path: 'skills/foo' }]),
    })
    const res = await runAudit(fs.deps(world.exec), opts())
    expect(res.completed).toBe(true)
    expect(records(fs.files.get(OUT)).map((r) => r.class)).toEqual(['present-at-stored-ref'])
  })

  it('prints the total row count before the first request', async () => {
    const world = makeWorld(manyRepos(3))
    const events: string[] = []
    const fs = makeFs({ [IN]: tsv(manyRows(3)) })
    await runAudit(fs.deps(world.exec, events), opts())
    const firstExec = events.findIndex((e) => e.startsWith('exec '))
    const total = events.findIndex((e) => e === 'log total rows: 3')
    expect(firstExec).toBeGreaterThanOrEqual(0)
    expect(total).toBeGreaterThanOrEqual(0)
    expect(total).toBeLessThan(firstExec)
  })

  it('requests the stored-ref tree before the default tree', async () => {
    const world = makeWorld({
      'acme/a': { trees: { dev: { entries: [blob(SKILL)] }, main: { entries: [blob(SKILL)] } } },
    })
    const fs = makeFs({
      [IN]: tsv([{ id: 'a1', repo_url: 'https://github.com/acme/a/tree/dev/skills/foo' }]),
    })
    await runAudit(fs.deps(world.exec), opts())
    const dev = world.calls.findIndex((p) => p.includes('/git/trees/dev'))
    const main = world.calls.findIndex((p) => p.includes('/git/trees/main'))
    expect(dev).toBeGreaterThanOrEqual(0) // presence: both trees were requested
    expect(main).toBeGreaterThanOrEqual(0)
    expect(dev).toBeLessThan(main)
    expect(records(fs.files.get(OUT))[0].class).toBe('present-at-stored-ref')
  })

  it('classifies mode 120000 as symlink-at-stored-ref and never lists it', async () => {
    const world = makeWorld({
      'acme/link': { trees: { main: { entries: [blob(SKILL, '120000')] } } },
      'acme/real': okRepo(),
    })
    const fs = makeFs({
      [IN]: tsv([
        { id: 'sym1', repo_url: 'https://github.com/acme/link', skill_path: 'skills/foo' },
        {
          id: 'sym2',
          repo_url: 'https://github.com/acme/link',
          skill_path: 'skills/foo',
          reason: 'Repository deleted: 404',
        },
        { id: 'ok1', repo_url: 'https://github.com/acme/real', skill_path: 'skills/foo' },
      ]),
    })
    await runAudit(fs.deps(world.exec), opts())
    const byId = Object.fromEntries(records(fs.files.get(OUT)).map((r) => [r.id, r.class]))
    expect(byId).toEqual({
      sym1: 'symlink-at-stored-ref',
      sym2: 'symlink-at-stored-ref',
      ok1: 'present-at-stored-ref',
    })
    const a = lines(fs.files.get(`${OUT}.restore-a.txt`))
    const b = lines(fs.files.get(`${OUT}.restore-b.txt`))
    expect(a).toEqual(['ok1']) // presence: the same run does list a real file
    expect(b).toEqual([])
    expect([...a, ...b]).not.toContain('sym1')
    expect([...a, ...b]).not.toContain('sym2')
  })

  it('a single-segment tree ref that resolves is NOT ambiguous and reaches list A when the blob is present', async () => {
    const world = makeWorld({ 'acme/a': okRepo(), 'acme/b': okRepo(), 'acme/c': okRepo() })
    const fs = makeFs({
      [IN]: tsv([
        { id: 'tree1', repo_url: 'https://github.com/acme/a/tree/main/skills/foo' },
        { id: 'plain1', repo_url: 'https://github.com/acme/b', skill_path: 'skills/foo' },
        {
          id: 'del1',
          repo_url: 'https://github.com/acme/c',
          skill_path: 'skills/foo',
          reason: 'Repository deleted: gone',
        },
      ]),
    })
    await runAudit(fs.deps(world.exec), opts())
    const recs = Object.fromEntries(records(fs.files.get(OUT)).map((x) => [x.id, x]))
    expect(recs.tree1.class).toBe('present-at-stored-ref')
    expect(recs.tree1.ref).toBe('main')
    expect(recs.tree1.ref_ambiguous).toBe(false)
    expect(lines(fs.files.get(`${OUT}.restore-a.txt`)).sort()).toEqual(['plain1', 'tree1'])
    expect(lines(fs.files.get(`${OUT}.restore-b.txt`))).toEqual(['del1'])
  })

  it('a slashed-ref URL whose first segment 404s is ambiguous and stays out of list A', async () => {
    // `feature` is not a ref of acme/a (only `main` is): the tree call 404s, and the URL has 2+
    // segments after the ref, so the real ref may be `feature/skills`.
    const world = makeWorld({ 'acme/a': okRepo(), 'acme/b': okRepo() })
    const fs = makeFs({
      [IN]: tsv([
        { id: 'amb1', repo_url: 'https://github.com/acme/a/tree/feature/skills/foo' },
        { id: 'ok1', repo_url: 'https://github.com/acme/b/tree/main/skills/foo' },
      ]),
    })
    await runAudit(fs.deps(world.exec), opts())
    const recs = Object.fromEntries(records(fs.files.get(OUT)).map((x) => [x.id, x]))
    expect(recs.amb1.class).toBe('ref_ambiguous')
    expect(recs.amb1.ref_ambiguous).toBe(true)
    // Presence pair: the resolving single-segment row in the same run IS listed, so the
    // exclusion of amb1 is the ambiguity rule and not a broken list.
    expect(recs.ok1.ref_ambiguous).toBe(false)
    expect(lines(fs.files.get(`${OUT}.restore-a.txt`))).toEqual(['ok1'])
  })

  it('a single-segment ref that 404s with no dir is not ambiguous (stored-ref-missing)', async () => {
    const world = makeWorld({ 'acme/a': okRepo() })
    const fs = makeFs({
      [IN]: tsv([{ id: 'miss1', repo_url: 'https://github.com/acme/a/tree/gone' }]),
    })
    await runAudit(fs.deps(world.exec), opts())
    const rec = records(fs.files.get(OUT))[0]
    expect(rec.class).toBe('stored-ref-missing')
    expect(rec.ref_ambiguous).toBe(false)
  })

  it('resumes from a checkpoint: no completed line repeated, none skipped', async () => {
    const repos = manyRepos(8)
    const fs = makeFs({ [IN]: tsv(manyRows(8)) })
    // run 1: a budget of 12 requests above the reserve stops part-way through the second batch
    const w1 = makeWorld(repos, { start: 18 })
    const r1 = await runAudit(fs.deps(w1.exec), opts(6))
    expect(r1.stopped?.reason).toBe('budget')
    const done1 = records(fs.files.get(OUT)).length
    expect(done1).toBeGreaterThan(0)
    expect(done1).toBeLessThan(8)
    expect(fs.files.get(CP)?.trim()).toBe(String(done1))
    // run 2: generous budget, same files
    const w2 = makeWorld(repos)
    const r2 = await runAudit(fs.deps(w2.exec), opts())
    expect(r2.completed).toBe(true)
    const ids = records(fs.files.get(OUT)).map((r) => r.id)
    expect(ids).toEqual(Array.from({ length: 8 }, (_, i) => `id${i}`))
    for (let i = 0; i < done1; i++) {
      expect(w2.calls.some((p) => p.startsWith(`/repos/acme/r${i}`))).toBe(false)
    }
    expect(w2.calls.some((p) => p.startsWith(`/repos/acme/r${done1}`))).toBe(true)
  })

  it('holds the reserve with 4 requests in flight', async () => {
    const reserve = 30
    const world = makeWorld(manyRepos(40), { start: 60 })
    const fs = makeFs({ [IN]: tsv(manyRows(40)) })
    const res = await runAudit(fs.deps(world.exec), opts(reserve))
    expect(res.stopped?.reason).toBe('budget')
    expect(world.maxInFlight).toBe(4) // presence: the concurrent path was exercised
    expect(world.calls.length).toBeGreaterThan(8)
    expect(world.minRemaining).toBeGreaterThanOrEqual(reserve)
  })

  it('retries a 5xx exactly once after 2 s, and gives up after the one retry', async () => {
    const repos = { 'acme/a': okRepo(), 'acme/b': okRepo() }
    const fs = makeFs({
      [IN]: tsv([{ id: 'a1', repo_url: 'https://github.com/acme/a', skill_path: 'skills/foo' }]),
    })
    const sleeps: number[] = []
    const once = makeWorld(repos, {
      override: (p, nth) => (p === '/repos/acme/a' && nth === 1 ? 502 : undefined),
    })
    await runAudit(fs.deps(once.exec, undefined, sleeps), opts())
    expect(once.calls.filter((p) => p === '/repos/acme/a')).toHaveLength(2)
    expect(sleeps).toEqual([2000])
    expect(records(fs.files.get(OUT))[0].class).toBe('present-at-stored-ref')

    const always = makeWorld(repos, { override: (p) => (p === '/repos/acme/a' ? 503 : undefined) })
    const fs2 = makeFs({ [IN]: fs.files.get(IN)! })
    await runAudit(fs2.deps(always.exec), opts())
    expect(always.calls.filter((p) => p === '/repos/acme/a')).toHaveLength(2)
    expect(records(fs2.files.get(OUT))[0].class).toBe('fetch-failed')
  })

  it('stops on 403 with no retry and checkpoints the completed prefix', async () => {
    const world = makeWorld(manyRepos(6), {
      override: (p) => (p === '/repos/acme/r4' ? 403 : undefined),
    })
    const fs = makeFs({ [IN]: tsv(manyRows(6)) })
    const res = await runAudit(fs.deps(world.exec), opts())
    expect(res.stopped?.reason).toBe('rate-limited')
    expect(world.calls.filter((p) => p === '/repos/acme/r4')).toHaveLength(1)
    expect(records(fs.files.get(OUT)).map((r) => r.id)).toEqual(['id0', 'id1', 'id2', 'id3'])
    expect(fs.files.get(CP)?.trim()).toBe('4')
  })

  it('stops with no-response, writing no row and exiting incomplete, when gh gives no HTTP response even after the retry', async () => {
    const calls: string[] = []
    const dead = async (args: string[]) => {
      calls.push(args[2])
      return { stdout: '', code: 1 }
    }
    const fs = makeFs({ [IN]: tsv(manyRows(3)) })
    const res = await runAudit(fs.deps(dead), opts())
    expect(res.stopped?.reason).toBe('no-response')
    expect(res.completed).toBe(false)
    // presence: the first repo was tried and retried exactly once before the run stopped
    expect(calls.filter((p) => p === '/repos/acme/r0')).toHaveLength(2)
    expect(calls.length).toBeLessThanOrEqual(8) // and the run did not go on to hammer every row
    expect(records(fs.files.get(OUT))).toEqual([]) // no row marked fetch-failed
    expect(fs.files.get(CP)?.trim() ?? '0').toBe('0')
  })

  it('control: a 5xx IS an answer, so the row is fetch-failed and the run continues', async () => {
    const world = makeWorld(manyRepos(3), {
      override: (p) => (p === '/repos/acme/r1' ? 502 : undefined),
    })
    const fs = makeFs({ [IN]: tsv(manyRows(3)) })
    const res = await runAudit(fs.deps(world.exec), opts())
    expect(res.completed).toBe(true)
    expect(records(fs.files.get(OUT)).map((r) => r.class)).toEqual([
      'present-at-stored-ref',
      'fetch-failed',
      'present-at-stored-ref',
    ])
  })

  it('stops when a response lacks the rate-limit header', async () => {
    const fs = makeFs({ [IN]: tsv(manyRows(3)) })
    const bare = makeWorld(manyRepos(3), { omitHeader: true })
    const res = await runAudit(fs.deps(bare.exec), opts())
    expect(res.stopped?.reason).toBe('no-header')
    expect(records(fs.files.get(OUT))).toEqual([])
    expect(bare.calls).toHaveLength(1) // sequential until a header is seen
    const control = makeWorld(manyRepos(3))
    const fs2 = makeFs({ [IN]: fs.files.get(IN)! })
    expect((await runAudit(fs2.deps(control.exec), opts())).completed).toBe(true)
    expect(records(fs2.files.get(OUT))).toHaveLength(3)
  })
})
