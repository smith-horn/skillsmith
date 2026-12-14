/**
 * scripts/tests/ruflo-twin-judges.test.ts -- SMI-7320 twin judges and trace hook (plan § Twin
 * runner). The judge files and the hook are copied into a temp "/twin" layout, as the runner
 * copies them, and run with the test-only --out-dir/--srv-dir/--scan-dirs roots over fixture
 * probe, trace and store JSON. Each case asserts the recorded row status and exit code, never
 * the reason text. TWIN_JUDGES_DIR points the copy at mutated judges (red-tests).
 */
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const REPO = path.resolve(__dirname, '..', '..')
const SRC = process.env.TWIN_JUDGES_DIR ?? path.join(REPO, 'scripts/ruflo-acceptance')
const CLI = '/opt/ruflo-seed/node_modules/@claude-flow/cli/bin/cli.js'
const ORT = 'file:///opt/ruflo-seed/node_modules/onnxruntime-node/dist/index.js'
const EXPECTED = fs
  .readFileSync(path.join(REPO, 'scripts/ruflo-acceptance/expected-added-tools-3.84.0.txt'), 'utf8')
  .split('\n')
  .filter(Boolean)
const COPIED = [
  'twin-harness.mjs',
  'twin-judges.mjs',
  'twin-embed-judge.mjs',
  'twin-trace-hook.mjs',
  'twin-contend.mjs',
]
let TWIN = ''
let n = 0

beforeAll(() => {
  TWIN = fs.mkdtempSync(path.join(os.tmpdir(), 'twin-judges-'))
  for (const f of COPIED) fs.copyFileSync(path.join(SRC, f), path.join(TWIN, f))
  fs.mkdirSync(path.join(TWIN, 'out'))
  fs.copyFileSync(
    path.join(REPO, 'scripts/ruflo-acceptance/expected-added-tools-3.84.0.txt'),
    path.join(TWIN, 'expected-added-tools-3.84.0.txt')
  )
  for (const f of ['ruflo-bridge-verdict.mjs', 'is-main-module.mjs'])
    fs.copyFileSync(path.join(REPO, 'scripts/lib', f), path.join(TWIN, f))
})
afterAll(() => fs.rmSync(TWIN, { recursive: true, force: true }))

type Dirs = { out: string; srv: string }
function dirs(): Dirs {
  n += 1
  const base = path.join(TWIN, `case-${n}`)
  const d = { out: path.join(base, 'out'), srv: path.join(base, 'srv') }
  fs.mkdirSync(d.out, { recursive: true })
  fs.mkdirSync(path.join(d.srv, '.swarm'), { recursive: true })
  return d
}
const put = (d: Dirs, name: string, v: unknown) =>
  fs.writeFileSync(path.join(d.out, name), JSON.stringify(v))
function judge(d: Dirs, ...args: string[]) {
  const r = spawnSync(
    process.execPath,
    [
      path.join(TWIN, 'twin-harness.mjs'),
      ...args,
      '--out-dir',
      d.out,
      '--srv-dir',
      d.srv,
      '--scan-dirs',
      `${d.srv},${d.out}`,
    ],
    { encoding: 'utf8' }
  )
  const rec = JSON.parse(fs.readFileSync(path.join(d.out, `${args[0]}.json`), 'utf8'))
  // Exactly one row per id: a judge that printed a row twice is itself a failure.
  const status = (row: string) => {
    const hits = rec.rows.filter((x: { row: string }) => x.row === row)
    if (hits.length !== 1) throw new Error(`${row}: expected exactly one row, got ${hits.length}`)
    return hits[0].status
  }
  return { code: r.status, status, rec }
}

