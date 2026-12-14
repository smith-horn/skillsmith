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

// Everything that makes an --allowed measurement unproven, or null. Each reason is INVALID.
export function allowedGate(g) {
  const reasons = []
  // What the gate judges must be present: an empty set never reads as healthy.
  for (const k of ['A', 'B']) if (!g.exits?.[k]) reasons.push(`${k} server exit not recorded`)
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
  if (g.inventoryErrors?.length) reasons.push(`inventory errors ${g.inventoryErrors.length}`)
  return reasons.length ? reasons.join('; ') : null
}
