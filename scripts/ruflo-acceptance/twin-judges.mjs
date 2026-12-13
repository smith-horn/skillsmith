// twin-judges.mjs -- SMI-7320 twin-runner judging (plan § Twin runner), imported by
// twin-harness.mjs inside a twin (both are copied to /twin by scripts/ruflo-twin.sh).
//
// Holds the shared row/output helpers, the probe and trace readers, and the judging
// subcommands: xdg, compare (V-1, V-2, V-10-xdg, V-2b-negative), embed (V-2b, R-6),
// offline (V-12) and rehearse (step 5c, V-11). It imports only Node builtins and the
// committed ruflo-bridge-verdict.mjs; resolution of the image's own packages lives in
// twin-harness.mjs, which records into the shared `resolved` map exported here.
// Rows print on stdout as `VERDICT <row> PASS|FAIL|INVALID <reason>` or
// `COLLECTED <row> <note>`; a check that did not run is INVALID, never PASS.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { bridgeVerdict } from './ruflo-bridge-verdict.mjs'

export const OUT = '/twin/out'
export const SRV = '/srv/ruflo'
export const CLI_PKG = '/opt/ruflo-seed/node_modules/@claude-flow/cli/package.json'
export const CLI = '/opt/ruflo-seed/node_modules/@claude-flow/cli/bin/cli.js'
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
const real = (p) => {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}
const under = (p, root) => real(p).startsWith(`${real(root)}/`)
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export async function waitFor(cond, ms) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (cond()) return true
    await sleep(50)
  }
  return cond()
}
export function walk(dir, out = []) {
  let ents
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of ents) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}
// ---- probe and trace readers ------------------------------------------------------
export const reply = (ev, label) => ev?.responses?.find((r) => r.label === label) ?? null
const toolNames = (ev) =>
  reply(ev, 'tools-list')?.message?.result?.tools?.map((t) => t.name) ?? null
const loadTraces = () =>
  fs
    .readdirSync(OUT)
    .filter((f) => /^trace-\d+\.json$/.test(f))
    .map((f) => readJson(path.join(OUT, f)))
    .filter(Boolean)
