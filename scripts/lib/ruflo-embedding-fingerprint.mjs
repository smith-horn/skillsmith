/**
 * ruflo-embedding-fingerprint.mjs -- SMI-7349: judge the embedding VECTOR, not the label.
 *
 * WHY. At @claude-flow/cli@3.84.0 a fallback embedder can answer under an `onnx`
 * label (SMI-7320 D-12, ruvnet/ruflo#5412), and a corrupted model can answer
 * with 384 NaNs under the same label (plan § Wave 0 Results, Q3). Both read
 * healthy to bridgeVerdict(), which reads labels only. This module compares
 * the vector `embeddings_generate` returns for FINGERPRINT_TEXT against a
 * committed reference computed independently from the manifested model files.
 *
 * Verdicts (embeddingVerdict):
 *   healthy              label healthy AND vector within TOLERANCE of the reference
 *   degraded-embeddings  label healthy, vector accepted, but beyond TOLERANCE
 *   reference-stale      the committed reference does not match the repo's pin
 *                        (CLI, Transformers, model digests), so no comparison is
 *                        attributable; checked BEFORE any vector comparison
 *   vector-invalid       no usable vector: missing reply, success:false, or a
 *                        vector compareVectors() rejects. Never healthy.
 * A non-healthy label verdict (degraded, not-evaluated, malformed, ...) is
 * returned unchanged: the vector cannot rescue it.
 *
 * Measured basis (plan § Wave 0 Results, image d7d93b85): the served vector is
 * byte-identical to the container recompute; a different Transformers version
 * drifts <= 1.3e-7; the nearest fallback is 0.199 away. TOLERANCE = 1e-5 (W0-4).
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { bridgeVerdict } from './ruflo-bridge-verdict.mjs'

export const FINGERPRINT_TEXT = 'skillsmith ruflo bridge fingerprint'
export const TOLERANCE = 1e-5
export const MODEL_FILES = Object.freeze([
  'onnx/model.onnx',
  'config.json',
  'tokenizer.json',
  'tokenizer_config.json',
])
export const EMBEDDING_VERDICTS = Object.freeze([
  'healthy',
  'degraded-embeddings',
  'reference-stale',
  'vector-invalid',
])
// No exit-code table here: this module has no CLI. Its one caller, the bridge
// probe, records every verdict in its state file and exits 0 for all of them
// (2 only for `unreadable`), as ruflo-bridge-probe.mjs's header states.

/**
 * The one strict vector check, shared by the bridge verdict and acceptance S2
 * (plan R-4). Accepts only a plain array of exactly `dimension` finite numbers.
 * It never trims, pads or coerces: a 385-value vector is rejected, not cut to
 * 384; `"0.1"` is rejected, not parsed; NaN (JSON `null`) is rejected.
 */
export function checkVector(v, dimension) {
  if (!Number.isInteger(dimension) || dimension <= 0)
    return { ok: false, reason: `dimension ${dimension} is not a positive integer` }
  if (!Array.isArray(v))
    return { ok: false, reason: `vector is ${v === null ? 'null' : typeof v}, not an array` }
  if (v.length !== dimension)
    return { ok: false, reason: `vector has ${v.length} values, expected exactly ${dimension}` }
  for (let i = 0; i < v.length; i += 1) {
    const x = v[i]
    if (typeof x !== 'number' || !Number.isFinite(x)) {
      return {
        ok: false,
        reason: `vector[${i}] is ${x === null ? 'null (NaN in JSON)' : JSON.stringify(x)}, not a finite number`,
      }
    }
  }
  return { ok: true }
}

/** Both vectors checked, then max |a[i]-b[i]|. `{ok:false}` when either is rejected or the result is not finite. */
export function compareVectors(got, ref, dimension) {
  const g = checkVector(got, dimension)
  if (!g.ok) return { ok: false, reason: `served ${g.reason}` }
  const r = checkVector(ref, dimension)
  if (!r.ok) return { ok: false, reason: `reference ${r.reason}` }
  let m = 0
  for (let i = 0; i < dimension; i += 1) m = Math.max(m, Math.abs(got[i] - ref[i]))
  if (!Number.isFinite(m)) return { ok: false, reason: `maxAbsDiff is ${m}` }
  return { ok: true, maxAbsDiff: m }
}

/**
 * The pin the image is built to, read from the three places the repo records it:
 *   CLI          scripts/mcp-ruflo-launcher.sh   RUFLO_CLI_PIN=<v> (exactly one line)
 *   Transformers scripts/ruflo-seed/package-lock.json  node_modules/@huggingface/transformers
 *   model files  Dockerfile  `verify "<file>" <sha256>` (exactly one per MODEL_FILES entry)
 */
