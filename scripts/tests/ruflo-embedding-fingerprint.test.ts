/**
 * SMI-7349 -- the bridge verdict must judge the vector, not the `onnx` label.
 *
 * Fixtures (scripts/tests/fixtures/ruflo-embedding/) are verbatim replies from
 * the served 3.84.0 image and two mutants of it, captured 2026-12-15 (plan
 * § Wave 0 Results). Each holds the memory_bridge_status payload and the
 * embeddings_generate reply from one server session.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { isKnownVerdict } from '../../packages/doc-retrieval-mcp/src/retrieval-log/ruflo-bridge-state.entry.js'
import { bridgeVerdict } from '../lib/ruflo-bridge-verdict.mjs'
import {
  checkVector,
  compareVectors,
  EMBEDDING_VERDICTS,
  embeddingVerdict,
  FINGERPRINT_FILE,
  FINGERPRINT_TEXT,
  fingerprintVerdict,
  loadFingerprint,
  readManifestedPin,
  TOLERANCE,
} from '../lib/ruflo-embedding-fingerprint.mjs'
import { buildFingerprint } from '../ruflo-acceptance/make-embedding-fingerprint.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(here, '..', '..')
const FIXTURES = path.join(here, 'fixtures', 'ruflo-embedding')
const load = (name: string) => JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8'))
const D12 = load('d12-model-removed-2026-12-15T22-45-56Z.json')
const HEALTHY = load('healthy-2026-12-15T21-56-08Z.json')
const NAN = load('nan-weight-region-2026-12-15T22-01-00Z.json')
const LABEL_DEGRADED = JSON.parse(
  readFileSync(
    path.join(here, 'fixtures', 'ruflo-bridge-status', 'degraded-2026-09-18T21-16-11Z.json'),
    'utf8'
  )
)
/** The committed reference's shape (scripts/lib/ruflo-embedding-fingerprint.json). */
interface Fingerprint {
  _provenance: { image: string; tool: string; generated: string; note: string }
  cliVersion: string
  transformersVersion: string
  modelDigests: Record<string, string>
  text: string
  normalize: boolean
  dimension: number
  vector: number[]
}
const FP = loadFingerprint(FINGERPRINT_FILE) as Fingerprint
const PIN = readManifestedPin(REPO)
const clone = <T>(o: T): T => JSON.parse(JSON.stringify(o))
const withVector = (vec: unknown) => ({ ...clone(HEALTHY.generate), embedding: vec })
const verdictOf = (reply: unknown, fingerprint = FP, pin = PIN) =>
  embeddingVerdict({ status: HEALTHY.status, reply, fingerprint, pin }).verdict

describe('SMI-7349 D-12: the label-only verdict (the defect)', () => {
  it('calls the model-removed reply healthy, because every label still says onnx', () => {
    // This pins the defect the fix exists for: bridgeVerdict reads labels only,
    // and D-12's fallback keeps them at `onnx`. bridgeVerdict stays label-only by
    // owner decision (twin V-2); the session-start probe uses embeddingVerdict.
    expect(D12.status.agentdb.embeddingBackend).toBe('onnx')
    expect(D12.generate.metadata.embeddingBackend).toBe('onnx')
    expect(bridgeVerdict(D12.status).verdict).toBe('healthy')
  })
})

describe('W1-a/W1-b: embeddingVerdict on measured replies', () => {
  it('the committed reference matches the repo pin, so the comparison is attributable', () => {
    // A pin bump that skips make-embedding-fingerprint.mjs fails here in CI.
    expect(PIN.ok).toBe(true)
    expect(FP.cliVersion).toBe(PIN.pin.cliVersion)
    expect(FP.transformersVersion).toBe(PIN.pin.transformersVersion)
    expect(FP.modelDigests).toEqual(PIN.pin.modelDigests)
    expect(FP.text).toBe(FINGERPRINT_TEXT)
  })

  it('D-12 (model removed, labelled onnx) is degraded-embeddings, not healthy', () => {
    const r = embeddingVerdict({
      status: D12.status,
      reply: D12.generate,
      fingerprint: FP,
      pin: PIN,
    })
    expect(r.verdict).toBe('degraded-embeddings')
    expect(r.vector.maxAbsDiff).toBeGreaterThan(TOLERANCE)
  })

  it('the unmutated image is healthy, and its vector equals the reference', () => {
    const r = embeddingVerdict({
      status: HEALTHY.status,
      reply: HEALTHY.generate,
      fingerprint: FP,
      pin: PIN,
    })
    expect(r.verdict).toBe('healthy')
    expect(r.vector.maxAbsDiff).toBe(0)
  })

  it('the corrupted-weights reply (success, onnx, 384 nulls) is vector-invalid, never healthy', () => {
    expect(NAN.generate.success).toBe(true)
    expect(NAN.generate.metadata.embeddingBackend).toBe('onnx')
    expect(
      embeddingVerdict({ status: NAN.status, reply: NAN.generate, fingerprint: FP, pin: PIN })
        .verdict
    ).toBe('vector-invalid')
  })

  it('a non-healthy label verdict is returned unchanged; a good vector cannot rescue it', () => {
    const r = embeddingVerdict({
      status: LABEL_DEGRADED,
      reply: HEALTHY.generate,
      fingerprint: FP,
      pin: PIN,
    })
    expect(r.verdict).toBe(bridgeVerdict(LABEL_DEGRADED).verdict)
    expect(r.verdict).not.toBe('healthy')
  })
})