// ---- fixtures ---------------------------------------------------------------------
const ok = (label: string, result: unknown, parsed?: unknown) => ({
  label,
  message: { result },
  parsed: parsed ?? null,
})
const bridge = (backend: string) => ({
  agentdb: { embeddingBackend: backend },
  bridge: {
    status: 'connected',
    embeddingBackend: backend,
    embedding: `all-MiniLM-L6-v2 (384-dim, backend=${backend})`,
  },
})
const probe = (outcome: string, responses: unknown[]) => ({
  outcome,
  responses: [{ id: 1, method: 'initialize', message: { result: {} } }, ...responses],
})
const tools = (names: string[]) => ok('tools-list', { tools: names.map((name) => ({ name })) })
const BASE = ['agent_spawn', 'memory_search', 'swarm_init']
function traces(d: Dirs, outName: string, pid: number, cli: Record<string, unknown>) {
  put(d, `trace-${pid}.json`, {
    pid,
    ppid: 1,
    argv: ['node', '/twin/mcp-probe.mjs', '--out', path.join(d.out, outName)],
    opens: [],
    fdSamples: [],
    fdSampleCount: 5,
    modules: ['file:///twin/mcp-probe.mjs'],
    ortCreate: [],
    hookErrors: 0,
  })
  put(d, `trace-${pid + 1}.json`, {
    pid: pid + 1,
    ppid: pid,
    argv: ['node', CLI, 'mcp', 'start'],
    opens: [],
    fdSamples: [],
    fdSampleCount: 50,
    modules: ['file:///opt/ruflo-seed/node_modules/agentic-flow/dist/index.js'],
    ortCreate: [],
    ortPatched: null,
    hookErrors: 0,
    ...cli,
  })
}
function negative(d: Dirs, outName: string) {
  put(d, outName, probe('ok', [tools(BASE)]))
  traces(d, outName, 100, {})
}
function modelRoot(d: Dirs) {
  const root = path.join(path.dirname(d.out), 'cache')
  const dir = path.join(root, 'Xenova', 'all-MiniLM-L6-v2')
  const digests: string[] = []
  for (const rel of ['onnx/model.onnx', 'config.json', 'tokenizer.json', 'tokenizer_config.json']) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), `content of ${rel}`)
    digests.push(
      '--digest',
      `${rel}=${crypto.createHash('sha256').update(`content of ${rel}`).digest('hex')}`
    )
  }
  return { root, dir, digests }
}
function embedCase(opts: {
  bridge: 'on' | 'off'
  r6?: boolean
  noModelFiles?: boolean
  badTrace?: boolean
  cli: (dir: string) => Record<string, unknown>
}) {
  const d = dirs()
  const m = modelRoot(d)
  if (opts.noModelFiles) fs.rmSync(path.join(m.root, 'Xenova'), { recursive: true })
  if (opts.badTrace) fs.writeFileSync(path.join(d.out, 'trace-999.json'), 'not json')
  negative(d, 'embed-negative.json')
  put(
    d,
    'embed-run.json',
    probe('ok', [
      ok('memory-bridge-status', {}, bridge('onnx')),
      ok('memory-search', {}, { results: [] }),
    ])
  )
  traces(d, 'embed-run.json', 300, opts.cli(m.dir))
  const args = [
    'embed',
    '--bridge',
    opts.bridge,
    ...(opts.r6 ? ['--profile', 'r6'] : []),
    '--root',
    m.root,
    ...m.digests,
  ]
  return judge(d, ...args)
}
const loaded = (dir: string) => ({
  opens: [{ path: path.join(dir, 'config.json') }, { path: path.join(dir, 'onnx/model.onnx') }],
  modules: [ORT],
  ortPatched: { atMs: 1 },
  ortCreate: [{ arg: `path:${path.join(dir, 'onnx/model.onnx')}`, ok: true }],
})
const FALLBACK = 'file:///opt/ruflo-seed/node_modules/ruvector/dist/core/onnx/optimized.js'

