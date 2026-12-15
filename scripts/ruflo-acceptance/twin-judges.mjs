// twin-judges.mjs -- SMI-7320 twin-runner judging (plan § Twin runner), imported by
// twin-harness.mjs inside a twin (copied to /twin by scripts/ruflo-twin.sh).
//
// Holds the shared row/output helpers, the probe and trace readers (with instrument
// health), and the judges: xdg, compare (V-1, V-2, V-10-xdg, V-2b-negative), offline
// (V-12), rehearse (step 5c, V-11) and contendVerdict (V-13). V-2b and R-6 live in
// twin-embed-judge.mjs. Imports only Node builtins and the committed
// ruflo-bridge-verdict.mjs. Rows print on stdout as `VERDICT <row> PASS|FAIL|INVALID
// <reason>` or `COLLECTED <row> <note>`; a check that did not run is INVALID, never PASS.
// The output and store roots default to /twin/out and /srv/ruflo; twin-harness.mjs's
// --out-dir/--srv-dir/--scan-dirs set them for scripts/tests/ruflo-twin-judges.test.ts
// (the runner never passes them, and no root is read from the environment).
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { bridgeVerdict } from './ruflo-bridge-verdict.mjs'

export let OUT = '/twin/out'
export let SRV = '/srv/ruflo'
export let SCAN = [SRV, '/root', '/tmp', OUT]
export function setRoots(out, srv, scan) {
  OUT = out ?? OUT
  SRV = srv ?? SRV
  SCAN = scan ?? [SRV, '/root', '/tmp', OUT]
}
export const CLI_PKG = '/opt/ruflo-seed/node_modules/@claude-flow/cli/package.json'
export const CLI = '/opt/ruflo-seed/node_modules/@claude-flow/cli/bin/cli.js'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const MODEL_JSON = ['config.json', 'tokenizer.json', 'tokenizer_config.json']
const rows = []
export const resolved = {}
export const emit = (kind, row, status, reason) => {
  const r =
    String(reason ?? '')
      .replace(/\s+/g, ' ')
      .trim() || 'no-reason'
  rows.push({ kind, row, status, reason: r })
  process.stdout.write(
    kind === 'COLLECTED' ? `COLLECTED ${row} ${r}\n` : `VERDICT ${row} ${status} ${r}\n`
  )
}
export const verdict = (row, status, reason) => emit('VERDICT', row, status, reason)
export const finish = (name, data) => {
  fs.writeFileSync(
    path.join(OUT, `${name}.json`),
    `${JSON.stringify({ ...data, resolved, rows }, null, 2)}\n`
  )
  if (rows.some((r) => r.status === 'FAIL')) process.exit(1)
  process.exit(rows.some((r) => r.status === 'INVALID') ? 3 : 0)
}
export const usage = (msg) => {
  process.stderr.write(`twin-harness: ${msg}\n`)
  process.exit(2)
}
export const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}
export const sha256 = (p) => {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
  } catch {
    return null
  }
}
export const real = (p) => {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}
export const under = (p, root) => real(p).startsWith(`${real(root)}/`)
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export async function waitFor(cond, ms) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (cond()) return true
    await sleep(50)
  }
  return cond()
}
// Silent on ENOENT only: any other readdir error is pushed to errs, so a scan that could not look is INVALID.
export function walk(dir, out = [], errs = []) {
  let ents
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true })
  } catch (e) {
    if (e.code !== 'ENOENT') errs.push(`${dir}: ${e.code ?? e.message}`)
    return out
  }
  for (const e of ents) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out, errs)
    else out.push(p)
  }
  return out
}
export function scanOnnx() {
  const errors = []
  const files = SCAN.flatMap((d) => walk(d, [], errors)).filter((p) => p.endsWith('.onnx'))
  return { files, errors }
}

// ---- probe and trace readers ------------------------------------------------------
export const reply = (ev, label) => ev?.responses?.find((r) => r.label === label) ?? null
const replyOk = (r) =>
  Boolean(r?.message?.result) && !r.message.error && r.message.result.isError !== true
