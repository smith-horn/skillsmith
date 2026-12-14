// twin-trace-hook.mjs -- SMI-7320 twin-runner preload (plan § Twin runner, M-3, M-7).
//
// Loaded with NODE_OPTIONS=--import=/twin/twin-trace-hook.mjs on the docker exec that
// starts the CLI under mcp-probe (embed, offline, probe's negative-control run) and on
// contend's A and B processes. It records, into <its own dir>/out/trace-<pid>.json
// (/twin/out in a twin) and NEVER on stdout (stdout is the MCP stream):
//   - successful opens of model files (the four basenames and any *.onnx) through fs;
//   - fs.existsSync lookups of those files inside an all-MiniLM-L6-v2 directory that
//     missed (transformers checks its cache this way), so a chain that looked for the
//     model elsewhere leaves evidence; past the cap they are counted in missesDropped;
//   - every InferenceSession.create argument (path or buffer) and whether it resolved;
//   - a 1 ms /proc/self/fd sample of the same files (catches native opens, M-3);
//   - every module URL resolved, via module.registerHooks;
//   - every console.log/console.error call starting `[AgentDB]`, appended live to
//     out/agentdb-<pid>.log. The registry filters these lines out of every stream at
//     both served versions, so they are recorded at the call site (see below), with
//     each line's caller stack in out/agentdb-<pid>.stack (entries separated by a blank line).
// The trace is rewritten synchronously on 'exit' and on SIGTERM/SIGINT/SIGHUP. Every
// hook body is wrapped: a hook failure is counted in hookErrors, never thrown into
// the process under test.
import fs from 'node:fs'
import module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The out directory sits beside this file (/twin/out in a twin); no environment input.
const OUT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out')
const OUT = path.join(OUT_DIR, `trace-${process.pid}.json`)
const AGENTDB_LOG = path.join(OUT_DIR, `agentdb-${process.pid}.log`)
const AGENTDB_STACK = path.join(OUT_DIR, `agentdb-${process.pid}.stack`)
const MAX_MISSES = 200
const MODEL_BASENAMES = new Set([
  'model.onnx',
  'config.json',
  'tokenizer.json',
  'tokenizer_config.json',
])
const t0 = Date.now()
const trace = {
  pid: process.pid,
  ppid: process.ppid,
  argv: process.argv,
  startedAt: new Date(t0).toISOString(),
  opens: [],
  misses: [],
  missesDropped: 0,
  agentdbLines: [],
  ortCreate: [],
  ortPatched: null,
  fdSamples: [],
  fdSampleCount: 0,
  modules: [],
  hookErrors: 0,
  flushedAt: null,
  flushReason: null,
}
const modules = new Set()
const fdSeen = new Set()

const isModelPath = (p) => MODEL_BASENAMES.has(path.basename(p)) || p.endsWith('.onnx')
function toPath(p) {
  if (typeof p === 'string') return path.resolve(p)
  if (p instanceof URL) return fileURLToPath(p)
  if (Buffer.isBuffer(p)) return path.resolve(p.toString())
  return null
}
function recordOpen(api, p) {
  try {
    const abs = toPath(p)
    if (abs && isModelPath(abs)) trace.opens.push({ api, path: abs, atMs: Date.now() - t0 })
  } catch {
    trace.hookErrors += 1
  }
}
// Only lookups inside a model directory count, so unrelated config.json lookups cannot fill
// the cap; past the cap the miss is counted, never silently lost.
function recordMiss(api, p) {
  try {
    const abs = toPath(p)
    if (!abs || !isModelPath(abs) || !abs.includes('/all-MiniLM-L6-v2/')) return
    if (trace.misses.length < MAX_MISSES)
      trace.misses.push({ api, path: abs, atMs: Date.now() - t0 })
    else trace.missesDropped += 1
  } catch {
    trace.hookErrors += 1
  }
}

// fs: record only opens that succeeded, so a probe for a missing file is not an open.
function wrapSync(name) {
  const orig = fs[name]
  fs[name] = function (p, ...rest) {
    const r = orig.call(this, p, ...rest)
    recordOpen(name, p)
    return r
  }
}
function wrapCallback(name) {
  const orig = fs[name]
  fs[name] = function (p, ...rest) {
    const cb = rest[rest.length - 1]
    if (typeof cb === 'function') {
      rest[rest.length - 1] = function (err, ...res) {
        if (!err) recordOpen(name, p)
        return cb.call(this, err, ...res)
      }
    }
    return orig.call(this, p, ...rest)
  }
}
function wrapPromise(name) {
  const orig = fs.promises[name]
  fs.promises[name] = function (p, ...rest) {
    return orig.call(this, p, ...rest).then((r) => {
      recordOpen(`promises.${name}`, p)
      return r
    })
  }
}
wrapSync('openSync')
wrapSync('readFileSync')
wrapCallback('open')
wrapCallback('readFile')
wrapPromise('open')
wrapPromise('readFile')
const origCreateReadStream = fs.createReadStream
fs.createReadStream = function (p, ...rest) {
  const s = origCreateReadStream.call(this, p, ...rest)
  s.once('open', () => recordOpen('createReadStream', p))
  return s
}
const origExistsSync = fs.existsSync
fs.existsSync = function (p) {
  const r = origExistsSync.call(this, p)
  if (!r) recordMiss('existsSync', p)
  return r
}
module.syncBuiltinESMExports()