export function readManifestedPin(repoRoot, readFile = (p) => readFileSync(p, 'utf8')) {
  try {
    const launcher = readFile(path.join(repoRoot, 'scripts', 'mcp-ruflo-launcher.sh'))
    const cli = [...launcher.matchAll(/^RUFLO_CLI_PIN=([0-9][0-9A-Za-z.+-]*)$/gm)].map((m) => m[1])
    if (cli.length !== 1)
      return {
        ok: false,
        reason: `expected one RUFLO_CLI_PIN line in the launcher, found ${cli.length}`,
      }
    const lock = JSON.parse(
      readFile(path.join(repoRoot, 'scripts', 'ruflo-seed', 'package-lock.json'))
    )
    const tv = lock?.packages?.['node_modules/@huggingface/transformers']?.version
    if (typeof tv !== 'string' || tv === '')
      return {
        ok: false,
        reason: 'no @huggingface/transformers version in scripts/ruflo-seed/package-lock.json',
      }
    const dockerfile = readFile(path.join(repoRoot, 'Dockerfile'))
    // One fixed pattern for every `verify "<file>" <sha256>` line, then an exact
    // name comparison: no regex is built from a file name (CodeQL, PR 3377).
    const verifies = [...dockerfile.matchAll(/verify\s+"([^"]+)"\s+([0-9a-f]{64})\b/g)]
    const modelDigests = {}
    for (const f of MODEL_FILES) {
      const found = verifies.filter((m) => m[1] === f).map((m) => m[2])
      if (found.length !== 1)
        return {
          ok: false,
          reason: `expected one Dockerfile verify line for ${f}, found ${found.length}`,
        }
      modelDigests[f] = found[0]
    }
    return { ok: true, pin: { cliVersion: cli[0], transformersVersion: tv, modelDigests } }
  } catch (e) {
    return {
      ok: false,
      reason: `could not read the pin: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

/** Why `fingerprint` cannot be compared under `pin`, or null when it can. */
function staleness(fingerprint, pinResult) {
  if (!pinResult || pinResult.ok !== true)
    return `the repo pin could not be read (${pinResult?.reason ?? 'no pin'})`
  if (fingerprint === null || typeof fingerprint !== 'object')
    return 'the committed reference fingerprint is missing or not an object'
  const pin = pinResult.pin
  if (fingerprint.cliVersion !== pin.cliVersion)
    return `reference built for @claude-flow/cli ${JSON.stringify(fingerprint.cliVersion)}, pin is ${pin.cliVersion}`
  if (fingerprint.transformersVersion !== pin.transformersVersion)
    return `reference built with Transformers ${JSON.stringify(fingerprint.transformersVersion)}, pin is ${pin.transformersVersion}`
  for (const f of MODEL_FILES) {
    if (fingerprint.modelDigests?.[f] !== pin.modelDigests[f])
      return `reference ${f} digest does not match the Dockerfile's`
  }
  if (fingerprint.text !== FINGERPRINT_TEXT)
    return `reference text ${JSON.stringify(fingerprint.text)} is not the probe's ${JSON.stringify(FINGERPRINT_TEXT)}`
  if (fingerprint.normalize !== true) return 'reference was not computed with normalize: true'
  const r = checkVector(fingerprint.vector, fingerprint.dimension)
  if (!r.ok) return `reference vector unusable: ${r.reason}`
  return null
}

/** The vector half alone, for an `embeddings_generate` reply (parsed content[0].text). */
export function fingerprintVerdict({ reply, fingerprint, pin }) {
  const stale = staleness(fingerprint, pin)
  if (stale)
    return {
      verdict: 'reference-stale',
      reason: `${stale}; regenerate the reference (scripts/ruflo-acceptance/make-embedding-fingerprint.mjs)`,
    }
  if (reply === null || typeof reply !== 'object')
    return { verdict: 'vector-invalid', reason: 'no embeddings_generate reply' }
  if (reply.success !== true)
    return {
      verdict: 'vector-invalid',
      reason: `embeddings_generate did not succeed: ${JSON.stringify(reply.error ?? null)}`,
    }
  const label = reply.metadata?.embeddingBackend
  const c = compareVectors(reply.embedding, fingerprint.vector, fingerprint.dimension)
  if (!c.ok)
    return {
      verdict: 'vector-invalid',
      reason: `${c.reason} (reply labelled ${JSON.stringify(label)})`,
    }
  if (c.maxAbsDiff > TOLERANCE) {
    return {
      verdict: 'degraded-embeddings',
      maxAbsDiff: c.maxAbsDiff,
      reason: `the vector for the fingerprint text is ${c.maxAbsDiff} from the reference (tolerance ${TOLERANCE}) while labelled ${JSON.stringify(label)}: not the manifested model`,
    }
  }
  return {
    verdict: 'healthy',
    maxAbsDiff: c.maxAbsDiff,
    reason: `vector within ${TOLERANCE} of the reference (maxAbsDiff ${c.maxAbsDiff})`,
  }
}

/**
 * The session-start verdict: the label check (bridgeVerdict) first, then the vector.
 * A non-healthy label verdict is returned as-is; the vector decides only when the
 * label says healthy, because that is exactly the claim D-12 makes falsely.
 */
export function embeddingVerdict({ status, reply, fingerprint, pin }) {
  const label = bridgeVerdict(status)
  if (label.verdict !== 'healthy') return { ...label, vector: null }
  const vector = fingerprintVerdict({ reply, fingerprint, pin })
  if (vector.verdict === 'healthy') {
    return { ...label, reason: `${label.reason}; ${vector.reason}`, vector }
  }
  return { ...label, verdict: vector.verdict, reason: vector.reason, vector }
}

/** The committed reference, or null when it cannot be read as JSON. */
export function loadFingerprint(file, readFile = (p) => readFileSync(p, 'utf8')) {
  try {
    return JSON.parse(readFile(file))
  } catch {
    return null
  }
}

export const FINGERPRINT_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'ruflo-embedding-fingerprint.json'
)
