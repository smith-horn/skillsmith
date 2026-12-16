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

/** Read a protobuf varint at `pos`: { value, next } or null when it runs off the buffer or past 8 bytes. */
function readVarint(buf, pos) {
  let value = 0
  let mul = 1
  for (let i = pos; i < buf.length && i < pos + 8; i += 1) {
    value += (buf[i] & 127) * mul
    if ((buf[i] & 128) === 0) return { value, next: i + 1 }
    mul *= 128
  }
  return null
}

/**
 * Walk a TensorProto's fields from `pos` (just after its name field) until field 9
 * (raw_data). Each field is skipped by its wire type: 0 varint, 1 fixed64, 2 length-
 * delimited, 5 fixed32. Returns { start, length } or null on anything malformed, on
 * another name field (the next tensor), or after MAX_FIELDS fields.
 */
const MAX_FIELDS = 16
function rawDataAfter(buf, pos) {
  let p = pos
  for (let n = 0; n < MAX_FIELDS && p < buf.length; n += 1) {
    const key = readVarint(buf, p)
    if (!key) return null
    const field = Math.floor(key.value / 8)
    const wire = key.value % 8
    p = key.next
    if (field === 8) return null
    if (wire === 2) {
      const len = readVarint(buf, p)
      if (!len || len.next + len.value > buf.length) return null
      if (field === 9) return { start: len.next, length: len.value }
      p = len.next + len.value
    } else if (wire === 0) {
      const v = readVarint(buf, p)
      if (!v) return null
      p = v.next
    } else if (wire === 1) p += 8
    else if (wire === 5) p += 4
    else return null
  }
  return null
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
  // The table's TensorProto: its `name` (field 8, length-delimited: tag 0x42, length, bytes)
  // must occur exactly once as a real field, and its `raw_data` (field 9) is found by walking
  // that message's following fields by wire type, never by byte search (PR 3379 gate), so
  // a tag-like byte run inside another field's payload cannot be taken for it.
  const name = Buffer.from(TABLE)
  const nameField = Buffer.concat([Buffer.from([0x42]), varint(name.length), name])
  const hits = []
  for (let at = model.indexOf(nameField); at >= 0; at = model.indexOf(nameField, at + 1))
    hits.push(at)
  if (hits.length !== 1) {
    return { ok: false, reason: `expected one ${TABLE} name field, found ${hits.length}` }
  }
  const raw = rawDataAfter(model, hits[0] + nameField.length)
  if (!raw) return { ok: false, reason: `no raw_data field follows the ${TABLE} name field` }
  if (raw.length !== tableBytes) {
    return { ok: false, reason: `${TABLE} raw_data is ${raw.length} bytes, expected ${tableBytes}` }
  }
  const start = raw.start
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