// Every planned reply present and successful, and the probe's own outcome ok (SMI-7320 plan § Twin runner).
export const planOk = (ev, labels) =>
  ev?.outcome === 'ok' && labels.every((l) => replyOk(reply(ev, l)))
const toolNames = (ev) =>
  reply(ev, 'tools-list')?.message?.result?.tools?.map((t) => t.name) ?? null
// Instrument health: an unparsable trace, a recorded hook error, or a trace-<pid>.err
// left by a failed flush makes every row that reads traces INVALID.
function loadTraces() {
  const names = fs.readdirSync(OUT)
  const traces = []
  const bad = names.filter((f) => /^trace-\d+\.err$/.test(f))
  for (const f of names.filter((n) => /^trace-\d+\.json$/.test(n))) {
    const t = readJson(path.join(OUT, f))
    if (!t || !Array.isArray(t.modules)) bad.push(`${f} unparsable`)
    else if (t.hookErrors > 0) bad.push(`${f} hookErrors=${t.hookErrors}`)
    if (t) traces.push(t)
  }
  return { traces, health: bad.length ? `trace instrument unhealthy: ${bad.join(', ')}` : null }
}
export function traceTree(outName) {
  // The probe process is the trace whose argv names this run's --out file; the CLI and
  // anything it spawned are its descendants (NODE_OPTIONS reaches both).
  const { traces, health } = loadTraces()
  const probe = traces.find((t) => t.argv?.includes(path.join(OUT, outName)))
  if (!probe) return { health: health ?? `no probe trace for ${outName}`, procs: [], cli: [] }
  const pids = new Set([probe.pid])
  let grew = true
  while (grew) {
    grew = false
    for (const t of traces) {
      if (!pids.has(t.pid) && pids.has(t.ppid)) {
        pids.add(t.pid)
        grew = true
      }
    }
  }
  const procs = traces.filter((t) => t.pid !== probe.pid && pids.has(t.pid))
  return { health, probe, procs, cli: procs.filter((t) => t.argv?.includes(CLI)) }
}
export function modelOpens(procs) {
  // A model file is any *.onnx, or one of the three JSON basenames inside the model's
  // own directory. The trace records every match of the four basenames; JSON files of
  // those names elsewhere (the CLI reads its own config.json files) are reported as data.
  const all = new Set()
  for (const t of procs)
    for (const o of [...(t.opens ?? []), ...(t.fdSamples ?? [])]) all.add(o.path)
  const model = []
  const other = []
  for (const p of all) {
    const isModel =
      p.endsWith('.onnx') ||
      (MODEL_JSON.includes(path.basename(p)) && p.includes('/all-MiniLM-L6-v2/'))
    ;(isModel ? model : other).push(p)
  }
  return { model: model.sort(), other: other.sort() }
}
export function judgeNegative(outName) {
  const ev = readJson(path.join(OUT, outName))
  const tree = traceTree(outName)
  const data = { outName, outcome: ev?.outcome ?? null }
  if (ev?.outcome !== 'ok')
    return { data, ok: false, why: `negative-control probe outcome ${data.outcome}` }
  if (tree.health) return { data, ok: false, why: tree.health }
  if (tree.cli.length === 0)
    return { data, ok: false, why: 'no CLI trace for the negative-control run' }
  const live = tree.cli.every((t) => t.fdSampleCount > 0 && t.modules.length > 0)
  const opens = modelOpens(tree.procs)
  Object.assign(data, { opens, cliPids: tree.cli.map((t) => t.pid) })
  if (!live) return { data, ok: false, why: 'trace hook did not sample in the CLI' }
  if (opens.model.length > 0)
    return { data, ok: false, why: `startup alone opened ${opens.model.join(',')}` }
  return { data, ok: true, why: 'startup opened no model file (instrument live)' }
}

// ---- judges -----------------------------------------------------------------------
export function cmdXdg(o) {
  if (!['before', 'after'].includes(o.phase)) usage('xdg needs --phase before|after')
  const dir = process.env.XDG_CONFIG_HOME
  const files = {}
  const errors = []
  for (const p of dir ? walk(dir, [], errors) : []) files[path.relative(dir, p)] = sha256(p)
  finish(`xdg-${o.phase}`, { dir, exists: dir ? fs.existsSync(dir) : false, files, errors })
}

