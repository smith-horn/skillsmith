// twin-contend-lib.mjs -- SMI-7320 D-10 measurement helpers for twin-contend.mjs: the
// instruments (snapshot, inventory, magic), the server-exit wait, process-log collection and
// the gate that turns an unproven measurement into INVALID. Pure or /proc/fs-only, so
// scripts/tests/ruflo-twin-contend.test.ts exercises each without a ruflo image.
import fs from 'node:fs'
import path from 'node:path'

import { planOk, readJson, sha256, sleep } from './twin-judges.mjs'

// Only ENOENT means absent; any other error is recorded, and the gate makes it INVALID.
const errCode = (e) => e?.code ?? String(e?.message ?? e)

// Instrument 1: the target's identity, times and content at one moment.
export function snapshot(p) {
  let st
  try {
    st = fs.statSync(p)
  } catch (e) {
    return e?.code === 'ENOENT' ? { exists: false } : { exists: null, error: errCode(e) }
  }
  const hash = sha256(p)
  const base = { exists: true, size: st.size, ino: String(st.ino), mtimeMs: st.mtimeMs }
  return { ...base, ctimeMs: st.ctimeMs, sha256: hash, ...(hash ? {} : { error: 'unreadable' }) }
}
export function magicOf(p) {
  try {
    const fd = fs.openSync(p, 'r')
    const b = Buffer.alloc(16)
    const n = fs.readSync(fd, b, 0, 16, 0)
    fs.closeSync(fd)
    return { hex: b.subarray(0, n).toString('hex') }
  } catch (e) {
    return e?.code === 'ENOENT' ? { hex: null } : { hex: null, error: errCode(e) }
  }
}
// Instrument 3: every file under a directory, with its first 16 bytes.
export function inventory(dir, walk) {
  const errors = []
  const files = walk(dir, [], errors).map((p) => {
    try {
      const st = fs.lstatSync(p)
      const m = magicOf(p)
      return { path: p, size: st.size, ino: String(st.ino), mtimeMs: st.mtimeMs, head: m.hex }
    } catch (e) {
      errors.push(`${p}: ${errCode(e)}`)
      return { path: p, error: errCode(e) }
    }
  })
  return { files, errors }
}
export const LEFTOVER_RE = /\.rvf$|\.tmp$|\.agentdb\.lock$/
// What a seed must not leave beside the target: its WAL, the sql.js persist lock, and
// agentdb's rename-into-place temp `.<basename>.<pid>.<uuid>.tmp` (db-fallback.js:175,193).
export function seedLeftovers(target, files) {
  const dir = path.dirname(target)
  const tmp = `${dir}/.${path.basename(target)}.`
  return files
    .map((x) => x.path)
    .filter(
      (p) =>
        p === `${target}-wal` ||
        p === `${target}.agentdb.lock` ||
        (p.startsWith(tmp) && p.endsWith('.tmp'))
    )
}

// A server pid's state: 'gone' (no /proc entry), 'zombie' (exited, unreaped: the twin's
// PID 1 is `sleep`, which never reaps), 'running', or 'error' (any /proc read error other than
// ENOENT/ESRCH; never counted as exited). A zombie's /proc/<pid>/stat field 52 is its wait
// status (Linux >= 3.5).
export function pidState(pid) {
  let stat
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
  } catch (e) {
    // Only a missing /proc entry means exited; any other read error is unknown, never "gone".
    if (e.code === 'ENOENT' || e.code === 'ESRCH') return { state: 'gone', waitStatus: null }
    return { state: 'error', waitStatus: null, error: e.code ?? String(e) }
  }
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  const zombie = f[0] === 'Z' || f[0] === 'X'
  return { state: zombie ? 'zombie' : 'running', waitStatus: zombie ? Number(f[49]) : null }
}
// Wait for a server (by its recorded pid file) to exit; never trust the probe's own exit.
export async function waitServerExit(pidFile, ms) {
  const pid = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').trim() : null
  if (!/^\d+$/.test(pid ?? '')) return { pid, exited: false, why: 'no pid recorded' }
  const t0 = Date.now()
  let s = pidState(pid)
  while (s.state === 'running' && Date.now() - t0 < ms) {
    await sleep(50)
    s = pidState(pid)
  }
  const exited = s.state === 'gone' || s.state === 'zombie'
  return { pid, exited, ...s, waitedMs: Date.now() - t0 }
}

