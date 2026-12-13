// twin-trace-hook.mjs -- SMI-7320 twin-runner preload (plan § Twin runner, M-3, M-7).
//
// Loaded with NODE_OPTIONS=--import=/twin/twin-trace-hook.mjs on the one docker exec
// that starts the CLI under mcp-probe (embed, offline, probe's negative-control run).
// It records, into /twin/out/trace-<pid>.json and NEVER on stdout (stdout is the MCP
// stream):
//   - successful opens of model files (the four basenames and any *.onnx) through fs;
//   - every InferenceSession.create argument (path or buffer) and whether it resolved;
//   - a 1 ms /proc/self/fd sample of the same files (catches native opens, M-3);
//   - every module URL resolved, via module.registerHooks.
// The file is rewritten synchronously on 'exit' and on SIGTERM/SIGINT/SIGHUP. Every
// hook body is wrapped: a hook failure is counted in hookErrors, never thrown into
// the process under test.
import fs from 'node:fs'
import module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const OUT = `/twin/out/trace-${process.pid}.json`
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
module.syncBuiltinESMExports()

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
    // Recorded, never swallowed (G-M3): a sibling .err file makes every judge that reads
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
