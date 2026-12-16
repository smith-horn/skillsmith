/**
 * SMI-7355 -- acceptance S2 scores a model mutant by its vectors, not its label.
 *
 * Fixtures (scripts/tests/fixtures/ruflo-s2/) are mcp-probe.mjs outputs recorded
 * 2026-12-16 from REAL servers with S2's plan (status, init, two generate texts):
 * the unmutated image (the control), S2's model-removed and weight-corrupted
 * images, and stub-server.mjs --mode altimpl (onnx label, divergent vectors).
 * baseline.json is recompute.mjs --where container for both texts; window.json
 * is s2-window.mjs on the unmutated model.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { scoreS2 } from '../ruflo-acceptance/s2-score.mjs'
import { locateWindow } from '../ruflo-acceptance/s2-window.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fx = (n: string) =>
  JSON.parse(readFileSync(path.join(here, 'fixtures', 'ruflo-s2', `${n}.json`), 'utf8'))
const CONTROL = fx('control')
const NOMODEL = fx('nomodel')
const CORRUPT = fx('corruptweights')
const ALTIMPL = fx('stub-altimpl')
const BASELINE = fx('baseline')
const WINDOW = fx('window')
const WT: string = WINDOW.text

// mcp-probe.mjs records the initialize reply too, with no label or params.
type Resp = {
  label?: string
  params?: { name: string; arguments: Record<string, unknown> }
  message: Record<string, unknown>
  parsed?: unknown
}
type Probe = { outcome: string; responses: Resp[] }
const clone = <T>(o: T): T => JSON.parse(JSON.stringify(o))
const score = (mutant: Probe, control: Probe = CONTROL) =>
  scoreS2({ mutant, control, baseline: BASELINE })
/** A copy of the control with the response for `text` replaced (or removed when `repl` is null). */
function withGen(base: Probe, text: string, repl: ((r: Resp) => Resp) | null): Probe {
  const p = clone(base)
  const i = p.responses.findIndex(
    (r) => r.params?.name === 'embeddings_generate' && r.params.arguments.text === text
  )
  if (i < 0) throw new Error(`no response for ${text}`)
  if (repl === null) p.responses.splice(i, 1)
  else p.responses[i] = repl(p.responses[i])
  return p
}
const vec = (v: unknown) => (r: Resp) => ({
  ...r,
  parsed: { ...(r.parsed as object), embedding: v },
})
const baseVec = (t: string): number[] => clone(BASELINE.vectors[t])

/** Today's rule (lib/seed.sh before SMI-7355): KILLED only on a non-onnx label or a failed probe. */
const labelOnly = (p: Probe) => {
  const st = p.responses.find((r) => r.label === 'bridge_status')?.parsed as {
    agentdb?: { embeddingBackend?: string }
  }
  return st?.agentdb?.embeddingBackend !== 'onnx' || p.outcome !== 'ok' ? 'KILLED' : 'SURVIVED'
}

describe('the recorded runs: today S2 kills none; the new scorer kills all three mutants', () => {
  it('the label-only rule lets every mutant survive (the defect, SMI-7355)', () => {
    expect([NOMODEL, CORRUPT, ALTIMPL].map(labelOnly)).toEqual(['SURVIVED', 'SURVIVED', 'SURVIVED'])
  })
  it('the control (unmutated image) survives: both texts identical to the baseline', () => {
    const r = score(CONTROL)
    expect(r.verdict).toBe('SURVIVED')
    expect(r.perText.map((t) => [t.text, t.maxAbsDiff])).toEqual([
      ['necessity-probe', 0],
      [WT, 0],
    ])
  })
  it('W2-a: the stub mutant (onnx label, divergent vectors) is KILLED by divergence', () => {
    const r = score(ALTIMPL)
    expect(r.label).toBe('onnx')
    expect(r.verdict).toBe('KILLED')
    expect(r.reason).toContain('diverged')
  })
  it('the model-removed image (D-12) is KILLED by divergence', () => {
    expect(score(NOMODEL).verdict).toBe('KILLED')
  })
  it('the weight-corrupted image is KILLED only through the window text, by its malformed vector and the passing control', () => {
    const r = score(CORRUPT)
    expect(r.verdict).toBe('KILLED')
    const byText = Object.fromEntries(r.perText.map((t) => [t.text, t.outcome]))
    expect(byText).toEqual({ 'necessity-probe': 'SURVIVED', [WT]: 'KILLED' })
  })
})