describe('compare: V-1, V-2, V-10-xdg', () => {
  function compareCase(o: {
    cand?: string[]
    ctl?: string[]
    backend?: string
    noBridge?: boolean
    xdgAfter?: Record<string, string>
  }) {
    const d = dirs()
    const replies = [tools(o.cand ?? [...BASE, ...EXPECTED])]
    if (!o.noBridge) replies.push(ok('memory-bridge-status', {}, bridge(o.backend ?? 'onnx')))
    put(d, 'probe-main.json', probe('ok', replies))
    put(d, 'control-probe.json', probe('ok', [tools(o.ctl ?? BASE)]))
    put(d, 'xdg-before.json', { files: { 'ruflo/a': 'h1' }, errors: [] })
    put(d, 'xdg-after.json', {
      files: o.xdgAfter ?? { 'ruflo/a': 'h1', 'ruflo/policy-trust/head': 'h2' },
      errors: [],
    })
    negative(d, 'probe-negative.json')
    return judge(d, 'compare')
  }
  it('V-1: PASS on exactly the 42 added; FAIL when one is missing; INVALID on an empty control list', () => {
    expect(compareCase({}).status('V-1')).toBe('PASS')
    expect(compareCase({ cand: [...BASE, ...EXPECTED.slice(1)] }).status('V-1')).toBe('FAIL')
    expect(compareCase({ ctl: [] }).status('V-1')).toBe('INVALID')
  })
  it('V-2: PASS on healthy onnx; FAIL on mock; INVALID with no bridge reply', () => {
    const p = compareCase({})
    expect([p.status('V-2'), p.code]).toEqual(['PASS', 0])
    const f = compareCase({ backend: 'mock' })
    expect([f.status('V-2'), f.code]).toEqual(['FAIL', 1])
    expect(compareCase({ noBridge: true }).status('V-2')).toBe('INVALID')
  })
  it('V-10-xdg: PASS on additions only; FAIL on a changed entry; INVALID on an empty after-list', () => {
    expect(compareCase({}).status('V-10-xdg')).toBe('PASS')
    expect(compareCase({ xdgAfter: { 'ruflo/a': 'changed' } }).status('V-10-xdg')).toBe('FAIL')
    expect(compareCase({ xdgAfter: {} }).status('V-10-xdg')).toBe('INVALID')
  })
})

