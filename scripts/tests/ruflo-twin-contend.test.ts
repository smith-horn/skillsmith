/**
 * scripts/tests/ruflo-twin-contend.test.ts -- SMI-7320 D-10 measurement (twin-contend.mjs,
 * twin-contend-lib.mjs, fd-watch.mjs) without a ruflo image.
 *
 * The pure helpers are called directly. The orchestration runs for real: twin-harness.mjs
 * `contend --allowed` in a throwaway twin layout, with the test-only --twin-dir/--cli/
 * --stall-ms/--exit-ms options pointing it at a fake CLI that speaks line-delimited
 * JSON-RPC, prints the two clean [AgentDB] lines (recorded by the real trace hook) and holds
 * the target open, with env knobs for each failure the gate must catch. TWIN_JUDGES_DIR
 * points the copy at mutated sources (red-tests).
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const REPO = path.resolve(__dirname, '..', '..')
const SRC = process.env.TWIN_JUDGES_DIR ?? path.join(REPO, 'scripts/ruflo-acceptance')
const ACC = path.join(REPO, 'scripts/ruflo-acceptance')
const FILES = [
  'twin-harness.mjs',
  'twin-judges.mjs',
  'twin-embed-judge.mjs',
  'twin-trace-hook.mjs',
  'twin-store-trace.mjs',
  'twin-native-off.mjs',
  'twin-contend.mjs',
  'twin-contend-lib.mjs',
  'twin-guard-recovery.mjs',
  'mcp-probe.mjs',
  'fd-watch.mjs',
]
// The shipped guard, as the runner copies it into a twin; red-tests point this at a mutant.
const GUARD = process.env.TWIN_GUARD_PATH ?? path.join(REPO, 'scripts/ruflo-launch-guard.mjs')
// The guard's only dependency, resolved here the way its operator override names it.
const SQLITE = path.dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json'))
const PLANS = ['twin-allowed-a-plan.json', 'twin-allowed-b-plan.json', 'twin-rehearse-plan.json']
const ROOTS: string[] = []
afterAll(() => {
  for (const r of ROOTS) fs.rmSync(r, { recursive: true, force: true })
})
// A fresh /twin layout and store per case: the trace hook writes beside itself.
function twin() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'twin-contend-'))
  ROOTS.push(root)
  const t = path.join(root, 'twin')
  fs.mkdirSync(path.join(t, 'out'), { recursive: true })
  fs.mkdirSync(path.join(root, 'srv', '.swarm'), { recursive: true })
  for (const f of FILES) {
    const from = fs.existsSync(path.join(SRC, f)) ? path.join(SRC, f) : path.join(ACC, f)
    fs.copyFileSync(from, path.join(t, f))
  }
  for (const f of PLANS) fs.copyFileSync(path.join(ACC, f), path.join(t, f))
  for (const f of ['ruflo-bridge-verdict.mjs', 'is-main-module.mjs'])
    fs.copyFileSync(path.join(REPO, 'scripts/lib', f), path.join(t, f))
  fs.copyFileSync(GUARD, path.join(t, 'ruflo-launch-guard.mjs'))
  fs.writeFileSync(path.join(t, 'fake-cli.mjs'), FAKE)
  return {
    root,
    t,
    srv: path.join(root, 'srv'),
    target: path.join(root, 'srv', '.swarm', 'agentdb-memory.db.ruvector'),
  }
}
const USING = '[AgentDB] Using RuVector backend (native)'
const INIT = '[AgentDB] Initialized with better-sqlite3 + ruvector vector backend'
// The fake CLI. Knobs: FAKE_LINGER_MS (ignore SIGTERM, exit that long after stdin closes),
// FAKE_FAIL_TOOL (reply isError for that tool), FAKE_NO_AGENTDB (print nothing, open nothing),
// FAKE_CREATE_AT_START (every server after the seed opens the target at startup),
// FAKE_LEFTOVER (the seed leaves <target>.agentdb.lock), FAKE_FALLBACK_N (server number N,
// the seed being 1, logs the RuVector fallback instead of opening the target),
// FAKE_NEED_SESSION (hooks_session-end fails without <srv>/.claude-flow/sessions/current.json,
// as 3.84.0's does), FAKE_NATIVE (every server after the seed imports 'ruvector' from
// <root>/pkg/backends/ruvector/<FAKE_NATIVE_FILE or RuVectorBackend.js> and constructs its
// VectorDb; a throw is the fallback), FAKE_SQLITE_PERSIST=write|refuse (a fallback server's
// session-end runs db-fallback.js persistSqlJsDatabase's protocol: takes <target>.agentdb.lock
// with 'wx'; write: opens the temp with 'wx', writes SQLite by fd, renames it onto an absent
// target; refuse: releases the lock without writing, as its state check does). On a fallback:
// FAKE_RVF_WRITE (creates an absent target as an RVF file with an idmap sidecar, as the N-API RVF
// fallback did in the D-10 rerun), FAKE_TOUCH (reads the target, as sql.js's load does),
// FAKE_REWRITE (appends to the target), FAKE_UTIMES (moves only the target's times),
// FAKE_WRITE_ELSEWHERE (writes <srv>/agentdb.rvf, as 3.56.1's RVF fallback does),
// FAKE_CREATE_REMOVE (creates the absent target, then removes it).
// FAKE_SEED_NO_TARGET: the seed never creates the target. FAKE_RUVECTOR_PKG: a working
// 'ruvector' package beside the backend, so an unstubbed import succeeds (a native start).
const FAKE = `
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const E = process.env, target = E.FAKE_TARGET, srv = E.FAKE_SRV
const nf = path.join(srv, '.fake-n')
const n = (fs.existsSync(nf) ? Number(fs.readFileSync(nf, 'utf8')) : 0) + 1
fs.writeFileSync(nf, String(n))
let fd = null
let fellBack = false
const open = () => {
  if (fd !== null) return
  fd = fs.openSync(target, 'a+')
  if (fs.fstatSync(fd).size === 0) fs.writeSync(fd, Buffer.from('726564621a0aa90d0a02000000100000', 'hex'))
}
async function nativeFails() {
  if (Number(E.FAKE_FALLBACK_N) === n) return true
  if (!E.FAKE_NATIVE || n === 1) return false
  const dir = path.join(srv, '..', 'pkg', 'backends', 'ruvector')
  fs.mkdirSync(dir, { recursive: true })
  if (E.FAKE_RUVECTOR_PKG) {
    // A working 'ruvector' the backend resolves when no stub intercepts it.
    const pkg = path.join(srv, '..', 'pkg', 'node_modules', 'ruvector')
    fs.mkdirSync(pkg, { recursive: true })
    fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"ruvector","type":"module","main":"index.js"}')
    fs.writeFileSync(path.join(pkg, 'index.js'), 'export class VectorDb {}\\n')
  }
  const file = path.join(dir, E.FAKE_NATIVE_FILE ?? 'RuVectorBackend.js')
  fs.writeFileSync(file, "export default async () => { const m = await import('ruvector'); return new m.VectorDb() }\\n")
  try {
    await (await import(pathToFileURL(file).href)).default()
    return false
  } catch {
    return true
  }
}
function persist() {
  if (!E.FAKE_SQLITE_PERSIST || !fellBack) return
  const lock = target + '.agentdb.lock'
  fs.closeSync(fs.openSync(lock, 'wx'))
  if (E.FAKE_SQLITE_PERSIST === 'write' && !fs.existsSync(target)) {
    const tmp = path.join(path.dirname(target), '.' + path.basename(target) + '.' + process.pid + '.u.tmp')
    const tfd = fs.openSync(tmp, 'wx')
    fs.writeFileSync(tfd, Buffer.concat([Buffer.from('SQLite format 3\\0'), Buffer.alloc(16)]))
    fs.closeSync(tfd)
    fs.renameSync(tmp, target)
  }
  fs.unlinkSync(lock)
}
function onFallback() {
  if (E.FAKE_TOUCH && fs.existsSync(target)) fs.readFileSync(target)
  if (E.FAKE_REWRITE && fs.existsSync(target)) fs.appendFileSync(target, 'x')
  if (E.FAKE_UTIMES && fs.existsSync(target)) {
    const later = new Date(Date.now() + 5000)
    fs.utimesSync(target, later, later)
  }
  if (E.FAKE_WRITE_ELSEWHERE) fs.writeFileSync(path.join(srv, 'agentdb.rvf'), 'SFVR')
  if (E.FAKE_CREATE_REMOVE && !fs.existsSync(target)) {
    fs.closeSync(fs.openSync(target, 'w'))
    fs.unlinkSync(target)
  }
  if (E.FAKE_RVF_WRITE && !fs.existsSync(target)) {
    const rfd = fs.openSync(target, 'w+')
    fs.writeSync(rfd, Buffer.concat([Buffer.from('SFVR'), Buffer.alloc(12)]))
    fs.closeSync(rfd)
    const tmp = target + '.idmap.json.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, '{}')
    fs.renameSync(tmp, target + '.idmap.json')
  }
}
if (E.FAKE_CREATE_AT_START && n > 1) open()
// FAKE_LINGER_N narrows FAKE_LINGER_MS to server number N.
const linger = Boolean(E.FAKE_LINGER_MS) && (!E.FAKE_LINGER_N || Number(E.FAKE_LINGER_N) === n)
if (linger) process.on('SIGTERM', () => {})
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
const fail = (id) => reply(id, { isError: true, content: [{ type: 'text', text: '{"success":false}' }] })
async function handle(m) {
  if (m.id === undefined) return
  const name = m.params?.name
  if (m.method === 'initialize') return reply(m.id, {})
  if (name && name === E.FAKE_FAIL_TOOL) return fail(m.id)
  if (name === 'memory_bridge_status') {
    for (const s of ['memory.db', 'agentdb-memory.db']) {
      const p = path.join(srv, '.swarm', s)
      if (!fs.existsSync(p)) fs.writeFileSync(p, 'SQLite format 3\\0')
    }
    if (!E.FAKE_NO_AGENTDB) {
      // FAKE_NO_USING_N: server N skips its "Using" line, leaving an incomplete log.
      if (Number(E.FAKE_NO_USING_N) !== n) console.error(${JSON.stringify(USING)})
      if (await nativeFails()) {
        fellBack = true
        console.error('[AgentDB] RuVector initialization failed, trying RVF backend')
        console.error('[AgentDB] Falling back to sql.js RVF backend')
        onFallback()
      } else if (!(E.FAKE_SEED_NO_TARGET && n === 1)) {
        open()
        console.error(${JSON.stringify(INIT)})
      }
    }
    if (E.FAKE_LEFTOVER && n === 1) fs.writeFileSync(target + '.agentdb.lock', '1')
  }
  if (name === 'hooks_session-end') {
    const session = path.join(srv, '.claude-flow', 'sessions', 'current.json')
    if (E.FAKE_NEED_SESSION && !fs.existsSync(session)) return fail(m.id)
    persist()
  }
  reply(m.id, { content: [{ type: 'text', text: '{"success":true}' }] })
}
let buf = ''
let chain = Promise.resolve()
process.stdin.on('data', (c) => {
  buf += c
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i))
    buf = buf.slice(i + 1)
    chain = chain.then(() => handle(m))
  }
})
process.stdin.on('end', () => {
  chain.then(() => {
    if (fd !== null) fs.closeSync(fd)
    setTimeout(() => process.exit(0), linger ? Number(E.FAKE_LINGER_MS) : 0)
  })
})
`
// guardEdit: rewrites the guard copied into the twin (V-16's committed guard mutants); it must
// change the text, so a mutant that no longer matches the shipped guard can't pass silently.
function contend(
  arm: string,
  knobs: Record<string, string> = {},
  extra: string[] = [],
  guardEdit?: (src: string) => string
) {
  const c = twin()
  if (guardEdit) {
    const g = path.join(c.t, 'ruflo-launch-guard.mjs')
    const src = fs.readFileSync(g, 'utf8')
    const edited = guardEdit(src)
    expect(edited, 'the guard mutant must change the shipped guard').not.toBe(src)
    fs.writeFileSync(g, edited)
  }
  const r = spawnSync(
    process.execPath,
    [
      path.join(c.t, 'twin-harness.mjs'),
      'contend',
      '--target',
      c.target,
      '--allowed',
      '--arm',
      arm,
      ...extra,
      '--out-dir',
      path.join(c.t, 'out'),
      '--srv-dir',
      c.srv,
      '--twin-dir',
      c.t,
      '--cli',
      path.join(c.t, 'fake-cli.mjs'),
      '--stall-ms',
      '8000',
      '--exit-ms',
      '2500',
    ],
    {
      encoding: 'utf8',
      timeout: 120_000,
      env: {
        ...process.env,
        FAKE_TARGET: c.target,
        FAKE_SRV: c.srv,
        RUFLO_GUARD_SQLITE_MODULE: SQLITE,
        ...knobs,
      },
    }
  )
  const rec = JSON.parse(fs.readFileSync(path.join(c.t, 'out', 'contend.json'), 'utf8'))
  const row = rec.rows.find(
    (x: { row: string }) => x.row.startsWith('V-13-allowed-') || x.row === 'V-16'
  )
  return { r, rec, row, c }
}
const lib = async (t: string) =>
  await import(pathToFileURL(path.join(t, 'twin-contend-lib.mjs')).href)

describe('contend --allowed: the measurement against a fake CLI', () => {
  it('PASS on a clean sequential run: all seven measurement rows, the server exits recorded', () => {
    const { row, rec } = contend('sequential')
    expect([row.row, row.status], row.reason).toEqual(['V-13-allowed-sequential', 'PASS'])
    const names = rec.rows
      .filter((x: { kind: string }) => x.kind === 'COLLECTED')
      .map((x: { row: string }) => x.row)
    expect(names).toEqual([
      'V-13m-seed',
      'V-13m-snapshot-control',
      'V-13m-snapshots',
      'V-13m-fdflags',
      'V-13m-inventory',
      'V-13m-stacks',
      'V-13m-store-ops',
    ])
    expect([rec.exits.A.exited, rec.exits.B.exited]).toEqual([true, true])
    // The store trace loaded in both servers and saw A's native open of the target.
    const ops = rec.rows.find((x: { row: string }) => x.row === 'V-13m-store-ops').reason
    expect(ops).toMatch(/^A: openSync\(a\+\):<target>; B: /)
  }, 120_000)
  it('the session file is written: a session-end that needs it succeeds (3.84.0 shape)', () => {
    const { row, rec } = contend('sequential', { FAKE_NEED_SESSION: '1' })
    expect([row.status, rec.plans.B], row.reason).toEqual(['PASS', []])
  }, 120_000)
  it('INVALID, not FAIL, when B falls back AND its session-end fails: the gate is not masked', () => {
    const { row, rec } = contend('sequential', {
      FAKE_FALLBACK_N: '3',
      FAKE_FAIL_TOOL: 'hooks_session-end',
    })
    expect(row.status, row.reason).toBe('INVALID')
    expect(rec.gate).toContain('plan step hooks-session-end failed (B)')
    expect(row.reason).toContain('the allowlist judge would also FAIL (process B printed')
  }, 120_000)
  it('FAIL from the allowlist judge when B falls back and the measurement is proven', () => {
    const { row, rec } = contend('sequential', { FAKE_FALLBACK_N: '3' })
    expect([row.status, rec.gate], row.reason).toEqual(['FAIL', null])
    expect(row.reason).toContain('RuVector initialization failed')
  }, 120_000)
})

describe('contend --allowed --arm native-off: B alone, its native backend stubbed out', () => {
  it('PASS when the fallback writes elsewhere (agentdb.rvf) and the target stays absent', () => {
    const { row, rec } = contend('native-off', { FAKE_NATIVE: '1', FAKE_WRITE_ELSEWHERE: '1' })
    expect([row.row, row.status], row.reason).toEqual(['V-13-allowed-native-off', 'PASS'])
    expect(rec.nativeOff).toEqual({ intercepts: 1, ctors: 1, fallback: true })
    expect(rec.evidence).toEqual({ touched: false, targetHeld: false, wroteElsewhere: true })
    expect([rec.snaps.beforeStart, rec.snaps.bExit]).toEqual([{ exists: false }, { exists: false }])
    expect(rec.exits.A).toBeUndefined()
    const ops = rec.rows.find((x: { row: string }) => x.row === 'V-13m-store-ops').reason
    expect(ops).toBe('B: writeFileSync:agentdb.rvf')
  }, 120_000)
  it('INVALID when the target stays absent and no fallback write is seen: "still absent" proves nothing', () => {
    const { row, rec } = contend('native-off', { FAKE_NATIVE: '1' })
    expect([row.status, rec.evidence.wroteElsewhere, rec.gate], row.reason).toEqual([
      'INVALID',
      false,
      null,
    ])
    expect(row.reason).toContain('no fallback write was seen')
  }, 120_000)
  it('INVALID when the persist only takes and releases its lock: a lock is not a write', () => {
    const { row, rec } = contend('native-off', { FAKE_NATIVE: '1', FAKE_SQLITE_PERSIST: 'refuse' })
    expect([row.status, rec.evidence.wroteElsewhere], row.reason).toEqual(['INVALID', false])
    const ops = rec.rows.find((x: { row: string }) => x.row === 'V-13m-store-ops').reason
    expect(ops).toBe('B: openSync(wx):<lock> unlinkSync:<lock>')
  }, 120_000)
  it('INVALID when the fallback creates the target and removes it: it existed during the run', () => {
    const { row, rec } = contend('native-off', {
      FAKE_NATIVE: '1',
      FAKE_CREATE_REMOVE: '1',
      FAKE_WRITE_ELSEWHERE: '1',
    })
    expect([row.status, rec.evidence.targetHeld, rec.snaps.bExit], row.reason).toEqual([
      'INVALID',
      true,
      { exists: false },
    ])
    expect(row.reason).toContain('existed during the run')
  }, 120_000)
  it('FAIL when the fallback creates an RVF file at the redb path (the D-10 rerun), with no lock', () => {
    const { row, rec } = contend('native-off', { FAKE_NATIVE: '1', FAKE_RVF_WRITE: '1' })
    expect([row.status, /left a RVF file/.test(row.reason)], row.reason).toEqual(['FAIL', true])
    const ops = rec.rows.find((x: { row: string }) => x.row === 'V-13m-store-ops').reason
    expect(ops).toContain('openSync(w+):<target>')
    expect(ops).not.toContain('<lock>')
  }, 120_000)
  it('FAIL when the fallback writes SQLite at the redb path; the persist is in V-13m-store-ops', () => {
    const { row, rec } = contend('native-off', { FAKE_NATIVE: '1', FAKE_SQLITE_PERSIST: 'write' })
    expect([row.status, /left a SQLite file/.test(row.reason)], row.reason).toEqual(['FAIL', true])
    const ops = rec.rows.find((x: { row: string }) => x.row === 'V-13m-store-ops').reason
    for (const op of ['openSync(wx):<lock>', 'openSync(wx):<tmp>', 'renameSync:<tmp>><target>'])
      expect(ops, op).toContain(op)
  }, 120_000)
  it('INVALID when the backend is imported from elsewhere: a fallback the stub did not cause', () => {
    const { row, rec } = contend('native-off', {
      FAKE_NATIVE: '1',
      FAKE_NATIVE_FILE: 'OtherBackend.js',
    })
    expect([row.status, rec.nativeOff.fallback], row.reason).toEqual(['INVALID', true])
    expect(row.reason).toContain('native-off stub never intercepted')
    // The fallback is native-off's stimulus, so the allowlist judge is never cited for it.
    expect(row.reason).not.toContain('allowlist judge')
  }, 120_000)
  it('INVALID when nothing falls back at all', () => {
    const { row } = contend('native-off')
    expect([row.status, row.reason.includes('B logged no RuVector fallback')], row.reason).toEqual([
      'INVALID',
      true,
    ])
  }, 120_000)
})

describe('contend --allowed --arm native-off-present: the seed keeps a redb target, B alone', () => {
  it('PASS when the fallback reads the redb target and leaves it byte-identical', () => {
    const { row, rec } = contend('native-off-present', { FAKE_NATIVE: '1', FAKE_TOUCH: '1' })
    expect([row.row, row.status], row.reason).toEqual(['V-13-allowed-native-off-present', 'PASS'])
    expect(rec.evidence.touched).toBe(true)
    expect(rec.snaps.bExit.sha256).toBe(rec.snaps.beforeStart.sha256)
    expect(rec.snaps.beforeStart.exists).toBe(true)
  }, 120_000)
  it('FAIL when the fallback changes the retained redb target', () => {
    const { row, rec } = contend('native-off-present', { FAKE_NATIVE: '1', FAKE_REWRITE: '1' })
    expect([row.status, /changed the redb target/.test(row.reason)], row.reason).toEqual([
      'FAIL',
      true,
    ])
    expect(rec.snaps.bExit.sha256).not.toBe(rec.snaps.beforeStart.sha256)
  }, 120_000)
  it('FAIL when the fallback only moves the target\'s times: bytes equal is not "unchanged"', () => {
    const { row, rec } = contend('native-off-present', {
      FAKE_NATIVE: '1',
      FAKE_TOUCH: '1',
      FAKE_UTIMES: '1',
    })
    expect([row.status, row.reason.includes('mtimeMs')], row.reason).toEqual(['FAIL', true])
    expect(rec.snaps.bExit.sha256).toBe(rec.snaps.beforeStart.sha256)
  }, 120_000)
  it('INVALID when the fallback never reaches the target: "unchanged" proves nothing', () => {
    const { row, rec } = contend('native-off-present', { FAKE_NATIVE: '1' })
    expect([row.status, rec.evidence.touched, rec.gate], row.reason).toEqual([
      'INVALID',
      false,
      null,
    ])
    expect(row.reason).toContain('never reached the target')
  }, 120_000)
  it('INVALID when the seed leaves no redb target to keep', () => {
    const { row } = contend('native-off-present', { FAKE_NATIVE: '1', FAKE_SEED_NO_TARGET: '1' })
    expect(
      [row.status, row.reason.includes('seed: the seed left no redb target')],
      row.reason
    ).toEqual(['INVALID', true])
  }, 120_000)
})

describe('contend --allowed --arm guard-recovery (V-16): the shipped guard, end to end', () => {
  const RECOVER = { FAKE_NATIVE: '1', FAKE_RVF_WRITE: '1', FAKE_RUVECTOR_PKG: '1' }
  const steps = (rec: { steps: { name: string; ok: boolean }[] }) =>
    rec.steps.map((s) => `${s.name}:${s.ok}`)
  it('PASS: the guard refuses the RVF store, and the recovery path restores a redb store', () => {
    const { row, rec, c } = contend('guard-recovery', RECOVER)
    expect([row.row, row.status], row.reason).toEqual(['V-16', 'PASS'])
    expect(steps(rec)).toEqual([
      '2 native-off start:true',
      '3 guard on RVF:true',
      '4 guard on absent, no marker:true',
      '5 guard on absent, marker:true',
      '6 native start:true',
      '7 guard on redb, no marker:true',
    ])
    // The RVF file and its idmap were quarantined, never deleted; the marker is gone.
    expect(rec.quarantined.sort()).toEqual([
      'agentdb-memory.db.ruvector',
      'agentdb-memory.db.ruvector.idmap.json',
    ])
    expect(fs.existsSync(path.join(c.srv, '.swarm', '.allow-store-create'))).toBe(false)
    const names = rec.rows.map((x: { row: string }) => x.row)
    expect(names).toEqual(['V-13m-seed', 'V-16-steps', 'V-16-counts', 'V-16'])
  }, 120_000)
  it('INVALID when the native-off start leaves no RVF file: nothing to test the guard on', () => {
    const { row, rec } = contend('guard-recovery', { FAKE_NATIVE: '1', FAKE_RUVECTOR_PKG: '1' })
    expect([row.status, steps(rec)], row.reason).toEqual(['INVALID', ['2 native-off start:false']])
  }, 120_000)
  const UPTO5 = [
    '2 native-off start:true',
    '3 guard on RVF:true',
    '4 guard on absent, no marker:true',
    '5 guard on absent, marker:true',
  ]
  const markerAt = (c: { srv: string }) => path.join(c.srv, '.swarm', '.allow-store-create')
  it('FAIL at step 6 when the supervised start falls back again; the marker is still removed', () => {
    const { row, rec, c } = contend('guard-recovery', { FAKE_NATIVE: '1', FAKE_RVF_WRITE: '1' })
    expect([row.status, row.reason.startsWith('step 6')], row.reason).toEqual(['FAIL', true])
    expect(steps(rec)).toEqual([...UPTO5, '6 native start:false'])
    expect([rec.markerGone, fs.existsSync(markerAt(c))]).toEqual([true, false])
  }, 120_000)
  it('FAIL at step 6 when the native log is incomplete (no "Using" line): INVALID logs never count', () => {
    const { row, rec } = contend('guard-recovery', { ...RECOVER, FAKE_NO_USING_N: '3' })
    expect([row.status, row.reason.startsWith('step 6')], row.reason).toEqual(['FAIL', true])
    expect(steps(rec)).toEqual([...UPTO5, '6 native start:false'])
  }, 120_000)
  it('INVALID when the supervised start never exits; the marker is still removed', () => {
    const { row, rec, c } = contend('guard-recovery', {
      ...RECOVER,
      FAKE_LINGER_MS: '6000',
      FAKE_LINGER_N: '3',
    })
    expect([row.status, row.reason.includes('native server did not exit')], row.reason).toEqual([
      'INVALID',
      true,
    ])
    expect([rec.markerGone, fs.existsSync(markerAt(c))]).toEqual([true, false])
  }, 120_000)
  // Committed guard mutants, one per refusal or acceptance step, made from the shipped text.
  for (const [n, what, edit] of [
    [
      3,
      'accepts any present store',
      (s: string) => s.replace("toString('latin1') !== 'redb') {", "toString('latin1') === 'x') {"),
    ],
    [
      4,
      'lets an absent store through without a marker',
      (s: string) => s.replace('      st = lstatSync(marker)\n', '      return\n'),
    ],
    [
      5,
      'never sees the marker',
      (s: string) =>
        s.replace('      st = lstatSync(marker)\n', "      st = lstatSync(marker + '.x')\n"),
    ],
    [
      7,
      'talks about a marker on a healthy redb store',
      (s: string) =>
        s.replace(
          'function checkStore(swarmDir) {\n',
          "function checkStore(swarmDir) {\n  note('creation marker (mutant)')\n"
        ),
    ],
  ] as const) {
    it(`FAIL at step ${n} with a guard that ${what}`, () => {
      const { row, rec } = contend('guard-recovery', RECOVER, [], edit)
      expect([row.status, row.reason.startsWith(`step ${n}`)], row.reason).toEqual(['FAIL', true])
      expect(steps(rec).at(-1)).toMatch(new RegExp(`^${n} .*:false$`))
    }, 120_000)
  }
  it('refuses --control: the store check is 3.84.0 work (exit 2)', () => {
    const c = twin()
    const r = spawnSync(
      process.execPath,
      [
        path.join(c.t, 'twin-harness.mjs'),
        'contend',
        '--target',
        c.target,
        '--allowed',
        '--arm',
        'guard-recovery',
        '--control',
        '--out-dir',
        path.join(c.t, 'out'),
        '--srv-dir',
        c.srv,
        '--twin-dir',
        c.t,
      ],
      { encoding: 'utf8' }
    )
    expect([r.status, r.stderr.includes('candidate only')], r.stderr).toEqual([2, true])
    // Refused before any work: no measurement record was written.
    expect(fs.existsSync(path.join(c.t, 'out', 'contend.json'))).toBe(false)
  })
})

describe('contend --allowed: more measurement cases against a fake CLI', () => {
  it('PASS on a clean simultaneous run, released from the start gate', () => {
    const { row, rec } = contend('simultaneous', {}, ['--control'])
    expect([row.row, row.status], row.reason).toEqual(['V-13-allowed-simultaneous-control', 'PASS'])
    expect(rec.snaps.beforeRelease).toEqual({ exists: false })
  }, 120_000)
  it('INVALID when a server outlives its probe past --exit-ms (the probe exit is not the server exit)', () => {
    const { row } = contend('sequential', { FAKE_LINGER_MS: '6000' })
    expect([row.status, /did not exit/.test(row.reason)], row.reason).toEqual(['INVALID', true])
  }, 120_000)
  it('INVALID when a planned reply fails: a failed hooks_session-end is not "B did not write"', () => {
    const { row } = contend('sequential', { FAKE_FAIL_TOOL: 'hooks_session-end' })
    expect(
      [row.status, row.reason.includes('plan step hooks-session-end failed (B)')],
      row.reason
    ).toEqual(['INVALID', true])
  }, 120_000)
  it('INVALID when the target already exists at the simultaneous release', () => {
    const { row } = contend('simultaneous', { FAKE_CREATE_AT_START: '1' })
    expect(
      [row.status, row.reason.includes('before the simultaneous release')],
      row.reason
    ).toEqual(['INVALID', true])
  }, 120_000)
  it('INVALID when A never holds with a backend line (sequential arm enforced)', () => {
    const { row } = contend('sequential', { FAKE_NO_AGENTDB: '1' })
    expect(
      [row.status, row.reason.includes('A holding with a backend line not reached')],
      row.reason
    ).toEqual(['INVALID', true])
  }, 120_000)
  it('INVALID when the seed leaves a persist lock beside the target', () => {
    const { row, rec } = contend('sequential', { FAKE_LEFTOVER: '1' })
    expect([row.status, row.reason.includes('seed: leftovers')], row.reason).toEqual([
      'INVALID',
      true,
    ])
    expect(rec.rows.find((x: { row: string }) => x.row === 'V-13m-seed').reason).toMatch(
      /leftovers/
    )
  }, 120_000)
})

describe('contend --allowed: grammar', () => {
  it('refuses --arm without --allowed, --allowed without --arm, and an unknown arm (exit 2)', () => {
    const c = twin()
    for (const [args, why] of [
      [['--target', '/x', '--arm', 'sequential'], '--arm needs --allowed'],
      [['--target', '/x', '--allowed'], '--allowed needs --arm'],
      [['--target', '/x', '--allowed', '--arm', 'both'], '--allowed needs --arm'],
    ] as const) {
      const r = spawnSync(
        process.execPath,
        [path.join(c.t, 'twin-harness.mjs'), 'contend', ...args],
        {
          encoding: 'utf8',
        }
      )
      expect([r.status, r.stderr.includes(why)], r.stderr).toEqual([2, true])
    }
  })
})

describe('twin-contend-lib: instruments and the gate', () => {
  it('snapshot: equal with no writer; a write changes hash, size, mtime and ctime but not ino', async () => {
    const c = twin()
    const { snapshot } = await lib(c.t)
    const p = path.join(c.srv, 'target')
    fs.writeFileSync(p, 'redb')
    fs.utimesSync(p, new Date(1_000_000), new Date(1_000_000))
    const [a, b] = [snapshot(p), snapshot(p)]
    expect(a).toEqual(b)
    expect([typeof a.ino, typeof a.mtimeMs, typeof a.ctimeMs]).toEqual([
      'string',
      'number',
      'number',
    ])
    fs.appendFileSync(p, 'x')
    const d = snapshot(p)
    expect([d.sha256 !== a.sha256, d.size, d.ino, d.mtimeMs > a.mtimeMs]).toEqual([
      true,
      5,
      a.ino,
      true,
    ])
    expect(snapshot(path.join(c.srv, 'nope'))).toEqual({ exists: false })
    // Only ENOENT is absent: a path through a regular file is ENOTDIR, recorded as an error.
    expect(snapshot(path.join(p, 'under-a-file'))).toEqual({ exists: null, error: 'ENOTDIR' })
  })
  it('inventory and seedLeftovers: every file with its head; the seed leftovers named', async () => {
    const c = twin()
    const { inventory, seedLeftovers, LEFTOVER_RE } = await lib(c.t)
    const { walk } = await import(pathToFileURL(path.join(c.t, 'twin-judges.mjs')).href)
    fs.writeFileSync(path.join(c.srv, 'agentdb.rvf'), 'SFVR0123456789abcdefXYZ')
    const tmp = `.${path.basename(c.target)}.123.abcd.tmp`
    for (const f of [
      `${path.basename(c.target)}-wal`,
      `${path.basename(c.target)}.agentdb.lock`,
      tmp,
    ])
      fs.writeFileSync(path.join(c.srv, '.swarm', f), '')
    const inv = inventory(c.srv, walk)
    const rvf = inv.files.find((x: { path: string }) => x.path.endsWith('agentdb.rvf'))
    expect([rvf.head, rvf.size, inv.errors]).toEqual([
      Buffer.from('SFVR0123456789ab').toString('hex'),
      23,
      [],
    ])
    expect(
      seedLeftovers(c.target, inv.files)
        .map((p: string) => path.basename(p))
        .sort()
    ).toEqual(
      [tmp, `${path.basename(c.target)}-wal`, `${path.basename(c.target)}.agentdb.lock`].sort()
    )
    expect(inv.files.filter((x: { path: string }) => LEFTOVER_RE.test(x.path))).toHaveLength(3)
  })
  it('waitServerExit: a running pid times out; an exited one is recorded as exited', async () => {
    const c = twin()
    const { waitServerExit } = await lib(c.t)
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'])
    const pidFile = path.join(c.t, 'out', 'x.pid')
    fs.writeFileSync(pidFile, String(child.pid))
    expect((await waitServerExit(pidFile, 200)).exited).toBe(false)
    const done = await waitServerExit(pidFile, 5000)
    expect([done.exited, ['gone', 'zombie'].includes(done.state)]).toEqual([true, true])
    expect((await waitServerExit(path.join(c.t, 'out', 'none.pid'), 100)).why).toBe(
      'no pid recorded'
    )
  })
  it('pidState: only a missing /proc entry is "gone"; another read error is unknown, never exited', async () => {
    const c = twin()
    const { pidState } = await lib(c.t)
    const orig = fs.readFileSync
    const fake = (code: string) => () => {
      throw Object.assign(new Error(code), { code })
    }
    try {
      ;(fs as { readFileSync: unknown }).readFileSync = fake('ENOENT')
      expect(pidState('123').state).toBe('gone')
      ;(fs as { readFileSync: unknown }).readFileSync = fake('EACCES')
      expect([pidState('123').state, pidState('123').error]).toEqual(['error', 'EACCES'])
    } finally {
      ;(fs as { readFileSync: unknown }).readFileSync = orig
    }
  })
  it('planReport: a missing, errored or success:false reply, or a bad outcome, is named', async () => {
    const c = twin()
    const { planReport } = await lib(c.t)
    const plan = path.join(c.t, 'twin-allowed-b-plan.json')
    const ok = (label: string) => ({
      label,
      message: { result: { content: [] } },
      parsed: { success: true },
    })
    const all = ['memory-bridge-status', 'hooks-session-start', 'hooks-session-end'].map(ok)
    expect(planReport({ outcome: 'ok', responses: all }, plan)).toEqual([])
    expect(planReport({ outcome: 'ok', responses: all.slice(0, 2) }, plan)).toEqual([
      'hooks-session-end',
    ])
    const sf = [...all.slice(0, 2), { ...ok('hooks-session-end'), parsed: { success: false } }]
    expect(planReport({ outcome: 'ok', responses: sf }, plan)).toEqual(['hooks-session-end'])
    expect(planReport({ outcome: 'start-gate-timeout', responses: all }, plan)).toEqual([
      '(probe outcome start-gate-timeout)',
    ])
  })
  it('allowedGate: each unproven condition is named; a clean measurement is null', async () => {
    const c = twin()
    const { allowedGate } = await lib(c.t)
    const s = { exists: true, size: 1, ino: '1', sha256: 'aa' }
    const g = {
      seed: { ok: true },
      exits: { A: { exited: true }, B: { exited: true } },
      plans: { A: [], B: [] },
      control: { stable: true, moved: true, s1: s },
      snaps: { bExit: s, aExit: { exists: false } },
      watchers: { w1: { sweeps: 4 }, w2: { sweeps: 9 }, w3: { sweeps: 2 } },
      waits: { x: true },
      arm: 'simultaneous',
      beforeRelease: { exists: false },
      inventoryErrors: [],
    }
    expect(allowedGate(g)).toBeNull()
    for (const [k, v, why] of [
      ['control', { stable: false, moved: true, s1: s }, 'snapshot control'],
      ['control', { stable: true, moved: false, s1: s }, 'snapshot control'],
      ['control', { stable: true, moved: true, s1: { exists: true } }, 'snapshot control'],
      ['snaps', { bExit: { exists: true, sha256: null } }, 'snapshot bExit unreadable'],
      ['snaps', { bExit: { exists: null, error: 'EACCES' } }, 'snapshot bExit unreadable'],
      ['watchers', { w1: { sweeps: 4 }, w2: null, w3: { sweeps: 2 } }, 'fd-watch w2 unread'],
      [
        'watchers',
        { w1: { sweeps: 4 }, w2: { sweeps: 0 }, w3: { sweeps: 2 } },
        'fd-watch w2 never swept',
      ],
      ['watchers', { w1: {}, w2: { sweeps: 9 }, w3: { sweeps: 2 } }, 'fd-watch w1 never swept'],
      ['exits', { A: { exited: false, state: 'error', error: 'EACCES' } }, 'A server did not exit'],
      ['exits', {}, 'A server exit not recorded'],
      ['watchers', {}, 'fd-watch w2 missing'],
      ['beforeRelease', { exists: true }, 'before the simultaneous release'],
      ['waits', { 'both backend lines': false }, 'both backend lines not reached'],
      ['exits', { A: { exited: false, state: 'running' } }, 'A server did not exit'],
      ['plans', { B: ['hooks-session-end'] }, 'plan step hooks-session-end failed (B)'],
      ['seed', { ok: false, why: 'leftovers [x]' }, 'seed: leftovers'],
      ['storeOps', { A: [], B: null }, 'store trace B missing'],
      ['storeOps', { A: [{ op: 'dropped' }], B: [] }, 'store trace A truncated'],
      ['storeOps', { A: [], B: [{ op: 'append-failed' }] }, 'store trace B truncated'],
      ['storeOps', { A: [], B: [{ op: 'unparsed' }] }, 'store trace B truncated'],
    ] as const)
      expect(allowedGate({ ...g, [k]: v }) ?? '(null: nothing named)', `${k} ${why}`).toContain(why)
    // native-off: B alone; its stub, constructor and fallback are each required.
    const off = {
      ...g,
      arm: 'native-off',
      exits: { B: { exited: true } },
      plans: { B: [] },
      storeOps: { B: [] },
      nativeOff: { intercepts: 1, ctors: 1, fallback: true },
    }
    expect(allowedGate(off)).toBeNull()
    const ok = { intercepts: 1, ctors: 1, fallback: true }
    for (const [v, why] of [
      [{ ...ok, intercepts: 0 }, 'native-off stub never intercepted'],
      [{ ...ok, ctors: 0 }, 'native-off stub VectorDb never constructed'],
      [{ ...ok, fallback: false }, 'B logged no RuVector fallback'],
    ] as const)
      expect(allowedGate({ ...off, nativeOff: v }) ?? '(null)', why).toContain(why)
    expect(allowedGate({ ...off, beforeRelease: { exists: true } }) ?? '(null)').toContain(
      'before the native-off start'
    )
    expect(allowedGate({ ...off, exits: {} }) ?? '(null)').toContain('B server exit not recorded')
    // native-off-present: the same known-positives, and a readable redb target at the start.
    const redbHead = Buffer.from('redb\x1a\x0a', 'latin1').toString('hex')
    const present = { ...off, arm: 'native-off-present', beforeRelease: s, beforeHead: redbHead }
    expect(allowedGate(present)).toBeNull()
    expect(allowedGate({ ...present, nativeOff: { ...ok, ctors: 0 } }) ?? '(null)').toContain(
      'never constructed'
    )
    for (const [k, v] of [
      ['beforeRelease', { exists: false }],
      ['beforeRelease', { exists: true, sha256: null }],
      ['beforeHead', Buffer.from('SFVR', 'latin1').toString('hex')],
      ['beforeHead', null],
    ] as const)
      expect(
        allowedGate({ ...present, [k]: v }) ?? '(null)',
        `${k} ${JSON.stringify(v)}`
      ).toContain('no readable redb target before the native-off-present start')
  })
  it('nativeOffVerdict: non-redb FAILs on its own; absent PASSes only with a write seen elsewhere', async () => {
    const c = twin()
    const { nativeOffVerdict } = await lib(c.t)
    const hex = (s: string) => Buffer.from(s, 'latin1').toString('hex')
    const gone = { exists: false }
    expect(nativeOffVerdict(gone, null, { wroteElsewhere: true }).status).toBe('PASS')
    expect(nativeOffVerdict(gone, null, { wroteElsewhere: false }).status).toBe('INVALID')
    // Absent at the end but held during the run: INVALID even with a write elsewhere.
    const held = nativeOffVerdict(gone, null, { wroteElsewhere: true, targetHeld: true })
    expect([held.status, held.reason.includes('existed during the run')]).toEqual(['INVALID', true])
    expect(
      nativeOffVerdict({ exists: true }, hex('redb\x1a\x0a'), { wroteElsewhere: true }).status
    ).toBe('INVALID')
    for (const [head, kind] of [
      ['SFVR', 'RVF'],
      ['SQLite format 3\0', 'SQLite'],
      ['JUNK', 'unrecognised'],
    ]) {
      // No write evidence needed: a non-redb file at the target is FAIL by itself.
      const v = nativeOffVerdict({ exists: true }, hex(head), {})
      expect([v.status, v.reason.includes(kind)], head).toEqual(['FAIL', true])
    }
    const empty = nativeOffVerdict({ exists: true }, '', {})
    expect([empty.status, empty.reason.includes('empty or unread')]).toEqual(['FAIL', true])
  })
  it('nativeOffPresentVerdict: any change, times included, FAILs; unchanged PASSes only if reached', async () => {
    const c = twin()
    const { nativeOffPresentVerdict } = await lib(c.t)
    const redb = Buffer.from('redb\x1a\x0a', 'latin1').toString('hex')
    const b = { exists: true, sha256: 'aa', size: 9, ino: '7', mtimeMs: 100.5, ctimeMs: 100.5 }
    expect(nativeOffPresentVerdict(b, b, redb, { touched: true }).status).toBe('PASS')
    expect(nativeOffPresentVerdict(b, b, redb, { touched: false }).status).toBe('INVALID')
    for (const after of [
      { ...b, sha256: 'bb' },
      { ...b, size: 10 },
      { ...b, ino: '8' },
      { ...b, mtimeMs: 101 },
      { ...b, ctimeMs: 101 },
      { exists: false },
    ])
      expect(
        nativeOffPresentVerdict(b, after, redb, { touched: true }).status,
        JSON.stringify(after)
      ).toBe('FAIL')
    const rvf = Buffer.from('SFVR', 'latin1').toString('hex')
    expect(nativeOffPresentVerdict(b, b, rvf, { touched: true }).status).toBe('FAIL')
  })
  it('fallbackEvidence: only successful calls on exact paths count; opening read-write is not a write', async () => {
    const c = twin()
    const { fallbackEvidence } = await lib(c.t)
    const t = '/s/.swarm/agentdb-memory.db.ruvector'
    const none = { touched: false, targetHeld: false, wroteElsewhere: false }
    const ev = (recs: object[], extra: object = {}) =>
      fallbackEvidence({ recs, target: t, fdObs: [], bPid: '9', files: [], ...extra })
    expect(ev([])).toEqual(none)
    expect(ev([{ op: 'loaded' }])).toEqual(none)
    // Reaching the target: a successful open or read of the target itself.
    for (const r of [
      { op: 'readFileSync', path: t, ok: true },
      { op: 'openSync', flags: 'r', path: t, ok: true },
    ])
      expect(ev([r]), JSON.stringify(r)).toEqual({ ...none, touched: true })
    // Not reaching it: failed calls, its lock, idmap or temps, a same-named file elsewhere.
    for (const r of [
      { op: 'readFileSync', path: t, ok: false, code: 'ENOENT' },
      { op: 'openSync', flags: 'wx', ok: false, code: 'EEXIST', path: `${t}.agentdb.lock` },
      { op: 'readFileSync', path: `${t}.idmap.json`, ok: true },
      {
        op: 'openSync',
        flags: 'wx',
        ok: true,
        path: '/s/.swarm/.agentdb-memory.db.ruvector.1.tmp',
      },
      { op: 'readFileSync', path: '/other/agentdb-memory.db.ruvector', ok: true },
    ])
      expect(ev([r]).touched, JSON.stringify(r)).toBe(false)
    // The target existing in B's hands: created, written, renamed onto or removed.
    for (const r of [
      { op: 'openSync', flags: 'w+', ok: true, path: t },
      { op: 'writeFileSync', ok: true, path: t },
      { op: 'renameSync', ok: true, path: '/s/.swarm/.agentdb-memory.db.ruvector.1.u.tmp', to: t },
      { op: 'unlinkSync', ok: true, path: t },
    ])
      expect(ev([r]).targetHeld, JSON.stringify(r)).toBe(true)
    // Writing elsewhere: a successful write or rename onto another vector-store file.
    for (const r of [
      { op: 'writeFileSync', ok: true, path: '/s/agentdb.rvf' },
      { op: 'renameSync', ok: true, path: '/s/x.tmp', to: '/s/agentdb.rvf' },
      { op: 'openSync', flags: 'w', ok: true, path: '/s/.swarm/other.ruvector' },
    ])
      expect(ev([r]).wroteElsewhere, JSON.stringify(r)).toBe(true)
    for (const r of [
      { op: 'openSync', flags: 'wx', ok: true, path: `${t}.agentdb.lock` },
      { op: 'renameSync', ok: true, path: '/s/x.tmp', to: `${t}.idmap.json` },
      { op: 'writeFileSync', ok: false, code: 'EACCES', path: '/s/agentdb.rvf' },
      { op: 'writeFileSync', ok: true, path: '/s/.swarm/agentdb-memory.db-wal' },
    ])
      expect(ev([r]).wroteElsewhere, JSON.stringify(r)).toBe(false)
    // fd-watch: B holding the target, in any mode, reaches it and puts it in B's hands;
    // its access mode is not a write.
    const hold = (flags: string, pid = '9') => ({ fdObs: [{ pid, path: t, flags }] })
    for (const flags of ['02400000', '02400002', '02400001'])
      expect(ev([], hold(flags)), flags).toEqual({ ...none, touched: true, targetHeld: true })
    expect(ev([], hold('02400002', '8'))).toEqual(none)
    // A new .rvf after the seed is a write elsewhere (3.56.1's native RVF fallback); one the
    // seed already left is not.
    const rvf = [{ path: '/srv/ruflo/agentdb.rvf' }]
    expect(ev([], { files: rvf }).wroteElsewhere).toBe(true)
    expect(ev([], { files: rvf, seedFiles: rvf }).wroteElsewhere).toBe(false)
    expect(ev([], { files: [{ path: '/srv/ruflo/.swarm/agentdb-memory.db-shm' }] })).toEqual(none)
  })
  it('readJsonl: a missing trace is null; unparsed lines and a failed append are marked', async () => {
    const c = twin()
    const { readJsonl } = await lib(c.t)
    const file = path.join(c.t, 'out', 'store-9.jsonl')
    expect(readJsonl(file)).toBeNull()
    fs.writeFileSync(file, '{"op":"loaded"}\nnot json\n')
    expect(readJsonl(file).map((r: { op: string }) => r.op)).toEqual(['loaded', 'unparsed'])
    fs.writeFileSync(path.join(c.t, 'out', 'store-9.err'), 'append failed\n')
    expect(readJsonl(file).map((r: { op: string }) => r.op)).toEqual([
      'loaded',
      'unparsed',
      'append-failed',
    ])
  })
  it('storeOpsSummary: counted by role, failures with their errno, a missing trace unread', async () => {
    const c = twin()
    const { storeOpsSummary } = await lib(c.t)
    const t = '/s/.swarm/agentdb-memory.db.ruvector'
    const recs = [
      { op: 'loaded' },
      { op: 'readFileSync', path: t, ok: true },
      { op: 'readFileSync', path: t, ok: true },
      { op: 'openSync', flags: 'wx', path: `${t}.agentdb.lock`, ok: false, code: 'EEXIST' },
      { op: 'renameSync', path: '/s/.swarm/.agentdb-memory.db.ruvector.7.u.tmp', to: t, ok: true },
    ]
    expect(storeOpsSummary({ A: [{ op: 'loaded' }], B: recs, C: null }, t)).toBe(
      'A: none; B: readFileSync:<target>x2 openSync(wx)!EEXIST:<lock> renameSync:<tmp>><target>; C unread'
    )
  })
  it('decide: a log FAIL wins over the gate; the gate wins over the file verdict', async () => {
    const c = twin()
    const { decide } = await import(pathToFileURL(path.join(c.t, 'twin-contend.mjs')).href)
    const clean = `${USING}\n${INIT}`
    const d = {
      agentdbLogs: { A: clean, B: clean },
      aBeforeB: true,
      aAfterBLine: true,
      bOpened: true,
      negativeHeld: [],
      magic: null,
      redb: false,
    }
    expect(decide(d, 'x').status).toBe('INVALID')
    expect(decide(d, null).status).toBe('FAIL')
    expect(
      decide({ ...d, agentdbLogs: { A: clean, B: '[AgentDB] Falling back to HNSWLib' } }, 'x')
        .status
    ).toBe('FAIL')
  })
  it('decideAllowed: the gate wins over a log FAIL and names it; native-off reads the target', async () => {
    const c = twin()
    const { decideAllowed } = await import(pathToFileURL(path.join(c.t, 'twin-contend.mjs')).href)
    const fb = {
      agentdbLogs: { B: '[AgentDB] RuVector initialization failed, trying RVF backend' },
    }
    const v = decideAllowed(fb, 'plan step x failed (B)', 'sequential', null)
    expect([v.status, v.reason.includes('allowlist judge would also FAIL')]).toEqual([
      'INVALID',
      true,
    ])
    expect(decideAllowed(fb, null, 'sequential', null).status).toBe('FAIL')
    // The native arms ignore the (intended) fallback line and judge what is at the target.
    const absent = { bExit: { exists: false } }
    expect(
      decideAllowed({ ...fb, magic: null }, null, 'native-off', absent, { wroteElsewhere: true })
        .status
    ).toBe('PASS')
    const s = { exists: true, sha256: 'aa', size: 9, ino: '7' }
    const redb = Buffer.from('redb', 'latin1').toString('hex')
    const kept = { beforeStart: s, bExit: s }
    expect(
      decideAllowed({ ...fb, magic: redb }, null, 'native-off-present', kept, { touched: true })
        .status
    ).toBe('PASS')
    // A gate reason on a native arm never cites the allowlist judge.
    const g = decideAllowed(fb, 'x', 'native-off-present', kept, { touched: true })
    expect([g.status, g.reason.includes('allowlist judge')]).toEqual(['INVALID', false])
  })
})

describe('fd-watch: reopens, unlinked targets and persist temps are each observed', () => {
  it('records every reopen (same flags or other flags), the (deleted) target and the .tmp temp', async () => {
    const c = twin()
    const target = c.target
    const tmp = path.join(path.dirname(target), `.${path.basename(target)}.9.uuid.tmp`)
    fs.writeFileSync(target, 'redb')
    const go = path.join(c.root, 'go')
    const script = `
      const fs = require('fs'), s = (ms) => new Promise((r) => setTimeout(r, ms))
      ;(async () => {
        const a = fs.openSync(${JSON.stringify(target)}, 'r'); await s(300)
        const b = fs.openSync(${JSON.stringify(target)}, 'r+'); await s(300)
        const a2 = fs.openSync(${JSON.stringify(target)}, 'r'); await s(300)
        const t = fs.openSync(${JSON.stringify(tmp)}, 'w'); await s(300)
        fs.unlinkSync(${JSON.stringify(target)}); await s(300)
        fs.writeFileSync(${JSON.stringify(go)}, ''); await s(300)
        ;[a, b, a2, t].forEach((x) => fs.closeSync(x))
      })()`
    const holder = spawn(process.execPath, ['-e', script])
    const pidFile = path.join(c.root, 'holder.pid')
    fs.writeFileSync(pidFile, String(holder.pid))
    const out = path.join(c.root, 'fdwatch.json')
    const w = spawn(process.execPath, [
      path.join(c.t, 'fd-watch.mjs'),
      '--target',
      target,
      '--out',
      out,
      '--stop-file',
      go,
      '--pid-file',
      pidFile,
      '--interval-ms',
      '2',
    ])
    await new Promise((r) => w.on('exit', r))
    const obs = JSON.parse(fs.readFileSync(out, 'utf8')).observations as {
      fd: string
      path: string
      flags: string
    }[]
    const onTarget = obs.filter((o) => o.path === target)
    expect(new Set(onTarget.map((o) => o.fd)).size, JSON.stringify(obs)).toBe(3)
    expect(new Set(onTarget.map((o) => o.flags)).size).toBe(2)
    expect(obs.some((o) => o.path === `${target} (deleted)`)).toBe(true)
    expect(obs.some((o) => o.path === tmp)).toBe(true)
  }, 30_000)
})