function traceTree(outName) {
  // The probe process is the trace whose argv names this run's --out file; the CLI and
  // anything it spawned are its descendants (NODE_OPTIONS reaches both).
  const traces = loadTraces()
  const probe = traces.find((t) => t.argv?.includes(path.join(OUT, outName)))
  if (!probe) return null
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
  return { probe, procs, cli: procs.filter((t) => t.argv?.includes(CLI)) }
}
function modelOpens(procs) {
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
function judgeNegative(outName) {
  const ev = readJson(path.join(OUT, outName))
  const tree = traceTree(outName)
  const data = { outName, outcome: ev?.outcome ?? null }
  if (ev?.outcome !== 'ok')
    return { data, ok: false, why: `negative-control probe outcome ${data.outcome}` }
  if (!tree || tree.cli.length === 0)
    return { data, ok: false, why: 'no CLI trace for the negative-control run' }
  const live = tree.cli.every((t) => t.fdSampleCount > 0 && t.modules.length > 0)
  const opens = modelOpens(tree.procs)
  Object.assign(data, { opens, cliPids: tree.cli.map((t) => t.pid) })
  if (!live) return { data, ok: false, why: 'trace hook did not sample in the CLI' }
  if (opens.model.length > 0)
    return { data, ok: false, why: `startup alone opened ${opens.model.join(',')}` }
  return { data, ok: true, why: 'startup opened no model file (instrument live)' }
}
function scanOnnx() {
  return [SRV, '/root', '/tmp', OUT].flatMap((d) => walk(d)).filter((p) => p.endsWith('.onnx'))
}

// ---- subcommands ------------------------------------------------------------------
export function cmdXdg(o) {
  if (!['before', 'after'].includes(o.phase)) usage('xdg needs --phase before|after')
  const dir = process.env.XDG_CONFIG_HOME
  const files = {}
  for (const p of dir ? walk(dir) : []) files[path.relative(dir, p)] = sha256(p)
  finish(`xdg-${o.phase}`, { dir, exists: dir ? fs.existsSync(dir) : false, files })
}

export function cmdCompare() {
  const cand = readJson(path.join(OUT, 'probe-main.json'))
  const ctl = readJson(path.join(OUT, 'control-probe.json'))
  const expected = fs
    .readFileSync('/twin/expected-added-tools-3.84.0.txt', 'utf8')
    .split('\n')
    .filter(Boolean)
  const c = toolNames(cand)
  const k = toolNames(ctl)
  const data = {
    candCount: c?.length ?? null,
    controlCount: k?.length ?? null,
    expectedCount: expected.length,
  }
  if (!c?.length || !k?.length)
    verdict(
      'V-1',
      'INVALID',
      `tools/list missing (candidate ${data.candCount}, control ${data.controlCount})`
    )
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
    data.bridge = {
      verdict: v.verdict,
      reason: v.reason,
      embeddingBackend: v.observed['agentdb.embeddingBackend'],
    }
    const ok = v.verdict === 'healthy' && data.bridge.embeddingBackend === 'onnx'
    verdict(
      'V-2',
      ok ? 'PASS' : 'FAIL',
      `verdict ${v.verdict}, embeddingBackend ${data.bridge.embeddingBackend}`
    )
  }
  const xb = readJson(path.join(OUT, 'xdg-before.json'))
  const xa = readJson(path.join(OUT, 'xdg-after.json'))
  if (!xb || !xa || Object.keys(xa.files).length === 0)
    verdict(
      'V-10-xdg',
      'INVALID',
      'XDG_CONFIG_HOME list missing or empty after the run (positive control)'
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

export function cmdEmbed(o) {
  if (!['on', 'off'].includes(o.bridge) || !o.root || o.digest.length !== 4)
    usage('embed needs --bridge, --root and four --digest')
  if (o.profile && (o.profile !== 'r6' || o.bridge !== 'off'))
    usage('--profile r6 needs --bridge off')
  const digests = Object.fromEntries(o.digest.map((d) => d.split('=')))
  const neg = judgeNegative('embed-negative.json')
  verdict('V-2b-negative', neg.ok ? 'PASS' : 'INVALID', neg.why)
  const ev = readJson(path.join(OUT, 'embed-run.json'))
  const tree = traceTree('embed-run.json')
  const procs = tree?.procs ?? []
  const opens = modelOpens(procs)
  const modelDir = path.join(o.root, 'Xenova', 'all-MiniLM-L6-v2')
  const outside = opens.model.filter((p) => !under(p, o.root))
  const digestCheck = opens.model
    .filter((p) => under(p, o.root))
    .map((p) => ({
      path: p,
      want: digests[path.relative(real(modelDir), real(p))] ?? null,
      got: sha256(p),
    }))
  const imageFiles = Object.entries(digests).map(([rel, want]) => ({
    rel,
    want,
    got: sha256(path.join(modelDir, rel)),
  }))
  const modules = procs.flatMap((t) => t.modules ?? [])
  const ortResolved = modules.some((u) => /\/onnxruntime-(node|common)\//.test(u))
  const ortPatched = procs.some((t) => t.ortPatched)
  const creates = procs.flatMap((t) => t.ortCreate ?? [])
  const pipelineLoaded = creates.some(
    (c) => c.ok && /^path:.*\/all-MiniLM-L6-v2\/onnx\/model\.onnx$/.test(c.arg)
  )
  const search = reply(ev, 'memory-search')?.parsed
  const data = {
    negative: neg.data,
    outcome: ev?.outcome ?? null,
    opens,
    outside,
    digestCheck,
    imageFiles,
    strayOnnx: scanOnnx(),
    ortResolved,
    ortPatched,
    creates,
    pipelineLoaded,
    producingEmbedder: {
      searchBackend: search?.backend ?? null,
      bridgeEmbeddingBackend:
        reply(ev, 'memory-bridge-status')?.parsed?.agentdb?.embeddingBackend ?? null,
      transformers: [
        ...new Set(modules.filter((u) => u.includes('/@huggingface/transformers/'))),
      ].slice(0, 5),
      ruvectorOnnxModules: [
        ...new Set(modules.filter((u) => /ruvector.*onnx|onnx-embeddings/i.test(u))),
      ],
    },
  }
  const pathFail = outside.length > 0 || data.strayOnnx.length > 0
  const digestFail =
    digestCheck.some((d) => d.got !== d.want) || imageFiles.some((f) => f.got !== f.want)
  const invalid =
    ev?.outcome !== 'ok'
      ? `probe outcome ${data.outcome}`
      : !neg.ok
        ? 'negative control invalid'
        : ortResolved && !ortPatched
          ? 'onnxruntime resolved but never traced'
          : null
  if (o.profile === 'r6') {
    const expectedFailure = outside.length > 0 || digestFail || !pipelineLoaded
    if (invalid) verdict('R-6', 'INVALID', invalid)
    else if (expectedFailure)
      verdict(
        'R-6',
        'PASS',
        `expected-failure-observed outside=${outside.length} digest=${digestFail} pipelineLoaded=${pipelineLoaded}`
      )
    else
      verdict(
        'R-6',
        'FAIL',
        'r6-did-not-fail: the forced local chain loaded the warmed model with no TRANSFORMERS_CACHE; D-4 goes back to the owner'
      )
    finish('embed', data)
  }
  const row = o.bridge === 'on' ? 'V-2b-a' : 'V-2b-b'
  if (invalid) verdict(row, 'INVALID', invalid)
  else if (opens.model.length === 0)
    verdict(row, 'INVALID', 'zero model-file opens (hook and fd sampler)')
  else if (pathFail)
    verdict(
      row,
      'FAIL',
      `model opened outside the root or .onnx created: ${[...outside, ...data.strayOnnx].join(',')}`
    )
  else if (o.bridge === 'off' && digestFail)
    verdict(row, 'FAIL', 'a model file digest differs from the Dockerfile digest')
  else if (o.bridge === 'off' && !pipelineLoaded)
    verdict(row, 'FAIL', 'the Transformers pipeline did not load (a fallback answered)')
  else verdict(row, 'PASS', `${opens.model.length} model files, all under ${o.root}`)
  finish('embed', data)
}

export function cmdOffline(o) {
  const session = Number(o['session-packets'])
  const control = Number(o['control-packets'])
  if (!Number.isInteger(session) || !Number.isInteger(control))
    usage('offline needs integer packet counts')
  const ev = readJson(path.join(OUT, 'offline-probe.json'))
  const tree = traceTree('offline-probe.json')
  const modules = (tree?.procs ?? []).flatMap((t) => t.modules ?? [])
  const answered =
    ev?.outcome === 'ok' &&
    ev.responses.length === 3 &&
    ev.responses.every((r) => r.message?.result && !r.message.error)
  // Only agentic-flow is required: fallback natives load lazily, and V-3 already proves
  // each listed native imports offline. The full resolved list is COLLECTED for the owner.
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
  else if (!tree || modules.length === 0) verdict('V-12', 'INVALID', 'no module trace from the CLI')
  else if (session > 0 || !answered || !agenticFlow)
    verdict(
      'V-12',
      'FAIL',
      `session packets ${session}, three results ${answered}, agentic-flow resolved ${agenticFlow}`
    )
  else
    verdict(
      'V-12',
      'PASS',
      `0 session packets (control ${control}); 3 results; agentic-flow resolved offline`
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
      `status and provenance_type ${lacking.length ? `missing in ${lacking.join(',')}` : 'present in both'}`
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
  const ids = (ev) =>
    reply(ev, 'memory-search')?.parsed?.results?.map((r) => JSON.stringify([r.namespace, r.key])) ??
    null
  const [before, after] = [ids(ctl), ids(cand)]
  if (ctl?.outcome !== 'ok' || !before?.length)
    verdict(
      'V-11a',
      'INVALID',
      `before-set has ${before?.length ?? 'no'} ids (3.56.1 outcome ${ctl?.outcome ?? 'missing'})`
    )
  else
    verdict(
      'V-11a',
      JSON.stringify(before) === JSON.stringify(after) ? 'PASS' : 'FAIL',
      `before ${before.length} ids, after ${after?.length ?? 'none'}; same ids and order: ${JSON.stringify(before) === JSON.stringify(after)}`
    )
  if (!cand?.responses?.length)
    verdict('V-11b', 'INVALID', `no candidate replies (outcome ${cand?.outcome ?? 'missing'})`)
  else {
    const refused = JSON.stringify(cand.responses).includes('policy-ledger-anchor-')
    verdict(
      'V-11b',
      refused ? 'FAIL' : 'PASS',
      refused ? 'a reply carries a policy-ledger-anchor refusal' : 'no policy-ledger-anchor refusal'
    )
  }
  emit(
    'COLLECTED',
    'V-11c',
    null,
    `.swarm holds ${sa?.swarm?.length ?? '?'} files after (${sb?.swarm?.length ?? '?'} before); see rehearse.json`
  )
  finish('rehearse', {
    before,
    after,
    swarmBefore: sb?.swarm,
    swarmAfter: sa?.swarm,
    candidateOutcome: cand?.outcome,
  })
}