describe('embed: V-2b (a), V-2b (b), R-6', () => {
  it('V-2b (a): PASS under the root; FAIL on an open outside it; INVALID with no producing embedder', () => {
    const p = embedCase({ bridge: 'on', cli: loaded })
    expect([p.status('V-2b-a'), p.status('V-2b-negative'), p.code]).toEqual(['PASS', 'PASS', 0])
    const outside = embedCase({
      bridge: 'on',
      cli: (dir) => ({
        ...loaded(dir),
        opens: [{ path: '/elsewhere/Xenova/all-MiniLM-L6-v2/onnx/model.onnx' }],
      }),
    })
    expect([outside.status('V-2b-a'), outside.code]).toEqual(['FAIL', 1])
    const none = embedCase({ bridge: 'on', cli: (dir) => ({ opens: loaded(dir).opens }) })
    expect([none.status('V-2b-a'), none.code]).toEqual(['INVALID', 3])
  })
  it('V-2b (b): PASS on the pipeline under the root; FAIL when the fallback resolved too; INVALID on a hook error', () => {
    expect(embedCase({ bridge: 'off', cli: loaded }).status('V-2b-b')).toBe('PASS')
    const fb = embedCase({
      bridge: 'off',
      cli: (dir) => ({ ...loaded(dir), modules: [ORT, FALLBACK] }),
    })
    expect([fb.status('V-2b-b'), fb.code]).toEqual(['FAIL', 1])
    const hook = embedCase({ bridge: 'off', cli: (dir) => ({ ...loaded(dir), hookErrors: 2 }) })
    expect([hook.status('V-2b-b'), hook.code]).toEqual(['INVALID', 3])
    // A resolved fallback FAILs (b) even with no model open at all.
    const fbOnly = embedCase({ bridge: 'off', cli: () => ({ modules: [FALLBACK] }) })
    expect([fbOnly.status('V-2b-b'), fbOnly.code]).toEqual(['FAIL', 1])
  })
  it('model files absent (null digests): V-2b (b) and R-6 are INVALID, never a mismatch', () => {
    const b = embedCase({ bridge: 'off', noModelFiles: true, cli: loaded })
    expect([b.status('V-2b-b'), b.code]).toEqual(['INVALID', 3])
    const r6 = embedCase({ bridge: 'off', r6: true, noModelFiles: true, cli: loaded })
    expect([r6.status('R-6'), r6.code]).toEqual(['INVALID', 3])
  })
  it('R-6: PASS only on positive evidence; FAIL when the chain loaded the warmed model; INVALID on zero opens', () => {
    const p = embedCase({
      bridge: 'off',
      r6: true,
      cli: (dir) => ({
        ...loaded(dir),
        opens: [{ path: '/twin/out/r6-empty-home/.cache/ruflo/models/x.onnx' }],
      }),
    })
    expect([p.status('R-6'), p.code]).toEqual(['PASS', 0])
    // A resolved fallback module is not proof the fallback answered: INVALID, never PASS.
    const fb = embedCase({ bridge: 'off', r6: true, cli: () => ({ modules: [FALLBACK] }) })
    expect([fb.status('R-6'), fb.code]).toEqual(['INVALID', 3])
    const f = embedCase({ bridge: 'off', r6: true, cli: loaded })
    expect([f.status('R-6'), f.code]).toEqual(['FAIL', 1])
    const none = embedCase({ bridge: 'off', r6: true, cli: () => ({}) })
    expect([none.status('R-6'), none.code]).toEqual(['INVALID', 3])
    // The outside-root open would make it PASS: only the "onnxruntime resolved, patch never
    // installed" branch holds it INVALID.
    const outsideOpen = { path: '/twin/out/r6-empty-home/.cache/ruflo/models/x.onnx' }
    const unpatched = embedCase({
      bridge: 'off',
      r6: true,
      cli: (dir) => ({ ...loaded(dir), ortPatched: null, opens: [outsideOpen] }),
    })
    expect([unpatched.status('R-6'), unpatched.code]).toEqual(['INVALID', 3])
    const badTrace = embedCase({
      bridge: 'off',
      r6: true,
      badTrace: true,
      cli: (dir) => ({ ...loaded(dir), opens: [outsideOpen] }),
    })
    expect([badTrace.status('R-6'), badTrace.code]).toEqual(['INVALID', 3])
  })
  it('R-6: a patched pipeline that created no session PASSes only on a miss outside the root', () => {
    // The measured r6 shape: onnxruntime resolved and patched, zero creates, no opens.
    // `dir` is the case's own warmed model directory, under its --root.
    const failedPipeline = (misses: (dir: string) => { path: string }[]) => (dir: string) => ({
      modules: [ORT],
      ortPatched: { atMs: 1 },
      ortCreate: [],
      misses: misses(dir),
    })
    const away = '/twin/out/r6-empty-home/.cache/ruflo/models/Xenova/all-MiniLM-L6-v2/config.json'
    const p = embedCase({ bridge: 'off', r6: true, cli: failedPipeline(() => [{ path: away }]) })
    expect([p.status('R-6'), p.code]).toEqual(['PASS', 0])
    // A miss under --root is not evidence that the chain looked elsewhere.
    const under = embedCase({
      bridge: 'off',
      r6: true,
      cli: failedPipeline((dir) => [{ path: path.join(dir, 'missing/config.json') }]),
    })
    expect([under.status('R-6'), under.code]).toEqual(['INVALID', 3])
    // Patched, zero creates, no miss: the pipeline failed for an unobserved reason.
    const silent = embedCase({ bridge: 'off', r6: true, cli: failedPipeline(() => []) })
    expect([silent.status('R-6'), silent.code]).toEqual(['INVALID', 3])
    // A miss outside the root for a file that is not evidence (tokenizer.json) proves nothing.
    const tok = away.replace('config.json', 'tokenizer.json')
    const other = embedCase({ bridge: 'off', r6: true, cli: failedPipeline(() => [{ path: tok }]) })
    expect([other.status('R-6'), other.code]).toEqual(['INVALID', 3])
    // A truncated miss record: INVALID even where the rest reads FAIL (the warmed model loaded).
    const truncated = embedCase({
      bridge: 'off',
      r6: true,
      cli: (dir) => ({ ...loaded(dir), missesDropped: 7 }),
    })
    expect([truncated.status('R-6'), truncated.code]).toEqual(['INVALID', 3])
  })
  it('R-6: an outside miss after the warmed model loaded is no evidence; the chain loaded, so FAIL', () => {
    const away = '/twin/out/r6-empty-home/.cache/ruflo/models/Xenova/all-MiniLM-L6-v2/config.json'
    const r = embedCase({
      bridge: 'off',
      r6: true,
      cli: (dir) => ({ ...loaded(dir), misses: [{ path: away }] }),
    })
    expect([r.status('R-6'), r.code]).toEqual(['FAIL', 1])
  })
})

