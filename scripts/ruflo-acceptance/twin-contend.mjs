// twin-contend.mjs -- SMI-7320 V-13 contention (plan § Twin runner), split out of
// twin-harness.mjs, which dispatches `contend` here. Runs INSIDE a twin.
//   contend --target <path> [--control]
//     A and B run twin-rehearse-plan.json under the trace hook on a fresh volume; fd-watch
//     observes the target; V-13 (or V-13-control) is judged by contendVerdict.
//   contend --target <path> --allowed --arm sequential|simultaneous [--control]
//     The D-10 measurement. Seeds the volume (a throwaway server calls memory_bridge_status
//     once, then only the target is deleted, so memory.db and agentdb-memory.db stay as the
//     launcher's check 4(d) requires), then drives allowed tools only: A runs
//     twin-allowed-a-plan.json and holds; B runs twin-allowed-b-plan.json (its
//     hooks_session-end forces the close-time persist). sequential: B starts while A holds
//     idle. simultaneous: both are released from one start file, so the target does not
//     exist yet. Rows: V-13-allowed-<arm>[-control] (judged) and COLLECTED V-13m-seed,
//     V-13m-snapshot-control, V-13m-snapshots, V-13m-fdflags, V-13m-inventory, V-13m-stacks.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import {
  CLI,
  OUT,
  SRV,
  contendVerdict,
  emit,
  finish,
  readJson,
  sha256,
  sleep,
  usage,
  verdict,
  waitFor,
  walk,
} from './twin-judges.mjs'

export const ARMS = ['sequential', 'simultaneous']
const PLAN = {
  plain: '/twin/twin-rehearse-plan.json',
  A: '/twin/twin-allowed-a-plan.json',
  B: '/twin/twin-allowed-b-plan.json',
}
const STALL_MS = 240000
const f = (n) => path.join(OUT, `contend-${n}`)
const pidOf = (t) =>
  fs.existsSync(f(`${t}.pid`)) ? fs.readFileSync(f(`${t}.pid`), 'utf8').trim() : null
// The backend line never reaches a stream (the registry filters it); the trace hook
// records it at the call site into agentdb-<pid>.log (sh `exec` keeps the pid).
const agentdbLog = (t) => {
  const file = pidOf(t) && path.join(OUT, `agentdb-${pidOf(t)}.log`)
  return file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
}
const stackCount = (t) => {
  const file = pidOf(t) && path.join(OUT, `agentdb-${pidOf(t)}.stack`)
  return file && fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split('\n\n').filter(Boolean).length
    : 0
}