export function cmdCompare() {
  const cand = readJson(path.join(OUT, 'probe-main.json'))
  const ctl = readJson(path.join(OUT, 'control-probe.json'))
  const expected = fs
    .readFileSync(path.join(HERE, 'expected-added-tools-3.84.0.txt'), 'utf8')
    .split('\n')
    .filter(Boolean)
  const c = toolNames(cand)
  const k = toolNames(ctl)
  const data = { candCount: c?.length ?? null, controlCount: k?.length ?? null }
  if (!c?.length || !k?.length || expected.length === 0)
    verdict('V-1', 'INVALID', `tools/list or expected list empty (${c?.length}, ${k?.length})`)
  else {
    data.added = c.filter((n) => !k.includes(n)).sort()
    data.removed = k.filter((n) => !c.includes(n)).sort()
    const same =
      data.added.length === expected.length &&
      [...expected].sort().every((n, i) => n === data.added[i])
    verdict(
      'V-1',
      same && data.removed.length === 0 ? 'PASS' : 'FAIL',
      `candidate ${c.length}, control ${k.length}, added ${data.added.length}, removed ${data.removed.length}, matches expected ${same}`
    )
  }
  const br = reply(cand, 'memory-bridge-status')
  if (!br)
    verdict('V-2', 'INVALID', `no memory_bridge_status reply (probe ${cand?.outcome ?? 'missing'})`)
  else {
    const v = bridgeVerdict(br.parsed)
    data.bridge = { verdict: v.verdict, embeddingBackend: v.observed['agentdb.embeddingBackend'] }
    const ok = v.verdict === 'healthy' && data.bridge.embeddingBackend === 'onnx'
    verdict(
      'V-2',
      ok ? 'PASS' : 'FAIL',
      `verdict ${v.verdict}, embeddingBackend ${data.bridge.embeddingBackend}`
    )
  }
  const xb = readJson(path.join(OUT, 'xdg-before.json'))
  const xa = readJson(path.join(OUT, 'xdg-after.json'))
  if (!xb || !xa || Object.keys(xa.files).length === 0 || xb.errors?.length || xa.errors?.length)
    verdict(
      'V-10-xdg',
      'INVALID',
      'XDG_CONFIG_HOME list unreadable, or empty after the run (positive control)'
    )
  else {
    data.xdgChanged = Object.keys(xb.files).filter((f) => xa.files[f] !== xb.files[f])
    data.xdgAdded = Object.keys(xa.files).filter((f) => !(f in xb.files))
    verdict(
      'V-10-xdg',
      data.xdgChanged.length ? 'FAIL' : 'PASS',
      `changed or removed ${data.xdgChanged.length}; added ${data.xdgAdded.join(',') || 'none'}`
    )
  }
  const neg = judgeNegative('probe-negative.json')
  data.negative = neg.data
  verdict('V-2b-negative', neg.ok ? 'PASS' : 'INVALID', neg.why)
  finish('compare', data)
}