// Every planned reply present and successful, and no tool reporting `success: false`.
export function planReport(ev, planFile) {
  const labels = (readJson(planFile) ?? []).map((s) => s.label)
  const failed = labels.filter((l) => {
    const r = ev?.responses?.find((x) => x.label === l)
    return !planOk({ outcome: 'ok', responses: r ? [r] : [] }, [l]) || r?.parsed?.success === false
  })
  if (!labels.length) failed.push('(plan unreadable)')
  if (ev?.outcome !== 'ok') failed.push(`(probe outcome ${ev?.outcome ?? 'missing'})`)
  return failed
}

// Every agentdb-<pid>.log in OUT except the excluded pids, labelled A/B by pid or
// "pid N (argv)" from that pid's trace file.
export function collectLogs(out, pids, exclude) {
  const logs = {}
  const processes = {}
  for (const f of fs.readdirSync(out).filter((n) => /^agentdb-\d+\.log$/.test(n))) {
    const pid = f.slice(8, -4)
    if (exclude.includes(pid)) continue
    const argv = readJson(path.join(out, `trace-${pid}.json`))?.argv?.join(' ') ?? 'argv unread'
    const label = pid === pids.A ? 'A' : pid === pids.B ? 'B' : `pid ${pid} (${argv.slice(0, 120)})`
    logs[label] = fs.readFileSync(path.join(out, f), 'utf8')
    processes[pid] = argv
  }
  return { logs, processes }
}

