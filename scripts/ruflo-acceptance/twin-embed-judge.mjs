// twin-embed-judge.mjs -- SMI-7320 V-2b (a)/(b) and R-6 judge (plan § Twin runner,
// § Verification), imported by twin-harness.mjs inside a twin. Split from twin-judges.mjs
// for the 500-line limit; it shares that file's readers and roots.
//
// Evidence, all from the same embed run's traces (twin-trace-hook.mjs):
//   - model files opened (fs hook and 1 ms /proc/self/fd sampler), each against --root;
//   - InferenceSession.create records: the Transformers pipeline loaded only when a create
//     for .../all-MiniLM-L6-v2/onnx/model.onnx resolved. The instrument is faulty only when
//     onnxruntime resolved and the patch was never installed; patched with zero creates is
//     a pipeline that failed before creating a session (measured: the r6 profile);
//   - lookups that missed (fs.existsSync): a config.json or model.onnx looked for in an
//     all-MiniLM-L6-v2 directory outside --root is hard evidence for R-6 that the chain
//     looked for the model elsewhere;
//   - the ruvector/onnx fallback: a resolved module under ruvector's dist/core/onnx or
//     ruvector-onnx-embeddings-wasm (FALLBACK_RE). Resolving is not answering: it FAILs
//     V-2b (b), but for R-6 it is only a suspicion and ends INVALID;
//   - digests: a file that cannot be hashed, or an opened model file with no Dockerfile
//     digest, makes V-2b (b) and R-6 INVALID; only two real digests that differ mismatch.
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
  const fallbackSuspected = fallbackModules.length > 0 && !pipeline && bridgeBackend === 'onnx'
  const missedOutside = [
    ...new Set(
      procs
        .flatMap((t) => t.misses ?? [])
        .map((m) => m.path)
        .filter(
          (p) =>
            ['config.json', 'model.onnx'].includes(path.basename(p)) &&
            p.includes('/all-MiniLM-L6-v2/') &&
            !under(p, o.root)
        )
    ),
  ]
  const missesDropped = procs.reduce((s, t) => s + (t.missesDropped ?? 0), 0)
  const scan = scanOnnx()
  const embedder = pipeline
    ? `transformers ${pipeline.arg}`
    : fallbackSuspected
      ? 'ruvector-onnx (suspected)'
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
    missedOutside,
    missesDropped,
    fallbackModules,
    producingEmbedder: {
      embedder,
      bridgeBackend,
      searchBackend: reply(ev, 'memory-search')?.parsed?.backend ?? null,
    },
  }
  const pathFail = outside.length > 0 || scan.files.length > 0
  // A null digest is an unreadable file (or an unexpected name), never a mismatch.
  const allDigests = [...digestCheck, ...imageFiles]
  const digestUnknown = allDigests.some((d) => d.got === null || d.want === null)
  const digestFail = allDigests.some((d) => d.got !== null && d.want !== null && d.got !== d.want)
  const invalid =
    ev?.outcome !== 'ok'
      ? `probe outcome ${data.outcome}`
      : !neg.ok
        ? 'negative control invalid'
        : tree.health
          ? tree.health
          : scan.errors.length
            ? `stray-onnx scan incomplete: ${scan.errors.join(', ')}`
            : ortResolved && !ortPatched
              ? 'onnxruntime resolved but the InferenceSession patch was never installed'
              : o.bridge === 'off' && digestUnknown
                ? 'a model file could not be hashed or has no Dockerfile digest'
                : null
  if (o.profile === 'r6') {
    // PASS only on hard evidence that the forced local chain missed the warmed root: an open
    // outside it, a digest mismatch, or a lookup of the model's own files outside it that
    // missed while no model session was created. A resolved fallback module alone is not
    // proof the fallback answered, so it ends INVALID and D-4 goes to the owner; so does a
    // pipeline that failed for an unobserved reason (SMI-7320 plan § Twin runner).
    const evidence =
      outside.length > 0
        ? `model opened outside the root: ${outside.join(',')}`
        : digestFail
          ? 'a model file digest mismatch'
          : !pipeline && missedOutside.length > 0
            ? `looked for the model outside the root and missed: ${missedOutside[0]}`
            : null
    const bPasses = pipeline && !pathFail && !digestFail && fallbackModules.length === 0
    if (invalid) verdict('R-6', 'INVALID', invalid)
    else if (evidence) verdict('R-6', 'PASS', `expected-failure-observed: ${evidence}`)
    // A truncated miss record could hide evidence: with no other evidence the row is INVALID,
    // never a FAIL or PASS read from an incomplete record.
    else if (missesDropped > 0)
      verdict('R-6', 'INVALID', `miss record truncated (${missesDropped} dropped)`)
    else if (fallbackModules.length > 0)
      verdict(
        'R-6',
        'INVALID',
        `fallback suspected, not proven (${fallbackModules[0]}); owner decides D-4`
      )
    else if (opens.model.length === 0) verdict('R-6', 'INVALID', 'zero model-file opens')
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
  // A resolved fallback FAILs (b) before the zero-opens check: it may answer without a model open.
  else if (o.bridge === 'off' && fallbackModules.length)
    verdict(row, 'FAIL', `the ruvector/onnx fallback resolved: ${fallbackModules[0]}`)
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
  else if (o.bridge === 'off' && !pipeline)
    verdict(row, 'FAIL', 'the Transformers pipeline did not load')
  else
    verdict(row, 'PASS', `${opens.model.length} model files under ${o.root}; embedder ${embedder}`)
  finish('embed', data)
}