export function cmdOffline(o) {
  const session = Number(o['session-packets'])
  const control = Number(o['control-packets'])
  if (!Number.isInteger(session) || !Number.isInteger(control))
    usage('offline needs integer packet counts')
  const ev = readJson(path.join(OUT, 'offline-probe.json'))
  const tree = traceTree('offline-probe.json')
  const modules = tree.procs.flatMap((t) => t.modules ?? [])
  const answered =
    ev?.outcome === 'ok' && ev.responses?.length === 3 && ev.responses.every((r) => replyOk(r))
  // No module is required: 3.84.0 imports agentic-flow and the fallback natives lazily (none
  // on this plan), V-3 proves the natives import offline, and the r6 embed run shows
  // agentic-flow resolving offline. agentic-flow's presence is recorded as data, and the full
  // resolved list is COLLECTED for the owner (SMI-7320 plan § Twin runner).
  const all = [...new Set(modules)].sort()
  const agenticFlow = all.some((u) => u.includes('/node_modules/agentic-flow/'))
  const data = {
    session,
    control,
    outcome: ev?.outcome ?? null,
    answered,
    agenticFlow,
    modules: all,
  }
  if (control <= 0) verdict('V-12', 'INVALID', `loopback control counted ${control} packets`)
  else if (tree.health) verdict('V-12', 'INVALID', tree.health)
  else if (modules.length === 0) verdict('V-12', 'INVALID', 'no module trace from the CLI')
  else if (session > 0 || !answered)
    verdict('V-12', 'FAIL', `session packets ${session}, three results ${answered}`)
  else
    verdict(
      'V-12',
      'PASS',
      `0 session packets (control ${control}); 3 results; agentic-flow resolved ${agenticFlow}`
    )
  emit('COLLECTED', 'V-12-modules', null, `${all.length} module URLs resolved: ${all.join(' ')}`)
  finish('offline', data)
}

export function cmdRehearse() {
  const sb = readJson(path.join(OUT, 'store-before.json'))
  const sa = readJson(path.join(OUT, 'store-after.json'))
  const ctl = readJson(path.join(OUT, 'control-rehearse.json'))
  const cand = readJson(path.join(OUT, 'rehearse-cand.json'))
  const names = ['memory.db', 'agentdb-memory.db']
  const cols = names.map((n) => sb?.dbs?.[n]?.columns)
  if (cols.some((c) => !c?.length))
    verdict('5c', 'INVALID', 'memory_entries columns unreadable on a store copy')
  else {
    const lacking = names.filter(
      (n, i) => !['status', 'provenance_type'].every((c) => cols[i].includes(c))
    )
    verdict(
      '5c',
      lacking.length ? 'FAIL' : 'PASS',
      `status/provenance_type missing in: ${lacking.join(',') || 'none'}`
    )
  }
  const gen = names.map((n) => [sb?.dbs?.[n]?.generation, sa?.dbs?.[n]?.generation])
  if (gen.some(([b, a]) => !b?.length || !a))
    verdict('V-11-gen', 'INVALID', 'store_generation rows unreadable or empty before')
  else
    verdict(
      'V-11-gen',
      gen.every(([b, a]) => JSON.stringify(b) === JSON.stringify(a)) ? 'PASS' : 'FAIL',
      'store_generation rows before vs after the candidate'
    )
  const plan = ['memory-bridge-status', 'memory-search']
  const ids = (ev) =>
    reply(ev, 'memory-search')?.parsed?.results?.map((r) => JSON.stringify([r.namespace, r.key])) ??
    null
  const [before, after] = [ids(ctl), ids(cand)]
  const [ctlOk, candOk] = [planOk(ctl, plan), planOk(cand, plan)]
  if (!ctlOk || !candOk || !before?.length || !after)
    verdict(
      'V-11a',
      'INVALID',
      `control ok ${ctlOk}, candidate ok ${candOk}, before-set ${before?.length ?? 'none'}`
    )
  else
    verdict(
      'V-11a',
      JSON.stringify(before) === JSON.stringify(after) ? 'PASS' : 'FAIL',
      `before ${before.length} ids, after ${after.length}`
    )
  // A refusal is positive evidence and FAILs even when the replies are errors; a PASS
  // needs every planned candidate reply present and successful.
  if (JSON.stringify(cand?.responses ?? []).includes('policy-ledger-anchor-'))
    verdict('V-11b', 'FAIL', 'a reply carries a policy-ledger-anchor refusal')
  else if (!candOk)
    verdict(
      'V-11b',
      'INVALID',
      `candidate replies incomplete (outcome ${cand?.outcome ?? 'missing'})`
    )
  else verdict('V-11b', 'PASS', 'no policy-ledger-anchor refusal in complete replies')
  emit(
    'COLLECTED',
    'V-11c',
    null,
    `.swarm holds ${sa?.swarm?.length ?? '?'} files after (${sb?.swarm?.length ?? '?'} before)`
  )
  finish('rehearse', { before, after, swarmBefore: sb?.swarm, swarmAfter: sa?.swarm })
}

