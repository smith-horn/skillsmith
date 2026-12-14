// twin-contend.mjs -- SMI-7320 V-13 contention (plan § Twin runner), split out of
// twin-harness.mjs, which dispatches `contend` here. Runs INSIDE a twin.
//   contend --target <path> [--control]
//     A and B run twin-rehearse-plan.json under the trace hook on a fresh volume; fd-watch
//     observes the target; V-13 (or V-13-control) is judged by contendVerdict.
//   contend --target <path> --allowed --arm sequential|simultaneous|native-off|native-off-present|guard-recovery [--control]
//     The D-10 measurement. Seeds the volume (a throwaway server calls memory_bridge_status
//     once and EXITS, then only the target is deleted (kept for native-off-present), so memory.db and agentdb-memory.db
//     stay as the launcher's check 4(d) requires) and writes an active session file, then
//     drives allowed tools only: A runs twin-allowed-a-plan.json and holds; B runs
//     twin-allowed-b-plan.json, whose hooks_session-end reaches shutdownBridge (the
//     close-time persist) only because of that session file. sequential: B starts while A
//     holds idle. simultaneous: both are released from one start file, so the target does
//     not exist yet. native-off: B alone, on the absent target, with twin-native-off.mjs
//     failing its native backend; native-off-present: the same, on the seed's redb target.
//     Verdicts: plan § Twin runner, V-13m arms. Every A and B process also loads twin-store-trace.mjs. Rows:
//     V-13-allowed-<arm>[-control] (INVALID whenever allowedGate finds the measurement
//     unproven, before any other judgement) and COLLECTED V-13m-seed, V-13m-snapshot-control,
//     V-13m-snapshots, V-13m-fdflags, V-13m-inventory, V-13m-stacks, V-13m-store-ops.
// Test-only options (scripts/tests/ruflo-twin-contend.test.ts; the runner never passes them):
//   --twin-dir <dir> --cli <path> --stall-ms N --exit-ms N
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import {
  allowedGate,
  collectLogs,
  inventory,
  LEFTOVER_RE,
  magicOf,
  fallbackEvidence,
  NATIVE_ARMS,
  nativeOffPresentVerdict,
  nativeOffVerdict,
  planReport,
  readJsonl,
  seedLeftovers,
  snapshot,
  storeOpsSummary,
  waitServerExit,
} from './twin-contend-lib.mjs'
import {
  CLI,
  OUT,
  SRV,
  contendVerdict,
  judgeAgentdbLog,
  emit,
  finish,
  readJson,
  sleep,
  usage,
  verdict,
  waitFor,
  walk,
} from './twin-judges.mjs'

// guard-recovery is V-16's twin case (twin-guard-recovery.mjs), not a V-13m arm.
export const ARMS = ['sequential', 'simultaneous', ...NATIVE_ARMS, 'guard-recovery']
let T = { twin: '/twin', cli: CLI, stallMs: 240000, exitMs: 60000 }
const plan = (name) => path.join(T.twin, name)
const f = (n) => path.join(OUT, `contend-${n}`)
const pidOf = (t) =>
  fs.existsSync(f(`${t}.pid`)) ? fs.readFileSync(f(`${t}.pid`), 'utf8').trim() : null
const readLog = (t, ext) => {
  const file = pidOf(t) && path.join(OUT, `agentdb-${pidOf(t)}.${ext}`)
  return file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
}
const stackCount = (t) => readLog(t, 'stack').split('\n\n').filter(Boolean).length