// A preload's jsonl records, or null when the file is missing (the preload never ran). A
// sibling <name>.err (the preload could not append) adds an 'append-failed' record, so a
// truncated trace is never read as "fewer calls".
export function readJsonl(file) {
  if (!fs.existsSync(file)) return null
  const recs = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        return { op: 'unparsed', line: l.slice(0, 80) }
      }
    })
  if (fs.existsSync(file.replace(/\.jsonl$/, '.err'))) recs.push({ op: 'append-failed' })
  return recs
}
export const TRUNCATED_OPS = new Set(['dropped', 'unparsed', 'append-failed'])
export const NATIVE_ARMS = ['native-off', 'native-off-present']
// The native arms' evidence (plan § Twin runner, V-13m arms), from B's store trace, B's
// fd-watch observations and the store inventory before and after B. Every trace call counts
// only if it succeeded, and only on exact full paths.
// - touched: B opened or read the target itself, or held it open (fd-watch).
// - targetHeld: the target existed during B's run in B's hands: B held it open, or created,
//   wrote, truncated, renamed onto or removed it.
// - wroteElsewhere: B's fallback wrote a vector-store file other than the target and the files
//   named after it (`<target>.*`, its lock and temps): a successful write, a rename onto one, or
//   such a file present after B that was not there after the seed. Vector-store files are
//   ruvector- or .rvf-named; the SQLite metadata store (agentdb-memory.db and its -wal/-shm)
//   is not one, so its journal never counts. Opening read-write is not a write; only an
//   observed write or a new file is.
const STORE_FILE_RE = /ruvector|\.rvf$/
export function fallbackEvidence({ recs, target, fdObs, bPid, files, seedFiles }) {
  const base = path.basename(target)
  const dir = path.dirname(target)
  const ownName = (p) => {
    if (!p) return false
    const s = String(p)
    const b = path.basename(s)
    return (
      path.dirname(s) === dir &&
      (b === base || b.startsWith(`${base}.`) || b.startsWith(`.${base}.`))
    )
  }
  const ok = (recs ?? []).filter((r) => r.ok === true)
  const held = (fdObs ?? []).some((o) => o.pid === bPid && o.path === target)
  const writeFlags = (r) => r.op === 'openSync' && /[wa+]/.test(r.flags ?? '')
  const touched =
    held || ok.some((r) => r.path === target && ['openSync', 'readFileSync'].includes(r.op))
  const targetHeld =
    held ||
    ok.some(
      (r) =>
        (r.path === target &&
          (writeFlags(r) || ['writeFileSync', 'unlinkSync', 'rmSync'].includes(r.op))) ||
        (r.op === 'renameSync' && r.to === target)
    )
  const elsewhere = (p) => Boolean(p) && !ownName(p) && STORE_FILE_RE.test(path.basename(p))
  const seeded = new Set((seedFiles ?? []).map((x) => x.path))
  const wroteElsewhere =
    ok.some(
      (r) =>
        ((r.op === 'writeFileSync' || writeFlags(r)) && elsewhere(r.path)) ||
        (r.op === 'renameSync' && elsewhere(r.to))
    ) || (files ?? []).some((x) => !seeded.has(x.path) && elsewhere(x.path))
  return { touched, targetHeld, wroteElsewhere }
}
// V-13m-store-ops: each process's store-file calls, counted, with the target, its persist
// lock and its persist temp named by role. null records (no preload) read "unread".
export function storeOpsSummary(byTag, target) {
  const base = path.basename(target)
  const role = (p) => {
    const b = path.basename(String(p))
    if (b === base) return '<target>'
    if (b === `${base}.agentdb.lock`) return '<lock>'
    return b.startsWith(`.${base}.`) && b.endsWith('.tmp') ? '<tmp>' : b
  }
  return Object.entries(byTag)
    .map(([tag, recs]) => {
      if (recs === null) return `${tag} unread`
      const counts = new Map()
      for (const r of recs.filter((x) => x.op !== 'loaded')) {
        const where = [r.path, r.to].filter(Boolean).map(role).join('>')
        const k = `${r.op}${r.flags ? `(${r.flags})` : ''}${r.ok === false ? `!${r.code}` : ''}:${where}`
        counts.set(k, (counts.get(k) ?? 0) + 1)
      }
      const list = [...counts].map(([k, c]) => (c > 1 ? `${k}x${c}` : k))
      return `${tag}: ${list.join(' ') || 'none'}`
    })
    .join('; ')
}
const headOf = (hex) => (hex ? Buffer.from(hex, 'hex').toString('latin1') : '')
const kindOf = (hex) => {
  const head = headOf(hex)
  if (head.startsWith('SQLite format 3')) return 'SQLite'
  if (head.startsWith('SFVR')) return 'RVF'
  return hex ? `unrecognised (magic ${hex})` : 'empty or unread'
}
// native-off (target absent at start; B alone). A file there afterwards that is not redb is FAIL
// on its own evidence: nothing else ran. Absent: INVALID if the target existed in B's hands
// during the run; PASS only if the fallback's write was seen landing elsewhere. Present and
// redb: INVALID, since nothing native ran to create it.
export function nativeOffVerdict(s, hex, ev) {
  if (s?.exists === false) {
    if (ev?.targetHeld)
      return { status: 'INVALID', reason: 'the target existed during the run and is gone; rerun' }
    return ev?.wroteElsewhere
      ? { status: 'PASS', reason: 'the target stayed absent; the fallback wrote elsewhere' }
      : { status: 'INVALID', reason: 'the target is absent and no fallback write was seen; rerun' }
  }
  if (headOf(hex).startsWith('redb'))
    return { status: 'INVALID', reason: 'a redb target appeared with no native backend; rerun' }
  return {
    status: 'FAIL',
    reason: `the fallback session left a ${kindOf(hex)} file at the path the native backend opens as redb`,
  }
}
// native-off-present (redb target at start; B alone). Any change to its bytes, size, inode,
// mtime or ctime, or losing redb magic, is FAIL (an identical-bytes rewrite still moves the
// times). Unchanged: PASS only if the fallback opened or read the file itself.
export function nativeOffPresentVerdict(before, after, hex, ev) {
  const fields = ['sha256', 'size', 'ino', 'mtimeMs', 'ctimeMs']
  const changed = after?.exists ? fields.filter((k) => after[k] !== before?.[k]) : []
  const isRedb = headOf(hex).startsWith('redb')
  if (!after?.exists || changed.length || !isRedb)
    return {
      status: 'FAIL',
      reason: !after?.exists
        ? 'the fallback session removed the redb target'
        : isRedb
          ? `the fallback session changed the redb target (${changed.join(', ')})`
          : `the fallback session changed the redb target into a ${kindOf(hex)} file`,
    }
  return ev?.touched
    ? { status: 'PASS', reason: 'the fallback reached the redb target and left it unchanged' }
    : { status: 'INVALID', reason: 'the fallback never reached the target; rerun' }
}