// V-13 (plan § Verification "V-13 criteria"). agentdb 3.10.1 hands every backend in its auto
// chain the same `${dbPath}.ruvector` path (core/AgentDB.js:49-53) and the log never names a
// path, so EVERY [AgentDB] line a process prints must be one of these, else FAIL. Both
// versions print each verbatim (3.10.1 via console.error, 3.0.0-alpha.20 via console.log):
export const V13_USING = '[AgentDB] Using RuVector backend (native)' // factory.js:193 (both)
// core/AgentDB.js:62 (3.10.1), :59 (alpha.20)
export const V13_INIT = '[AgentDB] Initialized with better-sqlite3 + ruvector vector backend'
// Benign: agentdb's clean-path lines that say nothing about storage (observability/telemetry.js).
export const V13_BENIGN = [
  '[AgentDB] Telemetry disabled', // :62 (both)
  '[AgentDB] Telemetry initialized successfully', // :96 (3.10.1), :90 (alpha.20)
  '[AgentDB] Telemetry shut down', // :242 (3.10.1), :236 (alpha.20)
]
const logLines = (log) =>
  String(log ?? '')
    .split('\n')
    .filter(Boolean)

// One process's log. FAIL: a line outside the list, or a USING followed by another USING
// (an init that never completed although the log goes on), or an INIT not following a
// USING mid-log. INVALID (log incomplete): no backend line, a leading INIT, a trailing USING.
export function judgeAgentdbLog(label, log) {
  const seq = []
  for (const l of logLines(log)) {
    if (l === V13_USING || l === V13_INIT) seq.push(l)
    else if (!V13_BENIGN.includes(l))
      return { status: 'FAIL', reason: `${label} printed a non-approved line: "${l}"` }
  }
  // A leading INIT (no backend line before it) is INVALID: the log's start is not evidence.
  if (seq[0] === V13_INIT)
    return {
      status: 'INVALID',
      reason: `${label} log incomplete: it starts with an init line; rerun`,
    }
  const bad = seq.findIndex((l, i) => l !== (i % 2 === 0 ? V13_USING : V13_INIT))
  if (bad >= 0)
    return { status: 'FAIL', reason: `${label}: unpaired "${seq[bad]}" at backend line ${bad + 1}` }
  if (seq.length === 0 || seq.length % 2)
    return {
      status: 'INVALID',
      reason: `${label} log incomplete (${seq.length} backend lines); rerun`,
    }
  return null
}

// V-13 from the recorded observations (twin-contend.mjs gathers them). agentdbLogs maps a
// label (A, B, or "pid N (cmdline)" for every other process that logged) to its log. Order:
// any process's FAIL first; then any INVALID log (A and B must be present); then the
// contention preconditions; then the shared file must be redb, candidate and control alike.
export function contendVerdict(d) {
  const logs = { A: '', B: '', ...(d.agentdbLogs ?? {}) }
  const verdicts = Object.entries(logs).map(([k, v]) => judgeAgentdbLog(`process ${k}`, v))
  const fail = verdicts.find((v) => v?.status === 'FAIL')
  if (fail) return fail
  const invalid = verdicts.find((v) => v?.status === 'INVALID')
  if (invalid) return invalid
  const pre = !d.aBeforeB
    ? 'known-positive failed: A not seen holding the file before B'
    : d.negativeHeld?.length !== 0
      ? 'known-negative failed: the twin PID 1/sleep held the file (or was not checked)'
      : !d.aAfterBLine
        ? 'A not seen holding the file after B printed its backend line'
        : !d.bOpened
          ? 'B never seen holding the shared path'
          : null
  if (pre) return { status: 'INVALID', reason: `${pre}; rerun` }
  if (!d.magic || !d.redb)
    return { status: 'FAIL', reason: `file present ${Boolean(d.magic)}; redb ${d.redb}` }
  return {
    status: 'PASS',
    reason: `${Object.keys(logs).length} process logs clean; both held the file; redb`,
  }
}