// A probe session under the trace hook. hold: write <tag>.hold after the plan and wait for
// <tag>.hold.go. startFile: wait after the handshake, before the plan, for the start file.
// preloads: further /twin preloads, imported after the trace hook in this order.
function startProbe(tag, planName, { hold = true, startFile = null, preloads = [] } = {}) {
  const args = [
    path.join(T.twin, 'mcp-probe.mjs'),
    '--out',
    f(`${tag}.json`),
    '--plan',
    plan(planName),
  ]
  if (hold) args.push('--hold-file', f(`${tag}.hold`), '--hold-ms', '300000')
  if (startFile) args.push('--start-file', startFile, '--start-timeout-ms', String(T.stallMs))
  args.push('--', 'sh', '-c', 'echo $$ > "$1"; exec node "$3" mcp start 2>"$2"')
  args.push('sh', f(`${tag}.pid`), f(`${tag}.stderr`), T.cli)
  const imports = ['twin-trace-hook.mjs', ...preloads].map(
    (p) => `--import=${path.join(T.twin, p)}`
  )
  const c = spawn('node', args, {
    stdio: 'ignore',
    env: { ...process.env, NODE_OPTIONS: imports.join(' ') },
  })
  const s = {
    tag,
    planName,
    exited: false,
    line: () =>
      readLog(tag, 'log')
        .split('\n')
        .find((l) => /^\[AgentDB\] Using .* backend/.test(l)) ?? null,
  }
  c.on('exit', () => (s.exited = true))
  return s
}
function watch(target, n) {
  const stop = f(`fdwatch-${n}.stop`)
  const args = ['--target', target, '--out', f(`fdwatch-${n}.json`), '--stop-file', stop]
  const c = spawn(
    'node',
    [path.join(T.twin, 'fd-watch.mjs'), ...args, '--interval-ms', '2', '--max-ms', '600000'],
    { stdio: 'ignore' }
  )
  const done = new Promise((r) => c.on('exit', r))
  return async () => {
    fs.writeFileSync(stop, '')
    await done
    return readJson(f(`fdwatch-${n}.json`))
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
// Release a held session, then wait for its SERVER (not the probe) to exit.
const release = async (s) => {
  await waitFor(() => fs.existsSync(f(`${s.tag}.hold`)) || s.exited, T.stallMs)
  fs.writeFileSync(f(`${s.tag}.hold.go`), '')
  await waitFor(() => s.exited, T.exitMs)
  return waitServerExit(f(`${s.tag}.pid`), T.exitMs)
}

// The judged observations, shared by both variants: every process's [AgentDB] log except
// the seed's, the fd-watch evidence, and the target's magic.
function observe(o, w, exclude) {
  const pids = { A: pidOf('A'), B: pidOf('B') }
  const sleepPids = cliPidsBy((cmd) => cmd[0] === 'sleep' || cmd.includes('infinity'))
  const obs = (x) => x?.observations ?? []
  const holds = (x, p) => obs(x).some((y) => y.pid === p && y.path === o.target)
  const all = [...obs(w.o1), ...obs(w.o2), ...obs(w.o3)]
  const m = magicOf(o.target)
  const { logs, processes } = collectLogs(OUT, pids, exclude)
  return {
    target: o.target,
    pids: { ...pids, negative: ['1', ...sleepPids] },
    processes,
    agentdbLogs: logs,
    aBeforeB: holds(w.o1, pids.A),
    aAfterBLine: holds(w.o3, pids.A),
    bOpened: holds(w.o2, pids.B) || holds(w.o3, pids.B),
    negativeHeld: all.filter((x) => x.pid === '1' || sleepPids.includes(x.pid)),
    magic: m.hex,
    magicError: m.error ?? null,
    redb: m.hex ? Buffer.from(m.hex, 'hex').subarray(0, 4).toString('latin1') === 'redb' : false,
  }
}

const logFailOf = (data) =>
  Object.entries(data.agentdbLogs ?? {})
    .map(([k, l]) => judgeAgentdbLog(`process ${k}`, l))
    .find((x) => x?.status === 'FAIL') ?? null
// Plain V-13: a non-approved [AgentDB] line in any process is positive evidence and FAILs
// first; an unproven run (gate) is INVALID before anything that reads the target or watchers.
export function decide(data, gate) {
  const logFail = logFailOf(data)
  return logFail ?? (gate ? { status: 'INVALID', reason: `${gate}; rerun` } : contendVerdict(data))
}
// --allowed: the run exists to measure, so an unproven measurement is INVALID first, and the
// allowlist judge's FAIL is named in its reason, never shown instead of it. The native arms
// force the fallback, so they are judged by what it left at the target (plan § Twin runner,
// V-13m arms), never by the log; the other arms by decide().
export function decideAllowed(data, gate, arm, snaps, ev) {
  const native = NATIVE_ARMS.includes(arm)
  if (gate) {
    const lf = native ? null : logFailOf(data)
    const also = lf ? `; the allowlist judge would also FAIL (${lf.reason})` : ''
    return { status: 'INVALID', reason: `${gate}${also}; rerun` }
  }
  if (arm === 'native-off') return nativeOffVerdict(snaps?.bExit, data.magic, ev)
  if (arm === 'native-off-present')
    return nativeOffPresentVerdict(snaps?.beforeStart, snaps?.bExit, data.magic, ev)
  return decide(data, null)
}
async function contendPlain(o) {
  const row = o.control ? 'V-13-control' : 'V-13'
  const A = startProbe('A', 'twin-rehearse-plan.json')
  const aReady = await waitFor(
    () => (fs.existsSync(f('A.hold')) && A.line()) || A.exited,
    T.stallMs
  )
  if (!aReady || A.exited) {
    fs.writeFileSync(f('A.hold.go'), '')
    verdict(
      row,
      'INVALID',
      `A never held the session with a backend line (exited ${A.exited}); rerun`
    )
    finish('contend', { target: o.target, lineA: A.line(), agentdbLogA: readLog('A', 'log') })
  }
  const w = {}
  const w1 = watch(o.target, 1)
  await sleep(500)
  w.o1 = await w1()
  const w2 = watch(o.target, 2)
  const B = startProbe('B', 'twin-rehearse-plan.json')
  const bLineSeen = await waitFor(() => B.line() || B.exited, T.stallMs)
  const w3 = watch(o.target, 3)
  await sleep(500)
  w.o3 = await w3()
  const exits = { B: await release(B) }
  w.o2 = await w2()
  exits.A = await release(A)
  const data = {
    ...observe(o, w, []),
    aReady: Boolean(aReady),
    bLineSeen: Boolean(bLineSeen),
    exits,
  }
  const late = Object.entries(exits).filter(([, x]) => !x.exited)
  const gate = late.length
    ? `server ${late.map(([t]) => t).join(',')} did not exit`
    : data.magicError && `target unreadable: ${data.magicError}`
  const v = decide(data, gate || null)
  verdict(row, v.status, v.reason)
  finish('contend', { ...data, gate: gate || null, observations: w })
}

async function seed(o) {
  const s = startProbe('seed', 'twin-allowed-a-plan.json', { hold: false })
  await waitFor(() => s.exited, T.stallMs)
  const exit = await waitServerExit(f('seed.pid'), T.exitMs)
  const plans = planReport(readJson(f('seed.json')), plan('twin-allowed-a-plan.json'))
  const stores = ['memory.db', 'agentdb-memory.db'].map((n) => path.join(SRV, '.swarm', n))
  const created = fs.existsSync(o.target)
  // native-off-present keeps the seed's target; every other arm starts without it.
  const keep = o.arm === 'native-off-present'
  if (!keep) fs.rmSync(o.target, { force: true })
  const inv = inventory(SRV, walk)
  const left = seedLeftovers(o.target, inv.files)
  const redb = Buffer.from(magicOf(o.target).hex ?? '', 'hex')
    .toString('latin1')
    .startsWith('redb')
  const targetWhy = keep
    ? !redb && 'the seed left no redb target'
    : snapshot(o.target).exists !== false && 'the target survived its deletion'
  const why = !exit.exited
    ? `server did not exit (${exit.why ?? exit.state})`
    : plans.length
      ? `plan step ${plans.join(', ')} failed`
      : !stores.every((p) => fs.existsSync(p))
        ? 'a store is missing'
        : targetWhy
          ? targetWhy
          : left.length
            ? `leftovers [${left.join(' ')}]`
            : null
  const note = stores.map((p) => `${path.basename(p)}=${fs.existsSync(p)}`).join(' ')
  emit(
    'COLLECTED',
    'V-13m-seed',
    null,
    `server exit ${exit.state ?? exit.why} status ${exit.waitStatus ?? '?'}; stores ${note}; ` +
      `target created ${created}; ${inv.files.length} files, ${inv.errors.length} errors; ${why ?? 'ok'}`
  )
  return { ok: !why, why, inv, stores, exit, pid: exit.pid }
}
// Instrument 1's control: a no-writer pair must match; a harness write to a scratch copy must not.
async function snapshotControl(file) {
  const s1 = snapshot(file)
  await sleep(200)
  const s2 = snapshot(file)
  const scratch = f('snapshot-scratch')
  try {
    fs.copyFileSync(file, scratch)
  } catch {
    /* s3 then reads absent, and the control fails */
  }
  const s3 = snapshot(scratch)
  if (s3.exists) fs.appendFileSync(scratch, 'x')
  const s4 = snapshot(scratch)
  const stable = s1.exists === true && JSON.stringify(s1) === JSON.stringify(s2)
  const moved = Boolean(s3.sha256) && Boolean(s4.sha256) && s3.sha256 !== s4.sha256
  const note = `no-writer pair equal ${stable}; scratch write changed the hash ${moved}`
  emit('COLLECTED', 'V-13m-snapshot-control', null, note)
  return { s1, s2, s3, s4, stable, moved }
}

// hooks_session-end reaches shutdownBridge only with an active session file, and in 3.84.0
// only the generated shell hook writes one (hooks-tools.ts loadActiveSessionState and the
// session-end guard; MCP hooks_session-start writes none). The twin writes it, so B's
// session-end runs the close-time persist this measurement exists for.
function writeSessionFile() {
  const file = path.join(SRV, '.claude-flow', 'sessions', 'current.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ id: 'twin-d10', startedAt: new Date().toISOString() }))
}
const STORE = 'twin-store-trace.mjs'
const recsOf = (kind, t) =>
  pidOf(t) ? readJsonl(path.join(OUT, `${kind}-${pidOf(t)}.jsonl`)) : null

async function contendAllowed(o) {
  const row = `V-13-allowed-${o.arm}${o.control ? '-control' : ''}`
  const sd = await seed(o)
  writeSessionFile()
  const control = await snapshotControl(sd.stores[0])
  const snaps = {}
  const w = {}
  const waits = {}
  let A = null
  let B
  let w2
  let beforeRelease
  let beforeHead = null
  if (NATIVE_ARMS.includes(o.arm)) {
    beforeRelease = snaps.beforeStart = snapshot(o.target)
    beforeHead = magicOf(o.target).hex
    w2 = watch(o.target, 2)
    B = startProbe('B', 'twin-allowed-b-plan.json', {
      preloads: [STORE, 'twin-native-off.mjs'],
    })
    waits['B backend line'] = await waitFor(() => B.line() || B.exited, T.stallMs)
  } else if (o.arm === 'sequential') {
    A = startProbe('A', 'twin-allowed-a-plan.json', { preloads: [STORE] })
    waits['A holding with a backend line'] =
      (await waitFor(() => (fs.existsSync(f('A.hold')) && A.line()) || A.exited, T.stallMs)) &&
      !A.exited
    const w1 = watch(o.target, 1)
    await sleep(500)
    w.o1 = await w1()
    snaps.aIdle = snapshot(o.target)
    w2 = watch(o.target, 2)
    B = startProbe('B', 'twin-allowed-b-plan.json', { preloads: [STORE] })
    waits['B backend line'] = await waitFor(() => B.line() || B.exited, T.stallMs)
  } else {
    const gate = f('start')
    A = startProbe('A', 'twin-allowed-a-plan.json', { startFile: gate, preloads: [STORE] })
    B = startProbe('B', 'twin-allowed-b-plan.json', { startFile: gate, preloads: [STORE] })
    const up = (t) => fs.existsSync(`${f(`${t}.json`)}.waiting`)
    waits['both sessions at the start gate'] =
      (await waitFor(() => (up('A') && up('B')) || A.exited || B.exited, T.stallMs)) &&
      !A.exited &&
      !B.exited
    beforeRelease = snaps.beforeRelease = snapshot(o.target)
    w2 = watch(o.target, 2)
    fs.writeFileSync(gate, '')
    waits['both backend lines'] =
      (await waitFor(() => (A.line() && B.line()) || A.exited || B.exited, T.stallMs)) &&
      Boolean(A.line() && B.line())
  }
  const w3 = watch(o.target, 3)
  await sleep(500)
  w.o3 = await w3()
  const exits = { B: await release(B) }
  snaps.bExit = snapshot(o.target)
  if (A) {
    exits.A = await release(A)
    snaps.aExit = snapshot(o.target)
  }
  // w2 ran from before B (or the release) through every server's exit.
  w.o2 = await w2()
  // Released together, A has no "before B": the known-positive is A holding at all.
  if (o.arm === 'simultaneous')
    w.o1 = { observations: [...(w.o2?.observations ?? []), ...(w.o3?.observations ?? [])] }
  const inv = inventory(SRV, walk)
  const data = { ...observe(o, w, sd.pid ? [sd.pid] : []), arm: o.arm, exits }
  const plans = { B: planReport(readJson(f('B.json')), plan('twin-allowed-b-plan.json')) }
  if (A) plans.A = planReport(readJson(f('A.json')), plan('twin-allowed-a-plan.json'))
  const storeOps = A
    ? { A: recsOf('store', 'A'), B: recsOf('store', 'B') }
    : { B: recsOf('store', 'B') }
  const native = NATIVE_ARMS.includes(o.arm)
  const offRecs = native ? (recsOf('native-off', 'B') ?? []) : []
  const nativeOff = {
    intercepts: offRecs.filter((x) => x.kind === 'intercept').length,
    ctors: offRecs.filter((x) => x.kind === 'ctor').length,
    fallback: /RuVector initialization failed/.test(data.agentdbLogs?.B ?? ''),
  }
  const evidence = fallbackEvidence({
    recs: storeOps.B,
    target: o.target,
    fdObs: [...(w.o2?.observations ?? []), ...(w.o3?.observations ?? [])],
    bPid: data.pids.B,
    files: inv.files,
    seedFiles: sd.inv.files,
  })
  // w1 runs only in the sequential arm; a watcher an arm doesn't use is left out, never faked.
  const watchers =
    o.arm === 'sequential' ? { w1: w.o1, w2: w.o2, w3: w.o3 } : { w2: w.o2, w3: w.o3 }
  const gate = allowedGate({
    seed: sd,
    exits,
    plans,
    control,
    snaps,
    magicError: data.magicError,
    watchers,
    waits,
    arm: o.arm,
    beforeRelease,
    beforeHead,
    inventoryErrors: inv.errors,
    storeOps,
    nativeOff,
  })
  const tagOf = (p) => (p === data.pids.A ? 'A' : p === data.pids.B ? 'B' : p)
  const flags = (x) =>
    (x?.observations ?? []).map((y) => `${tagOf(y.pid)}:fd${y.fd}:${y.flags ?? '?'}:${y.path}`)
  const sweeps = Object.entries({ w1: w.o1, w2: w.o2, w3: w.o3 }).map(
    ([k, x]) => `${k} sweeps ${x === null || x === undefined ? 'unread' : (x.sweeps ?? 'n/a')}`
  )
  const leftovers = inv.files.filter((x) => LEFTOVER_RE.test(x.path)).map((x) => x.path)
  const brief = (s) =>
    s.exists
      ? `${s.size}B ino ${s.ino} ${String(s.sha256).slice(0, 12)}`
      : s.exists === false
        ? 'absent'
        : `error ${s.error}`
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
    `${sweeps.join(', ')}; ${[...flags(w.o2), ...flags(w.o3)].join(' ') || 'none'}`
  )
  emit(
    'COLLECTED',
    'V-13m-inventory',
    null,
    `${inv.files.length} files, ${inv.errors.length} errors; leftovers [${leftovers.join(' ')}]`
  )
  emit('COLLECTED', 'V-13m-stacks', null, `A ${stackCount('A')} stack(s), B ${stackCount('B')}`)
  emit('COLLECTED', 'V-13m-store-ops', null, storeOpsSummary(storeOps, o.target))
  const v = decideAllowed(data, gate, o.arm, snaps, evidence)
  verdict(row, v.status, v.reason)
  finish('contend', {
    ...data,
    gate,
    storeOps,
    nativeOff,
    evidence,
    seeded: sd.inv,
    control,
    snaps,
    inventory: inv,
    plans,
    waits,
    observations: w,
  })
}

export async function cmdContend(o) {
  if (!o.target) usage('contend needs --target')
  if (o.arm !== undefined && !o.allowed) usage('--arm needs --allowed')
  if (o.allowed && !ARMS.includes(o.arm))
    usage(
      '--allowed needs --arm sequential|simultaneous|native-off|native-off-present|guard-recovery'
    )
  T = {
    twin: o['twin-dir'] ?? T.twin,
    cli: o.cli ?? T.cli,
    stallMs: Number(o['stall-ms'] ?? T.stallMs),
    exitMs: Number(o['exit-ms'] ?? T.exitMs),
  }
  if (o.arm === 'guard-recovery') {
    const { contendGuardRecovery } = await import('./twin-guard-recovery.mjs')
    const helpers = { T, f, STORE, seed, startProbe, waitFor, waitServerExit, readLog }
    return contendGuardRecovery(o, helpers)
  }
  return o.allowed ? contendAllowed(o) : contendPlain(o)
}
