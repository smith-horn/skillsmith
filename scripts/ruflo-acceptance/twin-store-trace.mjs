// twin-store-trace.mjs -- SMI-7320 D-10 preload for contend's --allowed A and B processes
// (plan § Twin runner, V-13m). Loaded after twin-trace-hook.mjs.
//
// It records path-based calls to seven fs functions (openSync, readFileSync, writeFileSync,
// unlinkSync, rmSync, renameSync, copyFileSync) whose path's basename names ruvector,
// agentdb or .rvf, outside node_modules and outside this preload's own out dir. So it also
// sees memory.db's neighbour agentdb-memory.db, not only the redb store. For sql.js's
// close-time persist (db-fallback.js persistSqlJsDatabase) that is the `<target>.agentdb.lock`
// open with 'wx', the `.<target>.<pid>.<uuid>.tmp` open with 'wx', the rename onto the target
// and the lock's unlink, each with its result or errno. NOT seen: calls by fd (the temp's
// data write, fsync), stat/readdir, async and promise variants, and native (redb) I/O, which
// fd-watch covers. A path-form writeFileSync/readFileSync also records the openSync Node
// makes inside it. Records are appended to <its own dir>/out/store-<pid>.jsonl as they
// happen; the first line is written at load, so a missing file means the preload never ran.
// A failed append writes store-<pid>.err, and past MAX a 'dropped' line is written; the gate
// reads either as a truncated trace. Nothing on stdout; no environment input.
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
    try {
      fs.writeFileSync(OUT.replace(/\.jsonl$/, '.err'), 'append failed\n')
    } catch {
      /* the out dir itself is gone: the gate then finds no trace at all */
    }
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
