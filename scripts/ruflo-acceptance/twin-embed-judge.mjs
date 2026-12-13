// twin-embed-judge.mjs -- SMI-7320 V-2b (a)/(b) and R-6 judge (plan § Twin runner,
// § Verification), imported by twin-harness.mjs inside a twin. Split from twin-judges.mjs
// for the 500-line limit; it shares that file's readers and roots.
//
// Evidence, all from the same embed run's traces (twin-trace-hook.mjs):
//   - model files opened (fs hook and 1 ms /proc/self/fd sampler), each against --root;
//   - InferenceSession.create records: the Transformers pipeline loaded only when a create
//     for .../all-MiniLM-L6-v2/onnx/model.onnx resolved;
//   - the ruvector/onnx fallback: a resolved module under ruvector's dist/core/onnx or
//     ruvector-onnx-embeddings-wasm (FALLBACK_RE). R-6 treats it as having ANSWERED only
//     when that module resolved, the pipeline did not load, and memory_bridge_status
//     reported embeddingBackend onnx (so something other than the hash fallback embedded).
import path from 'node:path'

import {
  OUT,
  finish,
  judgeNegative,
  modelOpens,
  readJson,
  real,
  reply,
  scanOnnx,
  sha256,
  traceTree,
  under,
  usage,
  verdict,
} from './twin-judges.mjs'

export const FALLBACK_RE =
  /\/node_modules\/(ruvector\/dist\/core\/onnx|ruvector-onnx-embeddings-wasm)\//
const MODEL_CREATE_RE = /^path:.*\/all-MiniLM-L6-v2\/onnx\/model\.onnx$/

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
  const procs = tree.procs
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
  const modules = [...new Set(procs.flatMap((t) => t.modules ?? []))]
  const ortResolved = modules.some((u) => /\/onnxruntime-(node|common)\//.test(u))
  const ortPatched = procs.some((t) => t.ortPatched)
  const creates = procs.flatMap((t) => t.ortCreate ?? [])
  const pipeline = creates.find((c) => c.ok && MODEL_CREATE_RE.test(c.arg)) ?? null
  const fallbackModules = modules.filter((u) => FALLBACK_RE.test(u))
  const bridgeBackend = reply(ev, 'memory-bridge-status')?.parsed?.agentdb?.embeddingBackend ?? null
  const fallbackAnswered = fallbackModules.length > 0 && !pipeline && bridgeBackend === 'onnx'
  const scan = scanOnnx()
  const embedder = pipeline
    ? `transformers ${pipeline.arg}`
    : fallbackAnswered
      ? 'ruvector-onnx'
      : null
  const data = {
    negative: neg.data,
    outcome: ev?.outcome ?? null,
    opens,
    outside,
    digestCheck,
    imageFiles,
    scan,
    ortResolved,
    ortPatched,
    creates,
    fallbackModules,
    producingEmbedder: {
      embedder,
      bridgeBackend,
      searchBackend: reply(ev, 'memory-search')?.parsed?.backend ?? null,
    },
  }
  const pathFail = outside.length > 0 || scan.files.length > 0
  const digestFail =
    digestCheck.some((d) => d.got !== d.want) || imageFiles.some((f) => f.got !== f.want)
  const invalid =
    ev?.outcome !== 'ok'
      ? `probe outcome ${data.outcome}`
      : !neg.ok
        ? 'negative control invalid'
        : tree.health
          ? tree.health
          : scan.errors.length
            ? `stray-onnx scan incomplete: ${scan.errors.join(', ')}`
            : ortResolved && (!ortPatched || creates.length === 0)
              ? 'onnxruntime resolved but no InferenceSession.create record'
              : null
  if (o.profile === 'r6') {
    // PASS only on positive evidence that the forced local chain missed the warmed root.
    const evidence =
      outside.length > 0
        ? `model opened outside the root: ${outside.join(',')}`
        : digestFail
          ? 'a model file digest mismatch'
          : fallbackAnswered
            ? `the ruvector/onnx fallback answered (${fallbackModules[0]})`
            : null
    const bPasses = pipeline && !pathFail && !digestFail && fallbackModules.length === 0
    if (invalid) verdict('R-6', 'INVALID', invalid)
    else if (evidence) verdict('R-6', 'PASS', `expected-failure-observed: ${evidence}`)
    else if (opens.model.length === 0)
      verdict('R-6', 'INVALID', 'zero model-file opens and no fallback evidence')
    else if (bPasses)
      verdict(
        'R-6',
        'FAIL',
        'r6-did-not-fail: the forced local chain loaded the warmed model; D-4 goes back to the owner'
      )
    else verdict('R-6', 'INVALID', 'no positive evidence either way')
    finish('embed', data)
  }
  const row = o.bridge === 'on' ? 'V-2b-a' : 'V-2b-b'
  if (invalid) verdict(row, 'INVALID', invalid)
  else if (o.bridge === 'on' && !embedder)
    verdict(row, 'INVALID', 'the producing embedder is unknown')
  else if (opens.model.length === 0)
    verdict(row, 'INVALID', 'zero model-file opens (hook and fd sampler)')
  else if (pathFail)
    verdict(
      row,
      'FAIL',
      `model opened outside the root or .onnx created: ${[...outside, ...scan.files].join(',')}`
    )
  else if (o.bridge === 'off' && digestFail)
    verdict(row, 'FAIL', 'a model file digest differs from the Dockerfile')
  else if (o.bridge === 'off' && fallbackModules.length)
    verdict(row, 'FAIL', `the ruvector/onnx fallback resolved: ${fallbackModules[0]}`)
  else if (o.bridge === 'off' && !pipeline)
    verdict(row, 'FAIL', 'the Transformers pipeline did not load')
  else
    verdict(row, 'PASS', `${opens.model.length} model files under ${o.root}; embedder ${embedder}`)
  finish('embed', data)
}
