#!/usr/bin/env node
// s2-window.mjs -- SMI-7355 (owner decision W0-3): the text S2 asks the weight-region
// mutant for, built from tokens whose embedding rows the corruption window overwrites.
//
// Why: S2 corrupts 64 KiB at 20,000 KiB into onnx/model.onnx. That window lies inside the
// token-embedding table, so it changes only the rows of a few dozen tokens. `necessity-probe`
// uses none of them, so the mutant answered it identically and survived (plan § Wave 0
// Results, Q3). A text made of the overwritten tokens makes the corruption observable.
//
// Reads the UNMUTATED model and tokenizer, runs no inference, and refuses (ok:false) rather
// than guess when the table cannot be found or the window is not inside it.
//
// CLI (inside a container of the served image):
//   node s2-window.mjs --model <onnx/model.onnx> --tokenizer <tokenizer.json> --seek-kib N --count-kib M
// prints the JSON result; exit 0 when ok, 3 when not.
import { readFileSync } from 'node:fs'

import { isMainModule } from '../lib/is-main-module.mjs'

const TABLE = 'embeddings.word_embeddings.weight'
const BYTES_PER_FLOAT = 4
const MAX_WORDS = 6

function varint(n) {
  const out = []
  let v = n
  while (v > 127) {
    out.push((v & 127) | 128)
    v = Math.floor(v / 128)
  }
  out.push(v)
  return Buffer.from(out)
}

/**
 * @param {Buffer} model the unmutated onnx/model.onnx
 * @param {Record<string, number>} vocab tokenizer.json model.vocab (token -> id)
 * @param {{ seekBytes: number, countBytes: number, dim?: number }} window
 */
export function locateWindow(model, vocab, { seekBytes, countBytes, dim = 384 }) {
  const rows = Object.keys(vocab).length
  if (rows === 0) return { ok: false, reason: 'empty vocabulary' }
  const rowBytes = dim * BYTES_PER_FLOAT
  const tableBytes = rows * rowBytes
  // TensorProto.raw_data is field 9, length-delimited: tag 0x4a, then the byte length.
  const tag = Buffer.concat([Buffer.from([0x4a]), varint(tableBytes)])
  const name = Buffer.from(TABLE)
  let start = -1
  for (let at = model.indexOf(name); at >= 0; at = model.indexOf(name, at + 1)) {
    const t = model.indexOf(tag, at)
    if (t >= 0 && t - at < 256) {
      start = t + tag.length
      break
    }
  }
  if (start < 0) return { ok: false, reason: `no ${TABLE} raw_data of ${tableBytes} bytes found` }
  const end = start + tableBytes
  if (seekBytes < start || seekBytes + countBytes > end) {
    return {
      ok: false,
      reason: `window [${seekBytes}, ${seekBytes + countBytes}) is not inside the table [${start}, ${end})`,
    }
  }
  const firstRow = Math.floor((seekBytes - start) / rowBytes)
  const lastRow = Math.floor((seekBytes + countBytes - 1 - start) / rowBytes)
  const byId = new Map(Object.entries(vocab).map(([tok, id]) => [id, tok]))
  const words = []
  // Whole lowercase words only (no ## pieces, punctuation or [unused]), so the tokenizer maps
  // each back to exactly its own row. The window's edge rows are skipped: a partly
  // overwritten row may still answer correctly.
  for (let id = firstRow + 1; id < lastRow && words.length < MAX_WORDS; id += 1) {
    const w = byId.get(id)
    if (w && /^[a-z]{3,}$/.test(w)) words.push({ id, word: w })
  }
  if (words.length === 0)
    return { ok: false, reason: `no whole-word token in rows ${firstRow + 1}..${lastRow - 1}` }
  return {
    ok: true,
    tableStart: start,
    firstRow,
    lastRow,
    words,
    text: words.map((x) => x.word).join(' '),
  }
}

function main(argv) {
  const opt = {}
  for (let i = 2; i < argv.length; i += 2) opt[argv[i].replace(/^--/, '')] = argv[i + 1]
  const seek = Number(opt['seek-kib'])
  const count = Number(opt['count-kib'])
  if (
    !opt.model ||
    !opt.tokenizer ||
    !Number.isInteger(seek) ||
    !Number.isInteger(count) ||
    count <= 0
  ) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, reason: 'usage: --model --tokenizer --seek-kib N --count-kib M' })}\n`
    )
    return 3
  }
  let r
  try {
    const vocab = JSON.parse(readFileSync(opt.tokenizer, 'utf8')).model.vocab
    r = locateWindow(readFileSync(opt.model), vocab, {
      seekBytes: seek * 1024,
      countBytes: count * 1024,
    })
  } catch (e) {
    r = { ok: false, reason: `unreadable input: ${e instanceof Error ? e.message : String(e)}` }
  }
  process.stdout.write(`${JSON.stringify(r)}\n`)
  return r.ok ? 0 : 3
}

if (isMainModule(import.meta.url)) process.exit(main(process.argv))