describe('W2-c (R-1): failures that say nothing about the model are never a kill', () => {
  it('status answered, generate timed out (no response for a text): NEVER_ANSWERED', () => {
    expect(score(withGen(CONTROL, WT, null)).verdict).toBe('NEVER_ANSWERED')
  })
  it('generate returned a JSON-RPC error: NEVER_ANSWERED', () => {
    const err = withGen(CONTROL, WT, (r) => ({
      ...r,
      message: { error: { code: -32000, message: 'x' } },
      parsed: null,
    }))
    expect(score(err).verdict).toBe('NEVER_ANSWERED')
  })
  it('the aggregate probe failed after valid in-tolerance vectors: SURVIVED, not KILLED', () => {
    const p = clone(CONTROL)
    p.outcome = 'timeout'
    expect(score(p).verdict).toBe('SURVIVED')
  })
  it('success:false: NEVER_ANSWERED', () => {
    expect(score(withGen(CONTROL, WT, (r) => ({ ...r, parsed: { success: false } }))).verdict).toBe(
      'NEVER_ANSWERED'
    )
  })
  it('memory_bridge_status never answered (M-12): NEVER_ANSWERED', () => {
    const p = clone(CONTROL)
    p.responses = p.responses.filter((r) => r.label !== 'bridge_status')
    expect(score(p).verdict).toBe('NEVER_ANSWERED')
  })
})

describe('W2-e (W0-2): a malformed vector kills only with a passing paired control', () => {
  const nanCtrl = withGen(CONTROL, WT, vec(new Array(384).fill(null)))
  it('with the control passing on that text: KILLED (the recorded corrupt run)', () => {
    expect(score(CORRUPT, CONTROL).verdict).toBe('KILLED')
  })
  it('with the control ALSO malformed on that text: NEVER_ANSWERED', () => {
    expect(score(CORRUPT, nanCtrl).verdict).toBe('NEVER_ANSWERED')
  })
  it('with the control off the baseline on that text (accepted but beyond tolerance): NEVER_ANSWERED', () => {
    const offCtrl = withGen(CONTROL, WT, vec(baseVec(WT).map((x, i) => (i === 0 ? x + 0.1 : x))))
    expect(score(CORRUPT, offCtrl).verdict).toBe('NEVER_ANSWERED')
  })
  it('with no control response for that text: NEVER_ANSWERED', () => {
    expect(score(CORRUPT, withGen(CONTROL, WT, null)).verdict).toBe('NEVER_ANSWERED')
  })
})

describe('W2-d (R-4): the shared comparator decides what is malformed', () => {
  const bad: Array<[string, unknown]> = [
    ['385 values', [...baseVec(WT), 0]],
    ['short', baseVec(WT).slice(1)],
    ['number strings', baseVec(WT).map(String)],
    ['nulls', new Array(384).fill(null)],
    ['not an array', 'x'],
  ]
  for (const [name, v] of bad) {
    it(`${name}: KILLED with a passing control, NEVER_ANSWERED without one`, () => {
      const mutant = withGen(CONTROL, WT, vec(v))
      expect(score(mutant, CONTROL).verdict).toBe('KILLED')
      expect(score(mutant, withGen(CONTROL, WT, null)).verdict).toBe('NEVER_ANSWERED')
    })
  }
})

describe('labels and the tolerance (W0-4: 1e-5, as literals)', () => {
  const status = (label: unknown) => (p: Probe) => {
    const q = clone(p)
    const r = q.responses.find((x) => x.label === 'bridge_status') as Resp
    r.parsed = {
      ...(r.parsed as object),
      agentdb: { ...(r.parsed as { agentdb: object }).agentdb, embeddingBackend: label },
    }
    return q
  }
  it('a well-formed non-onnx label kills, even with perfect vectors', () => {
    expect(score(status('mock')(CONTROL)).verdict).toBe('KILLED')
  })
  it('a malformed label (not a string) never kills; with perfect vectors it is NEVER_ANSWERED', () => {
    expect(score(status(7)(CONTROL)).verdict).toBe('NEVER_ANSWERED')
  })
  // PR 3379 gate: a failed status reply's label is not evidence. Each carries `mock`, which
  // would kill if it were read (control: the 'mock' test above).
  it('a status reply with success:false is NEVER_ANSWERED, even carrying a non-onnx label', () => {
    const p = status('mock')(CONTROL)
    const r = p.responses.find((x) => x.label === 'bridge_status') as Resp
    r.parsed = { ...(r.parsed as object), success: false }
    expect(score(p).verdict).toBe('NEVER_ANSWERED')
  })
  it('a status reply that is a JSON-RPC error is NEVER_ANSWERED, even with a parsed non-onnx label', () => {
    const p = status('mock')(CONTROL)
    const r = p.responses.find((x) => x.label === 'bridge_status') as Resp
    r.message = { ...r.message, error: { code: -32000, message: 'x' } }
    expect(score(p).verdict).toBe('NEVER_ANSWERED')
  })
  it('a status reply flagged isError is NEVER_ANSWERED, even with a non-onnx label', () => {
    const p = status('mock')(CONTROL)
    const r = p.responses.find((x) => x.label === 'bridge_status') as Resp
    r.message = { ...r.message, result: { ...(r.message.result as object), isError: true } }
    expect(score(p).verdict).toBe('NEVER_ANSWERED')
  })
  const shift = (d: number) =>
    withGen(CONTROL, WT, vec(baseVec(WT).map((x, i) => (i === 5 ? x + d : x))))
  it('0.9e-5 off survives; 1.1e-5 off is KILLED', () => {
    expect(score(shift(0.9e-5)).verdict).toBe('SURVIVED')
    expect(score(shift(1.1e-5)).verdict).toBe('KILLED')
  })
  it('a text the baseline lacks is never a kill', () => {
    const b = clone(BASELINE)
    delete b.vectors[WT]
    expect(
      scoreS2({ mutant: NOMODEL, control: CONTROL, baseline: b }).perText.find(
        (t: { text: string }) => t.text === WT
      ).outcome
    ).toBe('NEVER_ANSWERED')
  })
})