// [AgentDB] lines: @claude-flow/memory's ControllerRegistry replaces console.log/.error
// during AgentDB init with a filter that drops every `[AgentDB]` message (3.4.2 both,
// 3.0.2 console.log), and the CLI reassigns console.* elsewhere too. An accessor property
// wraps whatever function is installed, now or later, so each call is recorded before the
// installed function decides whether to print. The call is passed through unchanged.
const RECORDER = Symbol('twinAgentdbRecorder')
for (const name of ['log', 'error']) {
  const wrap = (fn) => {
    if (typeof fn !== 'function' || fn[RECORDER]) return fn
    const rec = function (...args) {
      try {
        const first = String(args[0] ?? '')
        if (first.startsWith('[AgentDB]')) {
          fs.appendFileSync(AGENTDB_LOG, `${first.replace(/\n/g, ' ')}\n`)
          // The caller's stack, beside the log (never in it, so V-13's log matching is unchanged).
          const limit = Error.stackTraceLimit
          Error.stackTraceLimit = 40
          const stack = new Error().stack.split('\n').slice(2).join('\n')
          Error.stackTraceLimit = limit
          fs.appendFileSync(AGENTDB_STACK, `${first.replace(/\n/g, ' ')}\n${stack}\n\n`)
          trace.agentdbLines.push({ stream: name, line: first, atMs: Date.now() - t0 })
        }
      } catch {
        trace.hookErrors += 1
      }
      return fn.apply(this, args)
    }
    rec[RECORDER] = true
    return rec
  }
  let current = wrap(console[name])
  Object.defineProperty(console, name, {
    configurable: true,
    enumerable: true,
    get: () => current,
    set: (fn) => {
      current = wrap(fn)
    },
  })
}

// onnxruntime: patch the shared InferenceSession class once its module has loaded.
function patchOrt(InferenceSession) {
  if (!InferenceSession || typeof InferenceSession.create !== 'function') return
  if (InferenceSession.create.__twinTraced) return
  const orig = InferenceSession.create
  const traced = function (arg, ...rest) {
    const entry = {
      arg: typeof arg === 'string' ? `path:${arg}` : `buffer:${arg?.byteLength ?? '?'}`,
      atMs: Date.now() - t0,
      ok: null,
      error: null,
    }
    trace.ortCreate.push(entry)
    const p = orig.call(this, arg, ...rest)
    Promise.resolve(p).then(
      () => {
        entry.ok = true
      },
      (e) => {
        entry.ok = false
        entry.error = String(e?.message ?? e).slice(0, 300)
      }
    )
    return p
  }
  traced.__twinTraced = true
  InferenceSession.create = traced
  trace.ortPatched = { atMs: Date.now() - t0 }
}
function maybePatchOrt(url) {
  if (!/\/onnxruntime-(node|common)\//.test(url)) return
  setImmediate(() => {
    import(url).then(
      (m) => {
        try {
          patchOrt(m.InferenceSession ?? m.default?.InferenceSession)
        } catch {
          trace.hookErrors += 1
        }
      },
      () => {}
    )
  })
}

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    const r = nextResolve(specifier, context)
    try {
      if (r && r.url && !modules.has(r.url)) {
        modules.add(r.url)
        maybePatchOrt(r.url)
      }
    } catch {
      trace.hookErrors += 1
    }
    return r
  },
})

const sampler = setInterval(() => {
  trace.fdSampleCount += 1
  try {
    for (const fd of fs.readdirSync('/proc/self/fd')) {
      let link
      try {
        link = fs.readlinkSync(`/proc/self/fd/${fd}`)
      } catch {
        continue
      }
      if (isModelPath(link) && !fdSeen.has(link)) {
        fdSeen.add(link)
        trace.fdSamples.push({ path: link, atMs: Date.now() - t0 })
      }
    }
  } catch {
    trace.hookErrors += 1
  }
}, 1)
sampler.unref()

function flush(reason) {
  try {
    trace.modules = [...modules]
    trace.flushedAt = new Date().toISOString()
    trace.flushReason = reason
    fs.writeFileSync(OUT, `${JSON.stringify(trace)}\n`)
  } catch (e) {
    // Recorded, never swallowed: a sibling .err file makes every judge that reads
    // traces INVALID. Still nothing on stdout, which is the MCP stream.
    try {
      fs.writeFileSync(OUT.replace(/\.json$/, '.err'), `${reason}: ${e?.stack ?? e}\n`)
    } catch {
      /* the out directory itself is gone; the missing trace makes the judges INVALID */
    }
  }
}
process.on('exit', () => flush('exit'))
for (const [sig, n] of [
  ['SIGTERM', 15],
  ['SIGINT', 2],
  ['SIGHUP', 1],
]) {
  process.on(sig, () => {
    flush(sig)
    // Only ours: restore the default outcome. Otherwise the process's own handler decides.
    if (process.listenerCount(sig) === 1) process.exit(128 + n)
  })
}