describe('rehearse: step 5c, V-11 (a)/(b)', () => {
  const plan = (outcome: string, ids: string[][], extra = {}) =>
    probe(outcome, [
      ok('memory-bridge-status', {}, {}),
      ok(
        'memory-search',
        { content: [] },
        { results: ids.map(([namespace, key]) => ({ namespace, key })), ...extra }
      ),
    ])
  function rehearseCase(o: {
    cols?: string[] | null
    after?: string[][]
    candOutcome?: string
    refusal?: boolean
    before?: string[][]
  }) {
    const d = dirs()
    const cols = o.cols === undefined ? ['id', 'status', 'provenance_type'] : o.cols
    const store = (gen: unknown[]) => ({
      dbs: {
        'memory.db': { columns: cols, generation: gen },
        'agentdb-memory.db': { columns: cols, generation: gen },
      },
      swarm: [],
    })
    put(d, 'store-before.json', store([{ id: 'g1' }]))
    put(d, 'store-after.json', store([{ id: 'g1' }]))
    const before = o.before ?? [
      ['default', 'a'],
      ['default', 'b'],
    ]
    put(d, 'control-rehearse.json', plan('ok', before))
    put(
      d,
      'rehearse-cand.json',
      plan(
        o.candOutcome ?? 'ok',
        o.after ?? before,
        o.refusal ? { error: 'policy-ledger-anchor-missing' } : {}
      )
    )
    return judge(d, 'rehearse')
  }
  it('5c: PASS with both columns; FAIL without status; INVALID when unreadable', () => {
    expect(rehearseCase({}).status('5c')).toBe('PASS')
    expect(rehearseCase({ cols: ['id', 'provenance_type'] }).status('5c')).toBe('FAIL')
    expect(rehearseCase({ cols: null }).status('5c')).toBe('INVALID')
  })
  it('V-11 (a): PASS on the same ids and order; FAIL on a reorder; INVALID on an empty before-set', () => {
    const p = rehearseCase({})
    expect([p.status('V-11a'), p.code]).toEqual(['PASS', 0])
    expect(
      rehearseCase({
        after: [
          ['default', 'b'],
          ['default', 'a'],
        ],
      }).status('V-11a')
    ).toBe('FAIL')
    expect(rehearseCase({ before: [] }).status('V-11a')).toBe('INVALID')
  })
  it('V-11 (b): PASS with complete replies; FAIL on a refusal; INVALID when the candidate probe failed', () => {
    expect(rehearseCase({}).status('V-11b')).toBe('PASS')
    expect(rehearseCase({ refusal: true }).status('V-11b')).toBe('FAIL')
    const crash = rehearseCase({ candOutcome: 'crash-or-timeout' })
    expect([crash.status('V-11b'), crash.status('V-11a')]).toEqual(['INVALID', 'INVALID'])
  })
})

describe('offline: V-12', () => {
  const goodReplies = () => [tools(BASE), ok('memory-bridge-status', {}, bridge('onnx'))]
  function offlineCase(
    session: string,
    control: string,
    cli: Record<string, unknown> = {},
    ev: unknown = probe('ok', goodReplies())
  ) {
    const d = dirs()
    put(d, 'offline-probe.json', ev)
    traces(d, 'offline-probe.json', 500, cli)
    return judge(d, 'offline', '--session-packets', session, '--control-packets', control)
  }
  it('FAIL unless the probe is ok with three successful replies', () => {
    const crash = offlineCase('0', '2', {}, probe('crash-or-timeout', goodReplies()))
    expect([crash.status('V-12'), crash.code]).toEqual(['FAIL', 1])
    const two = offlineCase('0', '2', {}, probe('ok', [tools(BASE)]))
    expect([two.status('V-12'), two.code]).toEqual(['FAIL', 1])
    const errored = {
      label: 'memory-bridge-status',
      message: { error: { code: -32603, message: 'internal' } },
      parsed: null,
    }
    const err = offlineCase('0', '2', {}, probe('jsonrpc-error', [tools(BASE), errored]))
    expect([err.status('V-12'), err.code]).toEqual(['FAIL', 1])
    // The same reply error under an `ok` outcome: only the reply check catches it.
    const errOk = offlineCase('0', '2', {}, probe('ok', [tools(BASE), errored]))
    expect([errOk.status('V-12'), errOk.code]).toEqual(['FAIL', 1])
  })
  it('PASS without agentic-flow: 3.84.0 imports it lazily, never on this plan', () => {
    const noAf = offlineCase('0', '2', {
      modules: ['file:///opt/ruflo-seed/node_modules/agentdb/dist/src/index.js'],
    })
    expect([noAf.status('V-12'), noAf.code]).toEqual(['PASS', 0])
  })
  it('PASS at 0 packets with a live control; FAIL on session packets; INVALID on a dead control', () => {
    const p = offlineCase('0', '2')
    expect([p.status('V-12'), p.code]).toEqual(['PASS', 0])
    expect(
      p.rec.rows.some(
        (r: { kind: string; row: string }) => r.kind === 'COLLECTED' && r.row === 'V-12-modules'
      )
    ).toBe(true)
    expect(offlineCase('3', '2').status('V-12')).toBe('FAIL')
    expect(offlineCase('0', '0').status('V-12')).toBe('INVALID')
  })
})