describe('s2-window: the text is built from rows the corruption window overwrites', () => {
  // A synthetic model: filler, the table name, the raw_data tag, then the table itself.
  const DIM = 4
  const vocab: Record<string, number> = {}
  const words = [
    '[pad]',
    'alpha',
    'beta',
    'gamma',
    'delta',
    'epsilon',
    'zeta',
    '##eta',
    'theta',
    'iota',
    'kappa',
    'lam',
    'mu',
  ]
  words.forEach((w, i) => (vocab[w] = i))
  const tableBytes = words.length * DIM * 4 // 208: a two-byte varint, like the real table's length
  const varint = (n: number) => {
    const out: number[] = []
    for (let v = n; ; v = Math.floor(v / 128)) {
      if (v < 128) return Buffer.from([...out, v])
      out.push((v & 127) | 128)
    }
  }
  // The TensorProto as ONNX serialises it: name (field 8), data_type (field 2, varint),
  // then raw_data (field 9, tag 0x4a, varint length).
  const NAME = Buffer.from('embeddings.word_embeddings.weight')
  const nameField = Buffer.concat([Buffer.from([0x42]), varint(NAME.length), NAME])
  const dataType = Buffer.from([0x10, 0x01])
  const rawTag = Buffer.concat([Buffer.from([0x4a]), varint(tableBytes)])
  const prefix = Buffer.concat([Buffer.alloc(100), nameField, dataType, rawTag])
  const model = Buffer.concat([prefix, Buffer.alloc(tableBytes), Buffer.alloc(50)])
  const start = prefix.length
  const row = DIM * 4
  it('a decoy raw_data tag inside another field after the name is skipped, not taken (PR 3379 gate)', () => {
    // doc_string (field 13, tag 0x6a) whose payload is exactly a raw_data tag and length:
    // a byte search for the tag would start the table 2 bytes into this field.
    const decoyPayload = Buffer.concat([rawTag, Buffer.alloc(6)])
    const decoy = Buffer.concat([Buffer.from([0x6a]), varint(decoyPayload.length), decoyPayload])
    const pre = Buffer.concat([Buffer.alloc(100), nameField, decoy, dataType, rawTag])
    const m = Buffer.concat([pre, Buffer.alloc(tableBytes), Buffer.alloc(50)])
    const r = locateWindow(m, vocab, {
      seekBytes: pre.length + 2 * row,
      countBytes: 8 * row,
      dim: DIM,
    })
    expect(r.ok).toBe(true)
    expect(r.tableStart).toBe(pre.length)
    expect([r.firstRow, r.lastRow]).toEqual([2, 9])
  })
  it('two name fields for the table are refused, not resolved to either', () => {
    const m = Buffer.concat([nameField, prefix, Buffer.alloc(tableBytes)])
    expect(
      locateWindow(m, vocab, { seekBytes: start + 2 * row, countBytes: 8 * row, dim: DIM }).reason
    ).toContain('expected one')
  })
  it('a window over rows 2..9 yields whole words from rows 3..8 (edge rows skipped, ## pieces skipped)', () => {
    const r = locateWindow(model, vocab, {
      seekBytes: start + 2 * row,
      countBytes: 8 * row,
      dim: DIM,
    })
    expect(r.ok).toBe(true)
    expect([r.firstRow, r.lastRow]).toEqual([2, 9])
    expect(r.words.map((w: { id: number }) => w.id)).toEqual([3, 4, 5, 6, 8])
    expect(r.text).toBe('gamma delta epsilon zeta theta')
  })
  // Both windows are wide enough to cover whole-word rows, so without the bounds check they
  // WOULD return a text: the refusal below has to come from the bounds check (red-test W2m).
  it('a window that starts before the table is refused by the bounds check, not guessed', () => {
    const r = locateWindow(model, vocab, {
      seekBytes: start - 2 * row,
      countBytes: 8 * row,
      dim: DIM,
    })
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('not inside the table')
  })
  it('a window that runs past the table is refused by the bounds check', () => {
    const r = locateWindow(model, vocab, {
      seekBytes: start + 9 * row,
      countBytes: 8 * row,
      dim: DIM,
    })
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('not inside the table')
  })
  it('a model without the table is refused', () => {
    expect(
      locateWindow(Buffer.alloc(500), vocab, { seekBytes: 10, countBytes: 10, dim: DIM }).ok
    ).toBe(false)
  })
  it('the recorded run on the real model found the window inside the table, with whole words', () => {
    expect(WINDOW.ok).toBe(true)
    expect(WINDOW.firstRow).toBeLessThan(WINDOW.lastRow)
    for (const w of WINDOW.words) {
      expect(w.id).toBeGreaterThan(WINDOW.firstRow)
      expect(w.id).toBeLessThan(WINDOW.lastRow)
    }
  })
})