describe('the tolerance is the boundary (W0-4: 1e-5)', () => {
  // Literals, not TOLERANCE: a test computed from the constant moves with it, so it
  // could never notice the owner's decided value changing (red-test M4 found this).
  const shifted = (d: number) => FP.vector.map((x: number, i: number) => (i === 7 ? x + d : x))
  it('measured cross-library drift (1.3e-7) and 0.9e-5 are healthy', () => {
    expect(verdictOf(withVector(shifted(1.3e-7)))).toBe('healthy')
    expect(verdictOf(withVector(shifted(0.9e-5)))).toBe('healthy')
  })
  it('1.1e-5 either way, and the nearest measured fallback (0.199), are degraded', () => {
    expect(verdictOf(withVector(shifted(1.1e-5)))).toBe('degraded-embeddings')
    expect(verdictOf(withVector(shifted(-1.1e-5)))).toBe('degraded-embeddings')
    expect(verdictOf(withVector(shifted(0.199)))).toBe('degraded-embeddings')
  })
})

describe('W1-c: no usable vector is a third outcome, never healthy', () => {
  const good = (): number[] => clone(FP.vector)
  const cases: Array<[string, unknown]> = [
    ['missing reply', null],
    ['success false', { ...clone(HEALTHY.generate), success: false, error: 'x' }],
    ['no embedding field', withVector(undefined)],
    ['null vector', withVector(null)],
    ['a string', withVector('0.1,0.2')],
    ['short (383)', withVector(good().slice(0, 383))],
    [
      '385 values: the reference plus one (a trimming comparator would pass it)',
      withVector([...good(), 0]),
    ],
    ['a NaN', withVector(good().map((x, i) => (i === 3 ? Number.NaN : x)))],
    ['an Infinity', withVector(good().map((x, i) => (i === 3 ? Number.POSITIVE_INFINITY : x)))],
    ['number strings', withVector(good().map((x) => String(x)))],
    ['a typed array', withVector(Float32Array.from(good()))],
  ]
  for (const [name, reply] of cases) {
    it(name, () => {
      expect(verdictOf(reply)).toBe('vector-invalid')
    })
  }
})

describe('W1-d (R-3): a reference that does not match the pin is reference-stale, checked first', () => {
  const stale = (mut: (f: Fingerprint) => void) => {
    const f = clone(FP)
    mut(f)
    return f
  }
  const unreadablePin = { ok: false, reason: 'test' } as unknown as typeof PIN
  const cases: Array<[string, Fingerprint | null, typeof PIN]> = [
    ['CLI version', stale((f) => (f.cliVersion = '3.84.1')), PIN],
    ['Transformers version', stale((f) => (f.transformersVersion = '4.3.3')), PIN],
    ['model digest', stale((f) => (f.modelDigests['onnx/model.onnx'] = '0'.repeat(64))), PIN],
    ['text', stale((f) => (f.text = 'something else')), PIN],
    ['normalize', stale((f) => (f.normalize = false)), PIN],
    ['reference vector unusable', stale((f) => (f.vector = f.vector.slice(1))), PIN],
    ['no reference', null, PIN],
    ['pin unreadable', FP, unreadablePin],
  ]
  for (const [name, fingerprint, pin] of cases) {
    it(`${name}: even a D-12 reply reads reference-stale, not degraded`, () => {
      expect(
        embeddingVerdict({ status: D12.status, reply: D12.generate, fingerprint, pin }).verdict
      ).toBe('reference-stale')
    })
  }
})

describe('the comparator itself (shared with acceptance S2, R-4)', () => {
  it('accepts exactly a plain array of the dimension, all finite numbers', () => {
    expect(checkVector([0, 1.5, -2], 3).ok).toBe(true)
    expect(checkVector([0, 1.5], 3).ok).toBe(false)
    expect(checkVector([0, 1.5, -2, 4], 3).ok).toBe(false)
    expect(checkVector([0, null, -2], 3).ok).toBe(false)
    expect(checkVector([0, '1', -2], 3).ok).toBe(false)
    expect(checkVector([0, 1, 2], 0).ok).toBe(false)
  })
  it('reports the maximum absolute coordinate difference', () => {
    expect(compareVectors([0, 1, 2], [0, 1.25, 1.5], 3)).toEqual({ ok: true, maxAbsDiff: 0.5 })
    expect(compareVectors([0, 1, 2], [0, 1, 2], 3)).toEqual({ ok: true, maxAbsDiff: 0 })
  })
})