describe('contendVerdict: V-13 allowlist', () => {
  const USING = '[AgentDB] Using RuVector backend (native)'
  const INIT = '[AgentDB] Initialized with better-sqlite3 + ruvector vector backend'
  const CLEAN = [USING, INIT].join('\n')
  const pass = {
    agentdbLogs: { A: CLEAN, B: CLEAN },
    aBeforeB: true,
    aAfterBLine: true,
    bOpened: true,
    negativeHeld: [],
    magic: '726564621a0aa90d0a02000000100000',
    redb: true,
  }
  // The real process-B logs (runs 20261213T231657Z-3194d6c3 and 20261213T231704Z-e4dbdde6),
  // with each run's own observations: a first-line reading called the 3.84.0 one PASS.
  const B_3840 = [
    USING,
    '[AgentDB] RuVector initialization failed, trying RVF backend',
    '[AgentDB] Reason: RuVector initialization failed. Please install: npm install ruvector',
    '[AgentDB] Falling back to sql.js RVF backend',
    '[AgentDB] Using sql.js RVF backend (built-in fallback)',
    USING,
    INIT,
  ].join('\n')
  const B_3561 = [
    USING,
    '[AgentDB] RuVector initialization failed, trying RVF backend',
    '[AgentDB] Reason: RuVector initialization failed. Please install: npm install ruvector',
    '[AgentDB] Using RVF backend (N-API fallback)',
    '[AgentDB] Initialized with better-sqlite3 + rvf vector backend',
  ].join('\n')
  // Every non-approved wording agentdb's factory prints (3.10.1 factory.js:169-241).
  const WORDINGS = [
    '[AgentDB] Using RVF backend (N-API native)',
    '[AgentDB] Using RVF backend (WASM)',
    '[AgentDB] Using RVF backend (N-API fallback)',
    '[AgentDB] Using RVF backend (WASM fallback)',
    '[AgentDB] Using sql.js RVF backend (built-in)',
    '[AgentDB] Using sql.js RVF backend (built-in fallback)',
    '[AgentDB] Falling back to sql.js RVF backend',
    '[AgentDB] Using HNSWLib backend (fallback)',
    '[AgentDB] Falling back to HNSWLib',
    '[AgentDB] RuVector initialization failed, trying RVF backend',
    '[AgentDB] Using RuVector backend (WASM)',
  ]
  const judge = async () =>
    (await import(pathToFileURL(path.join(TWIN, 'twin-judges.mjs')).href)).contendVerdict
  it('PASS on a clean pair, candidate and control', async () => {
    const v = await judge()
    expect(v(pass, false).status).toBe('PASS')
    expect(v(pass, true).status).toBe('PASS')
  })
  it('FAIL on the real logs: a later RuVector init does not undo a fallback', async () => {
    const v = await judge()
    expect(v({ ...pass, agentdbLogs: { A: CLEAN, B: B_3840 } }, false).status).toBe('FAIL')
    expect(v({ ...pass, agentdbLogs: { A: CLEAN, B: B_3561 } }, true).status).toBe('FAIL')
  })
  it.each(WORDINGS)('FAIL on a single non-approved line on process A: %s', async (line) => {
    const v = await judge()
    expect(v({ ...pass, agentdbLogs: { A: line, B: CLEAN } }, false).status).toBe('FAIL')
  })
  it('INVALID on a truncated log, an empty log and absent logs', async () => {
    const v = await judge()
    expect(v({ ...pass, agentdbLogs: { A: USING, B: CLEAN } }, false).status).toBe('INVALID')
    expect(v({ ...pass, agentdbLogs: { A: CLEAN, B: '' } }, false).status).toBe('INVALID')
    expect(v({ ...pass, agentdbLogs: undefined }, false).status).toBe('INVALID')
  })
  it('orders the allowlist FAIL before the preconditions (each case one setting from PASS)', async () => {
    const v = await judge()
    expect(v({ ...pass, agentdbLogs: { A: CLEAN, B: B_3561 } }, true).status).toBe('FAIL')
    expect(v({ ...pass, bOpened: false }, true).status).toBe('INVALID')
  })
  it('INVALID when contention was not established', async () => {
    const v = await judge()
    expect(v({ ...pass, aBeforeB: false }, false).status).toBe('INVALID')
    expect(v({ ...pass, negativeHeld: undefined }, false).status).toBe('INVALID')
    expect(v({ ...pass, aAfterBLine: false }, false).status).toBe('INVALID')
  })
  it('FAIL when the shared file is not redb afterwards, control included', async () => {
    const v = await judge()
    const notRedb = { ...pass, magic: '53514c69746520666f726d6174203300', redb: false }
    expect(v(notRedb, true).status).toBe('FAIL')
    expect(v(notRedb, false).status).toBe('FAIL')
  })
})

