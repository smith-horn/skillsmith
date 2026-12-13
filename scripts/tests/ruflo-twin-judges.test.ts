/**
 * scripts/tests/ruflo-twin-judges.test.ts -- SMI-7320 twin judges (plan § Twin runner).
 *
 * The judges normally run inside a twin against /twin/out and /srv/ruflo. Here the four
 * judge files are copied into a temp "/twin" layout (with ruflo-bridge-verdict.mjs and
 * is-main-module.mjs beside them, as the runner copies them) and run with the test-only
 * --out-dir/--srv-dir/--scan-dirs roots over fixture probe, trace and store JSON.
 *
 * Each row has a PASS, a FAIL and an INVALID case, and each asserts the row's recorded
 * status and the exit code -- the property the runner consumes -- never the reason text.
 * TWIN_JUDGES_DIR points the copy at a scratch directory of mutated judges (red-tests).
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
let TWIN = ''
let n = 0

beforeAll(() => {
  TWIN = fs.mkdtempSync(path.join(os.tmpdir(), 'twin-judges-'))
  for (const f of ['twin-harness.mjs', 'twin-judges.mjs', 'twin-embed-judge.mjs'])
    fs.copyFileSync(path.join(SRC, f), path.join(TWIN, f))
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
    // The outside-root open would make it PASS: only the "onnxruntime resolved, no create
    // record" branch holds it INVALID.
    const outsideOpen = { path: '/twin/out/r6-empty-home/.cache/ruflo/models/x.onnx' }
    const noCreate = embedCase({
      bridge: 'off',
      r6: true,
      cli: (dir) => ({ ...loaded(dir), ortCreate: [], opens: [outsideOpen] }),
    })
    expect([noCreate.status('R-6'), noCreate.code]).toEqual(['INVALID', 3])
    const badTrace = embedCase({
      bridge: 'off',
      r6: true,
      badTrace: true,
      cli: (dir) => ({ ...loaded(dir), opens: [outsideOpen] }),
    })
    expect([badTrace.status('R-6'), badTrace.code]).toEqual(['INVALID', 3])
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
  function offlineCase(session: string, control: string) {
    const d = dirs()
    put(
      d,
      'offline-probe.json',
      probe('ok', [tools(BASE), ok('memory-bridge-status', {}, bridge('onnx'))])
    )
    traces(d, 'offline-probe.json', 500, {})
    return judge(d, 'offline', '--session-packets', session, '--control-packets', control)
  }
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

describe('contendVerdict: V-13', () => {
  const pass = {
    lines: {
      A: '[AgentDB] Using RuVector backend (native)',
      B: '[AgentDB] Using RuVector backend (native)',
    },
    aBeforeB: true,
    aAfterBLine: true,
    bOpened: true,
    negativeHeld: [],
    magic: '7265646200',
    redb: true,
  }
  it('PASS when contended on redb; FAIL on a persistent fallback; INVALID without the known-positive', async () => {
    const { contendVerdict } = await import(pathToFileURL(path.join(TWIN, 'twin-judges.mjs')).href)
    expect(contendVerdict(pass, false).status).toBe('PASS')
    const rvf = {
      ...pass,
      lines: { ...pass.lines, B: '[AgentDB] Using RVF backend (N-API native)' },
    }
    expect(contendVerdict(rvf, false).status).toBe('FAIL')
    expect(contendVerdict(rvf, true).status).toBe('PASS')
    expect(contendVerdict({ ...pass, aBeforeB: false }, false).status).toBe('INVALID')
    expect(contendVerdict({ ...pass, negativeHeld: undefined }, false).status).toBe('INVALID')
  })
})