// Everything that makes an --allowed measurement unproven, or null. Each reason is INVALID.
// native-off runs B alone; the other arms run A and B.
export function allowedGate(g) {
  const reasons = []
  const procs = NATIVE_ARMS.includes(g.arm) ? ['B'] : ['A', 'B']
  // What the gate judges must be present: an empty set never reads as healthy.
  for (const k of procs) if (!g.exits?.[k]) reasons.push(`${k} server exit not recorded`)
  for (const k of procs)
    if (g.storeOps?.[k] === null) reasons.push(`store trace ${k} missing`)
    else if (g.storeOps?.[k]?.some((r) => TRUNCATED_OPS.has(r.op)))
      reasons.push(`store trace ${k} truncated`)
  for (const k of ['w2', 'w3'])
    if (!(k in (g.watchers ?? {}))) reasons.push(`fd-watch ${k} missing`)
  if (!g.seed.ok) reasons.push(`seed: ${g.seed.why}`)
  for (const [tag, x] of Object.entries(g.exits ?? {}))
    if (!x?.exited) reasons.push(`${tag} server did not exit (${x?.why ?? x?.state ?? 'unknown'})`)
  for (const [tag, failed] of Object.entries(g.plans ?? {}))
    if (failed.length) reasons.push(`plan step ${failed.join(', ')} failed (${tag})`)
  const c = g.control
  if (!c?.stable || !c?.moved || !c?.s1?.sha256) reasons.push('snapshot control did not hold')
  for (const [k, s] of Object.entries(g.snaps ?? {}))
    if (s.exists === null || (s.exists && !s.sha256)) reasons.push(`snapshot ${k} unreadable`)
  if (g.magicError) reasons.push(`target unreadable: ${g.magicError}`)
  for (const [k, w] of Object.entries(g.watchers ?? {}))
    if (!w) reasons.push(`fd-watch ${k} unread`)
    else if (!(Number.isInteger(w.sweeps) && w.sweeps > 0))
      reasons.push(`fd-watch ${k} never swept`)
  for (const [k, ok] of Object.entries(g.waits ?? {})) if (!ok) reasons.push(`${k} not reached`)
  if (g.beforeRelease?.exists !== false && g.arm === 'simultaneous')
    reasons.push('the target existed (or was unreadable) before the simultaneous release')
  if (g.arm === 'native-off' && g.beforeRelease?.exists !== false)
    reasons.push('the target existed (or was unreadable) before the native-off start')
  if (
    g.arm === 'native-off-present' &&
    !(g.beforeRelease?.exists && g.beforeRelease.sha256 && headOf(g.beforeHead).startsWith('redb'))
  )
    reasons.push('no readable redb target before the native-off-present start')
  if (NATIVE_ARMS.includes(g.arm)) {
    // Known-positives: the fallback happened and the stub caused it. Whether its write was
    // seen is judged by the arm's verdict (fallbackEvidence), so a FAIL is never hidden here.
    if (!(g.nativeOff?.intercepts > 0)) reasons.push('native-off stub never intercepted')
    if (!(g.nativeOff?.ctors > 0)) reasons.push('native-off stub VectorDb never constructed')
    if (!g.nativeOff?.fallback) reasons.push('B logged no RuVector fallback')
  }
  if (g.inventoryErrors?.length) reasons.push(`inventory errors ${g.inventoryErrors.length}`)
  return reasons.length ? reasons.join('; ') : null
}