// The D-10 measurement (twin-contend.mjs): its grammar refusals and two pure instruments.
describe('contend --allowed: grammar and instruments', () => {
  const contend = (...args: string[]) =>
    spawnSync(process.execPath, [path.join(TWIN, 'twin-harness.mjs'), 'contend', ...args], {
      encoding: 'utf8',
    })
  it('refuses --arm without --allowed, --allowed without --arm, and an unknown arm (exit 2)', () => {
    for (const [args, why] of [
      [['--target', '/x', '--arm', 'sequential'], '--arm needs --allowed'],
      [['--target', '/x', '--allowed'], '--allowed needs --arm'],
      [['--target', '/x', '--allowed', '--arm', 'both'], '--allowed needs --arm'],
    ] as const) {
      const r = contend(...args)
      expect([r.status, r.stderr.includes(why)], r.stderr).toEqual([2, true])
    }
  })
  const mod = async () => await import(pathToFileURL(path.join(TWIN, 'twin-contend.mjs')).href)
  it('snapshot: a no-writer pair matches; a write changes the hash and size; absent is absent', async () => {
    const { snapshot } = await mod()
    const d = dirs()
    const p = path.join(d.srv, 'target')
    fs.writeFileSync(p, 'redb')
    const [a, b] = [snapshot(p), snapshot(p)]
    expect(a).toEqual(b)
    fs.appendFileSync(p, 'x')
    const c = snapshot(p)
    expect([c.sha256 !== a.sha256, c.size, c.ino]).toEqual([true, 5, a.ino])
    expect(snapshot(path.join(d.srv, 'nope'))).toEqual({ exists: false })
  })
  it('inventory: every file with its size, inode and first 16 bytes, leftovers included', async () => {
    const { inventory } = await mod()
    const d = dirs()
    fs.writeFileSync(path.join(d.srv, 'agentdb.rvf'), 'SFVR0123456789abcdefXYZ')
    fs.writeFileSync(path.join(d.srv, '.swarm', 'agentdb-memory.db.ruvector.tmp'), '')
    fs.writeFileSync(path.join(d.srv, '.swarm', 'agentdb-memory.db.ruvector.agentdb.lock'), '1')
    const inv = await inventory(d.srv)
    const byName = Object.fromEntries(
      inv.files.map((x: { path: string }) => [path.relative(d.srv, x.path), x])
    )
    expect(Object.keys(byName).sort()).toEqual([
      '.swarm/agentdb-memory.db.ruvector.agentdb.lock',
      '.swarm/agentdb-memory.db.ruvector.tmp',
      'agentdb.rvf',
    ])
    expect(byName['agentdb.rvf'].head).toBe(Buffer.from('SFVR0123456789ab').toString('hex'))
    expect([byName['agentdb.rvf'].size, inv.errors]).toEqual([23, []])
  })
})