describe('readManifestedPin reads the three pins, and refuses an ambiguous repo', () => {
  const real = (p: string) => readFileSync(p, 'utf8')
  it('reads the live repo', () => {
    expect(PIN.ok).toBe(true)
    expect(Object.keys(PIN.pin.modelDigests).sort()).toEqual([
      'config.json',
      'onnx/model.onnx',
      'tokenizer.json',
      'tokenizer_config.json',
    ])
  })
  it('two RUFLO_CLI_PIN lines are refused, not resolved to either', () => {
    const r = readManifestedPin(REPO, (p: string) =>
      p.endsWith('mcp-ruflo-launcher.sh') ? `${real(p)}\nRUFLO_CLI_PIN=9.9.9\n` : real(p)
    )
    expect(r.ok).toBe(false)
  })
  it('two Dockerfile verify lines for one file (two different digests) are refused, not resolved to either', () => {
    const r = readManifestedPin(REPO, (p: string) =>
      p.endsWith('Dockerfile')
        ? `${real(p)}\n    && verify "onnx/model.onnx" ${'a'.repeat(64)} \\\n`
        : real(p)
    )
    expect(r.ok).toBe(false)
  })
  it('a missing Dockerfile verify line is refused', () => {
    const r = readManifestedPin(REPO, (p: string) =>
      p.endsWith('Dockerfile')
        ? real(p).replace(/verify "tokenizer\.json"/g, 'verify "other.json"')
        : real(p)
    )
    expect(r.ok).toBe(false)
  })
})

describe('make-embedding-fingerprint refuses anything not attributable to the pin', () => {
  const digests = Object.fromEntries(
    Object.entries(PIN.pin.modelDigests).map(([f, d]) => [
      f,
      { expected: d, actual: d, match: true },
    ])
  )
  const recompute = {
    where: 'container',
    digestsOk: true,
    transformersVersion: PIN.pin.transformersVersion,
    digests,
    vectors: { [FINGERPRINT_TEXT]: FP.vector },
  }
  const args = {
    recompute,
    image: FP._provenance.image,
    cliVersion: PIN.pin.cliVersion,
    pin: PIN,
    date: 'd',
  }
  it('builds from a matching container recompute, and the result passes the probe', () => {
    const r = buildFingerprint(args)
    expect(r.ok).toBe(true)
    expect(
      fingerprintVerdict({ reply: HEALTHY.generate, fingerprint: r.fingerprint, pin: PIN }).verdict
    ).toBe('healthy')
  })
  const refusals: Array<[string, Parameters<typeof buildFingerprint>[0]]> = [
    ['a host recompute', { ...args, recompute: { ...recompute, where: 'host' } }],
    ['unverified digests', { ...args, recompute: { ...recompute, digestsOk: false } }],
    ['a different CLI', { ...args, cliVersion: '3.84.1' }],
    [
      'a different Transformers',
      { ...args, recompute: { ...recompute, transformersVersion: '4.3.3' } },
    ],
    [
      'a different model',
      {
        ...args,
        recompute: {
          ...recompute,
          digests: { ...digests, 'onnx/model.onnx': { expected: 'x', actual: 'x', match: true } },
        },
      },
    ],
    [
      'a short vector',
      { ...args, recompute: { ...recompute, vectors: { [FINGERPRINT_TEXT]: FP.vector.slice(1) } } },
    ],
    ['a malformed image ID', { ...args, image: 'sha256:abc' }],
  ]
  for (const [name, a] of refusals) {
    it(`refuses ${name}`, () => {
      expect(buildFingerprint(a).ok).toBe(false)
    })
  }
})

describe('consumers of the new verdicts (owner decision: twin V-2 stays label-only)', () => {
  it('every verdict embeddingVerdict can return is a known verdict to the state module and banner', () => {
    for (const v of EMBEDDING_VERDICTS) expect(isKnownVerdict(v), v).toBe(true)
    expect(isKnownVerdict('not-a-verdict')).toBe(false) // control: the check can say no
  })
  it('bridgeVerdict never returns an embedding verdict, so twin-judges.mjs needs no new branch', () => {
    for (const f of [D12, HEALTHY, NAN]) {
      expect(['degraded-embeddings', 'reference-stale', 'vector-invalid']).not.toContain(
        bridgeVerdict(f.status).verdict
      )
    }
  })
})