// A probe session under the trace hook. hold: write <tag>.hold after the plan and wait for
// <tag>.hold.go. startFile: wait after the handshake, before the plan, for the start file.
function startProbe(tag, plan, { hold = true, startFile = null } = {}) {
  const args = ['/twin/mcp-probe.mjs', '--out', f(`${tag}.json`), '--plan', plan]
  if (hold) args.push('--hold-file', f(`${tag}.hold`), '--hold-ms', '300000')
  if (startFile) args.push('--start-file', startFile)
  args.push('--', 'sh', '-c', 'echo $$ > "$1"; exec node "$3" mcp start 2>"$2"')
  args.push('sh', f(`${tag}.pid`), f(`${tag}.stderr`), CLI)
  const c = spawn('node', args, {
    stdio: 'ignore',
    env: { ...process.env, NODE_OPTIONS: '--import=/twin/twin-trace-hook.mjs' },
  })
  const s = {
    tag,
    exited: false,
    line: () =>
      agentdbLog(tag)
        .split('\n')
        .find((l) => /^\[AgentDB\] Using .* backend/.test(l)) ?? null,
  }
  c.on('exit', () => (s.exited = true))
  return s
}
function watch(target, n) {
  const stop = f(`fdwatch-${n}.stop`)
  const c = spawn(
    'node',
    ['/twin/fd-watch.mjs', '--target', target, '--out', f(`fdwatch-${n}.json`)].concat([
      '--stop-file',
      stop,
      '--interval-ms',
      '2',
      '--max-ms',
      '600000',
    ]),
    { stdio: 'ignore' }
  )
  const done = new Promise((r) => c.on('exit', r))
  return async () => {
    fs.writeFileSync(stop, '')
    await done
    return readJson(f(`fdwatch-${n}.json`))?.observations ?? null
  }
}
function cliPidsBy(pred) {
  return fs.readdirSync('/proc').filter((p) => {
    try {
      return /^\d+$/.test(p) && pred(fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0'))
    } catch {
      return false
    }
  })
}
const release = async (tag, s) => {
  await waitFor(() => fs.existsSync(f(`${tag}.hold`)) || s.exited, STALL_MS)
  fs.writeFileSync(f(`${tag}.hold.go`), '')
  await waitFor(() => s.exited, 60000)
}
function magicOf(p) {
  try {
    const fd = fs.openSync(p, 'r')
    const b = Buffer.alloc(16)
    const n = fs.readSync(fd, b, 0, 16, 0)
    fs.closeSync(fd)
    return b.subarray(0, n).toString('hex')
  } catch {
    return null
  }
}
// Instrument 1: the target's identity and content at one moment.
export function snapshot(p) {
  try {
    const st = fs.statSync(p)
    return { exists: true, size: st.size, ino: String(st.ino), sha256: sha256(p) }
  } catch {
    return { exists: false }
  }
}
// Instrument 3: every file under the store, with its first 16 bytes.
export function inventory(dir) {
  const errors = []
  const files = walk(dir, [], errors).map((p) => {
    try {
      const st = fs.lstatSync(p)
      return { path: p, size: st.size, ino: String(st.ino), mtimeMs: st.mtimeMs, head: magicOf(p) }
    } catch (e) {
      return { path: p, error: e.code ?? e.message }
    }
  })
  return { files, errors }
}
const LEFTOVER_RE = /(^|\/)agentdb\.rvf$|\.tmp$|\.agentdb\.lock$/

// The judged observations, shared by both variants.
function observe(o, A, B, w, extra) {
  const [pa, pb] = [pidOf(A.tag), pidOf(B.tag)]
  const sleepPids = cliPidsBy((cmd) => cmd[0] === 'sleep' || cmd.includes('infinity'))
  const holds = (obs, p) => (obs ?? []).some((x) => x.pid === p && x.path === o.target)
  const all = [...(w.o1 ?? []), ...(w.o2 ?? []), ...(w.o3 ?? [])]
  const magic = magicOf(o.target)
  return {
    target: o.target,
    pids: { A: pa, B: pb, negative: ['1', ...sleepPids] },
    lines: { A: A.line(), B: B.line() },
    agentdbLogs: { A: agentdbLog(A.tag), B: agentdbLog(B.tag) },
    aBeforeB: holds(w.o1, pa),
    aAfterBLine: holds(w.o3, pa),
    bOpened: holds(w.o2, pb) || holds(w.o3, pb),
    negativeHeld: all.filter((x) => x.pid === '1' || sleepPids.includes(x.pid)),
    magic,
    redb: magic ? Buffer.from(magic, 'hex').subarray(0, 4).toString('latin1') === 'redb' : false,
    ...extra,
  }
}

async function contendPlain(o) {
  const row = o.control ? 'V-13-control' : 'V-13'
  const A = startProbe('A', PLAN.plain)
  const aReady = await waitFor(() => (fs.existsSync(f('A.hold')) && A.line()) || A.exited, STALL_MS)
  if (!aReady || A.exited) {
    fs.writeFileSync(f('A.hold.go'), '')
    verdict(
      row,
      'INVALID',
      `A never held the session with a backend line (exited ${A.exited}); rerun`
    )
    finish('contend', { target: o.target, lineA: A.line(), agentdbLogA: agentdbLog('A') })
  }
  const w = {}
  const w1 = watch(o.target, 1)
  await sleep(500)
  w.o1 = await w1()
  const w2 = watch(o.target, 2)
  const B = startProbe('B', PLAN.plain)
  const bLineSeen = await waitFor(() => B.line() || B.exited, STALL_MS)
  const w3 = watch(o.target, 3)
  await sleep(500)
  w.o3 = await w3()
  await release('B', B)
  w.o2 = await w2()
  fs.writeFileSync(f('A.hold.go'), '')
  await waitFor(() => A.exited, 60000)
  const data = observe(o, A, B, w, { aReady: Boolean(aReady), bLineSeen: Boolean(bLineSeen) })
  const v = contendVerdict(data)
  verdict(row, v.status, v.reason)
  finish('contend', { ...data, observations: { w1: w.o1, w2: w.o2, w3: w.o3 } })
}

async function seed(o) {
  const s = startProbe('seed', PLAN.A, { hold: false })
  await waitFor(() => s.exited, STALL_MS)
  const stores = ['memory.db', 'agentdb-memory.db'].map((n) => path.join(SRV, '.swarm', n))
  const created = fs.existsSync(o.target)
  fs.rmSync(o.target, { force: true })
  const inv = inventory(SRV)
  const ok = s.exited && stores.every((p) => fs.existsSync(p)) && !fs.existsSync(o.target)
  emit(
    'COLLECTED',
    'V-13m-seed',
    null,
    `seed exited ${s.exited}; stores ${stores.map((p) => `${path.basename(p)}=${fs.existsSync(p)}`).join(' ')}; ` +
      `target created by the seed ${created}, absent now ${!fs.existsSync(o.target)}; ${inv.files.length} files`
  )
  return { ok, inv, stores }
}
// Instrument 1's control: a no-writer pair must match; a harness write to a scratch copy must not.
async function snapshotControl(file) {
  const s1 = snapshot(file)
  await sleep(200)
  const s2 = snapshot(file)
  const scratch = f('snapshot-scratch')
  fs.copyFileSync(file, scratch)
  const s3 = snapshot(scratch)
  fs.appendFileSync(scratch, 'x')
  const s4 = snapshot(scratch)
  const stable = s1.exists && JSON.stringify(s1) === JSON.stringify(s2)
  const moved = Boolean(s3.sha256) && s3.sha256 !== s4.sha256
  emit(
    'COLLECTED',
    'V-13m-snapshot-control',
    null,
    `no-writer pair equal ${stable}; scratch write changed the hash ${moved}`
  )
  return { s1, s2, s3, s4, stable, moved }
}

async function contendAllowed(o) {
  const row = `V-13-allowed-${o.arm}${o.control ? '-control' : ''}`
  const sd = await seed(o)
  if (!sd.ok) {
    verdict(row, 'INVALID', 'seeding failed: a store is missing or the target survived; rerun')
    finish('contend', { target: o.target, arm: o.arm, seeded: sd.inv })
  }
  const control = await snapshotControl(sd.stores[0])
  const snaps = {}
  const w = {}
  let A
  let B
  if (o.arm === 'sequential') {
    A = startProbe('A', PLAN.A)
    await waitFor(() => (fs.existsSync(f('A.hold')) && A.line()) || A.exited, STALL_MS)
    const w1 = watch(o.target, 1)
    await sleep(500)
    w.o1 = await w1()
    snaps.aIdle = snapshot(o.target)
    const w2 = watch(o.target, 2)
    B = startProbe('B', PLAN.B)
    await waitFor(() => B.line() || B.exited, STALL_MS)
    const w3 = watch(o.target, 3)
    await sleep(500)
    w.o3 = await w3()
    await release('B', B)
    w.o2 = await w2()
  } else {
    const gate = f('start')
    A = startProbe('A', PLAN.A, { startFile: gate })
    B = startProbe('B', PLAN.B, { startFile: gate })
    const up = (t) => fs.existsSync(`${f(`${t}.json`)}.waiting`)
    await waitFor(() => (up('A') && up('B')) || A.exited || B.exited, STALL_MS)
    snaps.beforeRelease = snapshot(o.target)
    const w2 = watch(o.target, 2)
    fs.writeFileSync(gate, '')
    await waitFor(() => (A.line() && B.line()) || A.exited || B.exited, STALL_MS)
    const w3 = watch(o.target, 3)
    await sleep(500)
    w.o3 = await w3()
    await release('B', B)
    w.o2 = await w2()
    // Released together, A has no "before B": the known-positive is A holding at all.
    w.o1 = [...(w.o2 ?? []), ...(w.o3 ?? [])]
  }
  snaps.bExit = snapshot(o.target)
  await release('A', A)
  snaps.aExit = snapshot(o.target)
  const inv = inventory(SRV)
  const data = observe(o, A, B, w, { arm: o.arm })
  const flags = [...(w.o2 ?? []), ...(w.o3 ?? [])]
    .filter((x) => x.path === o.target)
    .map(
      (x) =>
        `${x.pid === data.pids.A ? 'A' : x.pid === data.pids.B ? 'B' : x.pid}:fd${x.fd}:${x.flags ?? 'unread'}`
    )
  const leftovers = inv.files.filter((x) => LEFTOVER_RE.test(x.path)).map((x) => x.path)
  const brief = (s) =>
    s.exists ? `${s.size}B ino ${s.ino} ${String(s.sha256).slice(0, 12)}` : 'absent'
  emit(
    'COLLECTED',
    'V-13m-snapshots',
    null,
    Object.entries(snaps)
      .map(([k, s]) => `${k} ${brief(s)}`)
      .join('; ')
  )
  emit(
    'COLLECTED',
    'V-13m-fdflags',
    null,
    flags.length ? flags.join(' ') : 'no fd on the target observed'
  )
  emit(
    'COLLECTED',
    'V-13m-inventory',
    null,
    `${inv.files.length} files; leftovers [${leftovers.join(' ')}]`
  )
  emit('COLLECTED', 'V-13m-stacks', null, `A ${stackCount('A')} stack(s), B ${stackCount('B')}`)
  const v = contendVerdict(data)
  verdict(row, v.status, v.reason)
  finish('contend', { ...data, seeded: sd.inv, control, snaps, inventory: inv, observations: w })
}

export async function cmdContend(o) {
  if (!o.target) usage('contend needs --target')
  if (o.arm !== undefined && !o.allowed) usage('--arm needs --allowed')
  if (o.allowed && !ARMS.includes(o.arm)) usage('--allowed needs --arm sequential|simultaneous')
  return o.allowed ? contendAllowed(o) : contendPlain(o)
}