// The preload, run for real in a child node (it writes beside itself, to <TWIN>/out).
describe('twin-trace-hook: [AgentDB] recorder and model-lookup misses', () => {
  function runHook(script: string) {
    const r = spawnSync(
      process.execPath,
      ['--import', path.join(TWIN, 'twin-trace-hook.mjs'), '-e', script],
      { encoding: 'utf8' }
    )
    const pid = r.stdout.split('\n')[0]
    const log = path.join(TWIN, 'out', `agentdb-${pid}.log`)
    const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
    const trace = JSON.parse(fs.readFileSync(path.join(TWIN, 'out', `trace-${pid}.json`), 'utf8'))
    return { r, lines, trace }
  }
  const PID = "process.stdout.write(process.pid + '\\n');"
  it('records each [AgentDB] line once under a console.error filter (3.84.0 shape)', () => {
    // The registry's shape: replace console.error with a filter, call, restore.
    const { r, lines } = runHook(
      `${PID} const o = console.error;` +
        "console.error = (...a) => { if (!String(a[0]).includes('[AgentDB]')) o(...a) };" +
        "console.error('[AgentDB] Using RuVector backend (native)');" +
        "console.error = o; console.error('[AgentDB] Using RVF backend (N-API native)')"
    )
    expect(lines).toEqual([
      '[AgentDB] Using RuVector backend (native)',
      '[AgentDB] Using RVF backend (N-API native)',
    ])
    // The filter still filters; after the restore the line prints (positive pair).
    expect(r.stderr.includes('Using RuVector')).toBe(false)
    expect(r.stderr.includes('Using RVF backend')).toBe(true)
  })
  it('writes each [AgentDB] line with its caller stack beside the log, never into it', () => {
    const { r, lines } = runHook(
      `${PID} function namedCaller() { console.error('[AgentDB] Using RuVector backend (native)') }` +
        ' namedCaller(); console.error("not an agentdb line")'
    )
    const pid = r.stdout.split('\n')[0]
    const stack = fs.readFileSync(path.join(TWIN, 'out', `agentdb-${pid}.stack`), 'utf8')
    const entries = stack.split('\n\n').filter(Boolean)
    expect(lines).toEqual(['[AgentDB] Using RuVector backend (native)'])
    expect(entries).toHaveLength(1)
    expect(entries[0].split('\n')[0]).toBe('[AgentDB] Using RuVector backend (native)')
    expect(entries[0]).toMatch(/at namedCaller /)
  })
  it('records a line under a console.log filter (3.56.1 shape) and leaves stdout clean', () => {
    const { r, lines } = runHook(
      `${PID} const o = console.log;` +
        "console.log = (...a) => { if (!String(a[0]).includes('[AgentDB]')) o(...a) };" +
        "console.log('[AgentDB] Using RuVector backend (native)'); console.log = o"
    )
    expect(lines).toEqual(['[AgentDB] Using RuVector backend (native)'])
    expect(r.stdout.split('\n').filter(Boolean)).toHaveLength(1)
  })
  it('records existsSync misses of model files, and nothing for hits or other names', () => {
    const dir = path.join(TWIN, 'hook-model', 'Xenova', 'all-MiniLM-L6-v2')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'config.json'), '{}')
    const missing = path.join(TWIN, 'hook-elsewhere', 'Xenova', 'all-MiniLM-L6-v2', 'config.json')
    const { trace } = runHook(
      `${PID} const fs = require('fs');` +
        `fs.existsSync(${JSON.stringify(path.join(dir, 'config.json'))});` +
        `fs.existsSync(${JSON.stringify(missing)});` +
        `fs.existsSync(${JSON.stringify(path.join(TWIN, 'nope', 'other.json'))})`
    )
    expect(trace.misses.map((m: { path: string }) => m.path)).toEqual([missing])
  })
  it('counts model-directory misses past the cap and ignores lookups outside a model directory', () => {
    const base = path.join(TWIN, 'hook-cap', 'Xenova', 'all-MiniLM-L6-v2')
    const { trace } = runHook(
      `${PID} const fs = require('fs');` +
        `for (let i = 0; i < 205; i++) fs.existsSync(${JSON.stringify(base)} + '/d' + i + '/config.json');` +
        `fs.existsSync(${JSON.stringify(path.join(TWIN, 'hook-cap', 'config.json'))})`
    )
    expect([trace.misses.length, trace.missesDropped]).toEqual([200, 5])
  })
})
