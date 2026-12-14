// twin-native-off.mjs -- SMI-7320 D-10 preload for contend's `--arm native-off` B process only
// (plan § Twin runner, V-13m). Loaded after twin-trace-hook.mjs and twin-store-trace.mjs.
//
// It makes AgentDB's native vector backend fail without a second process: an import of
// `ruvector` or `@ruvector/core` made FROM .../backends/ruvector/RuVectorBackend.js resolves
// to a stub whose VectorDb constructor throws. That is the same catch the contention runs
// reached (RuVectorBackend.initialize -> "RuVector initialization failed"), with a cause that
// is ours. Every other importer, AgentDB's backend detection included, gets the real module.
// Each interception and each constructor call is appended to
// <its own dir>/out/native-off-<pid>.jsonl, so the gate can prove the fallback was this
// stub's doing. Nothing on stdout (the MCP stream); no environment input.
import fs from 'node:fs'
import module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const OUT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'out',
  `native-off-${process.pid}.jsonl`
)
const SPECIFIERS = new Set(['ruvector', '@ruvector/core'])
const PARENT_RE = /\/backends\/ruvector\/RuVectorBackend\.js$/
function record(o) {
  try {
    fs.appendFileSync(OUT, `${JSON.stringify({ ...o, pid: process.pid, at: Date.now() })}\n`)
  } catch {
    /* a missing record reads as "never intercepted", which the gate makes INVALID */
  }
}
const STUB = [
  "import fs from 'node:fs'",
  `const OUT = ${JSON.stringify(OUT)}`,
  'export class VectorDb {',
  '  constructor() {',
  '    try {',
  "      fs.appendFileSync(OUT, JSON.stringify({ kind: 'ctor', pid: process.pid, at: Date.now() }) + '\\n')",
  '    } catch {} // best effort: a lost record leaves ctors at 0, which the gate makes INVALID',
  "    throw new Error('twin native-off: VectorDb disabled')",
  '  }',
  '}',
  'export const VectorDB = VectorDb',
  'export default { VectorDb, VectorDB }',
].join('\n')
const STUB_URL = `data:text/javascript,${encodeURIComponent(STUB)}`

record({ kind: 'loaded' })
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (SPECIFIERS.has(specifier) && PARENT_RE.test(context.parentURL ?? '')) {
      record({ kind: 'intercept', specifier, parent: context.parentURL })
      return { url: STUB_URL, format: 'module', shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
