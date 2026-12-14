// twin-store-trace.mjs -- SMI-7320 D-10 preload for contend's --allowed A and B processes
// (plan § Twin runner, V-13m). Loaded after twin-trace-hook.mjs.
//
// It records every synchronous fs call that touches a vector-store file: a basename naming
// ruvector, agentdb or .rvf, outside node_modules and outside this preload's own out dir.
// That covers sql.js's close-time persist (db-fallback.js persistSqlJsDatabase: the
// `<target>.agentdb.lock` open with 'wx', the `.<target>.<pid>.<uuid>.tmp` write, the rename
// onto the target) and its load (readFileSync of the target), with each call's result or
// errno. Native (redb) I/O does not pass through fs; fd-watch covers it. Records are appended
// to <its own dir>/out/store-<pid>.jsonl as they happen; the first line is written at load,
// so a missing file means the preload never ran. Nothing on stdout; no environment input.
import fs from 'node:fs'
import module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const OUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out')
const OUT = path.join(OUT_DIR, `store-${process.pid}.jsonl`)
const STORE_RE = /ruvector|agentdb|\.rvf/
const MAX = 5000
let n = 0
let busy = false
const append = (o) => fs.appendFileSync(OUT, `${JSON.stringify(o)}\n`)
const storePath = (p) => {
  if (typeof p !== 'string' && !(p instanceof URL)) return null
  const abs = p instanceof URL ? fileURLToPath(p) : path.resolve(p)
  if (abs.includes('/node_modules/') || abs.startsWith(`${OUT_DIR}/`)) return null
  return STORE_RE.test(path.basename(abs)) ? abs : null
}
function record(op, p, to, extra) {
  if (busy) return
  const a = storePath(p)
  const b = to === undefined ? null : storePath(to)
  if (!a && !b) return
  busy = true
  try {
    n += 1
    if (n <= MAX) append({ op, path: a ?? p, ...(b ? { to: b } : {}), ...extra, at: Date.now() })
    else if (n === MAX + 1) append({ op: 'dropped', note: `records past ${MAX} not kept` })
  } catch {
    /* the out dir is gone; the gate reads the missing records */
  } finally {
    busy = false
  }
}
function wrap(name, twoPaths) {
  const orig = fs[name]
  fs[name] = function (p, ...rest) {
    const to = twoPaths ? rest[0] : undefined
    const flags = name === 'openSync' && typeof rest[0] === 'string' ? { flags: rest[0] } : {}
    try {
      const r = orig.call(this, p, ...rest)
      record(name, p, to, { ...flags, ok: true })
      return r
    } catch (e) {
      record(name, p, to, { ...flags, ok: false, code: e?.code ?? String(e?.message ?? e) })
      throw e
    }
  }
}
try {
  append({ op: 'loaded', pid: process.pid, at: Date.now() })
} catch {
  /* no out dir: the missing file makes the gate INVALID */
}
for (const name of ['openSync', 'readFileSync', 'writeFileSync', 'unlinkSync', 'rmSync'])
  wrap(name, false)
for (const name of ['renameSync', 'copyFileSync']) wrap(name, true)
module.syncBuiltinESMExports()
