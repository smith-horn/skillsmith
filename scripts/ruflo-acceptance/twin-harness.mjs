#!/usr/bin/env node
// twin-harness.mjs -- SMI-7320 twin-runner container side (plan § Twin runner), run INSIDE a
// twin: dispatch, package resolution as the CLI does it (@claude-flow/cli, then
// @claude-flow/memory; paths recorded), natives/contend/store. Judges: twin-judges.mjs,
// twin-embed-judge.mjs. Writes /twin/out/<sub>[-<phase>].json; exit 0 ok/1 FAIL/3 INVALID/2 usage.
//   xdg --phase before|after | compare | rehearse | store --phase before|after
//   embed --bridge on|off [--profile r6] --root <dir> --digest <name>=<hex> x4
//   offline --session-packets N --control-packets N | natives
//   contend --target <path> [--control]   (A/B under the trace hook, fd-watch, redb)
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { cmdEmbed } from './twin-embed-judge.mjs'
import {
  CLI,
  CLI_PKG,
  OUT,
  SRV,
  cmdCompare,
  cmdOffline,
  cmdRehearse,
  cmdXdg,
  contendVerdict,
  emit,
  setRoots,
  finish,
  readJson,
  resolved,
  sha256,
  sleep,
  usage,
  verdict,
  waitFor,
  walk,
} from './twin-judges.mjs'

// V-3's committed list: the new native packages the plan names (arm64 glibc builds).
const NATIVE_PACKAGES = [
  '@ruvector/attention-linux-arm64-gnu',
  '@ruvector/gnn-linux-arm64-gnu',
  '@ruvector/graph-node-linux-arm64-gnu',
  '@ruvector/graph-transformer-linux-arm64-gnu',
  '@ruvector/router-linux-arm64-gnu',
  '@ruvector/ruvllm-linux-arm64-gnu',
  '@ruvector/sona-linux-arm64-gnu',
  '@ruvector/tiny-dancer-linux-arm64-gnu',
  'ruvector-core-linux-arm64-gnu',
  '@ruvector/rvf-node',
  '@agntcy/slim-bindings-linux-arm64-gnu',
  '@napi-rs/keyring-linux-arm64-gnu',
]
// The reviewed list has exactly this many names, each a node_modules entry of the seed lock;
// an emptied or shortened list must not import its way to a PASS (SMI-7320 plan § Twin runner).
const REVIEWED_NATIVE_COUNT = 12
const EM_AARCH64 = 183
// ---- resolution: CLI first, then @claude-flow/memory ------------------------------
function memoryPkg() {
  for (const d of createRequire(CLI_PKG).resolve.paths('@claude-flow/memory') ?? []) {
    const p = path.join(d, '@claude-flow/memory/package.json')
    if (fs.existsSync(p)) return (resolved['@claude-flow/memory'] = p)
  }
  return null
}
function resolveFrom(name) {
  for (const base of [CLI_PKG, memoryPkg()].filter(Boolean)) {
    try {
      return (resolved[name] = createRequire(base).resolve(name))
    } catch {
      /* try the next base */
    }
  }
  resolved[name] = null
  return null
}
function pkgDir(name) {
  for (const base of [CLI_PKG, memoryPkg()].filter(Boolean)) {
    for (const d of createRequire(base).resolve.paths(name) ?? []) {
      if (fs.existsSync(path.join(d, name, 'package.json')))
        return (resolved[`${name}/`] = path.join(d, name))
    }
  }
  return (resolved[`${name}/`] = null)
}
function elfInfo(file) {
  try {
    const b = fs.readFileSync(file)
    if (b.readUInt32BE(0) !== 0x7f454c46 || b[4] !== 2 || b[5] !== 1)
      return { file, error: 'not a 64-bit LE ELF' }
    const machine = b.readUInt16LE(18)
    const phoff = Number(b.readBigUInt64LE(32))
    const [phentsize, phnum] = [b.readUInt16LE(54), b.readUInt16LE(56)]
    const loads = []
    let dyn = null
    for (let i = 0; i < phnum; i += 1) {
      const off = phoff + i * phentsize
      const seg = {
        type: b.readUInt32LE(off),
        offset: Number(b.readBigUInt64LE(off + 8)),
        vaddr: Number(b.readBigUInt64LE(off + 16)),
        filesz: Number(b.readBigUInt64LE(off + 32)),
      }
      if (seg.type === 1) loads.push(seg)
      if (seg.type === 2) dyn = seg
    }
    const v2o = (v) => {
      const l = loads.find((s) => v >= s.vaddr && v < s.vaddr + s.filesz)
      return l ? v - l.vaddr + l.offset : null
    }
    const needed = []
    let strtab = null
    for (let o = dyn?.offset ?? 0; dyn && o < dyn.offset + dyn.filesz; o += 16) {
      const tag = Number(b.readBigInt64LE(o))
      if (tag === 0) break
      if (tag === 1) needed.push(Number(b.readBigUInt64LE(o + 8)))
      if (tag === 5) strtab = Number(b.readBigUInt64LE(o + 8))
    }
    const base = v2o(strtab)
    const str = (n) => b.toString('latin1', base + n, b.indexOf(0, base + n))
    return { file, machine, needed: base == null ? null : needed.map(str) }
  } catch (e) {
    return { file, error: String(e.message) }
  }
}
const cliPids = () =>
  fs.readdirSync('/proc').filter((p) => {
    if (!/^\d+$/.test(p)) return false
    try {
      const cmd = fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0')
      return cmd.includes(CLI) && cmd.includes('mcp')
    } catch {
      return false
    }
  })
const mappedNodes = (pid) => {
  try {
    return [
      ...new Set(
        fs
          .readFileSync(`/proc/${pid}/maps`, 'utf8')
          .split('\n')
          .map((l) => l.split(/\s+/).slice(5).join(' '))
          .filter((p) => p.endsWith('.node'))
      ),
    ]
  } catch {
    return []
  }
}
async function cmdNatives() {
  const hold = path.join(OUT, 'natives.hold')
  const child = spawn(
    'node',
    [
      '/twin/mcp-probe.mjs',
      '--out',
      path.join(OUT, 'natives-probe.json'),
      '--plan',
      '/twin/pin-bump-v1-plan.json',
      '--hold-file',
      hold,
      '--hold-ms',
      '300000',
      '--',
      'node',
      CLI,
      'mcp',
      'start',
    ],
    { stdio: 'ignore' }
  )
  let exited = false
  child.on('exit', () => (exited = true))
  const held = await waitFor(() => fs.existsSync(hold) || exited, 240000)
  const pids = held && !exited ? cliPids() : []
  const census = pids.map((pid) => ({ pid, nodes: mappedNodes(pid).map(elfInfo) }))
  fs.writeFileSync(`${hold}.go`, '')
  await waitFor(() => exited, 30000)
  const nodes = census.flatMap((c) => c.nodes)
  const bad = nodes.filter(
    (n) =>
      n.machine !== EM_AARCH64 ||
      !n.needed?.includes('libc.so.6') ||
      n.needed.some((x) => /musl/.test(x))
  )
  if (pids.length === 0 || nodes.length === 0)
    verdict(
      'V-3-census',
      'INVALID',
      `CLI pids ${pids.length}, mapped .node files ${nodes.length} (positive control is at least one)`
    )
  else
    verdict(
      'V-3-census',
      bad.length ? 'FAIL' : 'PASS',
      `${nodes.length} .node files in ${pids.length} CLI pids; non-aarch64/glibc: ${bad.map((n) => n.file).join(',') || 'none'}`
    )
  const harnessChild = (sub) =>
    spawnSync('node', ['/twin/twin-harness.mjs', sub, '--out-dir', OUT], {
      encoding: 'utf8',
      timeout: 120000,
    })
  const imp = harnessChild('imports-child')
  const imports = readJson(path.join(OUT, 'imports-child.json'))
  const names = imports?.map((i) => i.name) ?? []
  const exact =
    NATIVE_PACKAGES.length === REVIEWED_NATIVE_COUNT &&
    new Set(NATIVE_PACKAGES).size === REVIEWED_NATIVE_COUNT &&
    JSON.stringify(names) === JSON.stringify(NATIVE_PACKAGES)
  if (!imports || !exact)
    verdict(
      'V-3-imports',
      'INVALID',
      `import record is not the reviewed ${REVIEWED_NATIVE_COUNT}-package set (got ${names.length}; child status ${imp.status})`
    )
  else {
    const failed = imports.filter((i) => !i.ok)
    verdict(
      'V-3-imports',
      failed.length ? 'FAIL' : 'PASS',
      `${imports.length - failed.length}/${imports.length} imported; failed: ${failed.map((i) => `${i.name}(${i.error})`).join(',') || 'none'}`
    )
  }
  const rvf = harnessChild('rvf-child')
  const rec = readJson(path.join(OUT, 'rvf-child.json'))
  // agentdb's factory prints the line with console.error (stderr, measured in factory.js);
  // both streams are read so a move to stdout cannot hide it.
  const lines = `${rvf.stdout ?? ''}\n${rvf.stderr ?? ''}`
    .split('\n')
    .filter((l) => /^\[AgentDB\] Using .* backend/.test(l))
  const native =
    lines.length === 1 &&
    lines[0] === '[AgentDB] Using RVF backend (N-API native)' &&
    rec?.rvfNodeMapped?.length > 0
  if (native) verdict('V-3-rvf', 'PASS', `${lines[0]}; mapped ${rec.rvfNodeMapped.join(',')}`)
  else
    emit(
      'COLLECTED',
      'V-3-rvf',
      null,
      `line=${JSON.stringify(lines)} mapped=${JSON.stringify(rec?.rvfNodeMapped ?? null)} error=${rec?.error ?? rvf.error?.message ?? 'none'}`
    )
  finish('natives', {
    census,
    imports,
    rvf: { record: rec, stderr: rvf.stderr, status: rvf.status },
  })
}
function cmdImportsChild() {
  const req = createRequire(CLI_PKG)
  const out = NATIVE_PACKAGES.map((name) => {
    const at = resolveFrom(name)
    if (!at) return { name, ok: false, error: 'missing' }
    try {
      const m = req(at)
      return { name, at, ok: m != null, exports: Object.keys(m ?? {}).slice(0, 20) }
    } catch (e) {
      return { name, at, ok: false, error: String(e.message).slice(0, 200) }
    }
  })
  fs.writeFileSync(path.join(OUT, 'imports-child.json'), `${JSON.stringify(out, null, 2)}\n`)
  process.exit(0)
}
async function cmdRvfChild() {
  const rec = { agentdb: pkgDir('agentdb'), rvfNodeMapped: [], error: null }
  try {
    const { createBackend } = await import(
      pathToFileURL(path.join(rec.agentdb, 'dist/backends/factory.js')).href
    )
    await createBackend('rvf', {
      dimension: 384,
      metric: 'cosine',
      storagePath: path.join(OUT, 'rvf-forced.rvf'),
    })
  } catch (e) {
    rec.error = String(e.message).slice(0, 300)
  }
  rec.rvfNodeMapped = mappedNodes('self').filter((p) => p.includes('rvf-node'))
  fs.writeFileSync(
    path.join(OUT, 'rvf-child.json'),
    `${JSON.stringify({ ...rec, resolved }, null, 2)}\n`
  )
  process.exit(0)
}

async function cmdContend(o) {
  if (!o.target) usage('contend needs --target')
  const row = o.control ? 'V-13-control' : 'V-13'
  const f = (n) => path.join(OUT, `contend-${n}`)
  const pid = (t) =>
    fs.existsSync(f(`${t}.pid`)) ? fs.readFileSync(f(`${t}.pid`), 'utf8').trim() : null
  // The backend line never reaches a stream (the registry filters it); the trace hook
  // records it at the call site into agentdb-<pid>.log (sh `exec` keeps the pid).
  const agentdbLog = (t) => {
    const file = pid(t) && path.join(OUT, `agentdb-${pid(t)}.log`)
    return file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  }
  const start = (tag) => {
    const c = spawn(
      'node',
      [
        '/twin/mcp-probe.mjs',
        '--out',
        f(`${tag}.json`),
        '--plan',
        '/twin/twin-rehearse-plan.json',
        '--hold-file',
        f(`${tag}.hold`),
        '--hold-ms',
        '300000',
        '--',
        'sh',
        '-c',
        'echo $$ > "$1"; exec node "$3" mcp start 2>"$2"',
        'sh',
        f(`${tag}.pid`),
        f(`${tag}.stderr`),
        CLI,
      ],
      {
        stdio: 'ignore',
        env: { ...process.env, NODE_OPTIONS: '--import=/twin/twin-trace-hook.mjs' },
      }
    )
    const s = {
      exited: false,
      line: () =>
        agentdbLog(tag)
          .split('\n')
          .find((l) => /^\[AgentDB\] Using .* backend/.test(l)) ?? null,
    }
    c.on('exit', () => (s.exited = true))
    return s
  }
  const watch = (n) => {
    const stop = f(`fdwatch-${n}.stop`)
    const c = spawn(
      'node',
      [
        '/twin/fd-watch.mjs',
        '--target',
        o.target,
        '--out',
        f(`fdwatch-${n}.json`),
        '--stop-file',
        stop,
        '--interval-ms',
        '2',
        '--max-ms',
        '600000',
      ],
      { stdio: 'ignore' }
    )
    const done = new Promise((r) => c.on('exit', r))
    return async () => {
      fs.writeFileSync(stop, '')
      await done
      return readJson(f(`fdwatch-${n}.json`))?.observations ?? null
    }
  }
  const A = start('A')
  const aReady = await waitFor(() => (fs.existsSync(f('A.hold')) && A.line()) || A.exited, 240000)
  if (!aReady || A.exited) {
    fs.writeFileSync(f('A.hold.go'), '')
    verdict(
      row,
      'INVALID',
      `A never held the session with a backend line (exited ${A.exited}); rerun`
    )
    finish('contend', { target: o.target, lineA: A.line(), agentdbLogA: agentdbLog('A') })
  }
  const w1 = watch(1)
  await sleep(500)
  const o1 = await w1()
  const w2 = watch(2)
  const B = start('B')
  const bLineSeen = await waitFor(() => B.line() || B.exited, 240000)
  const w3 = watch(3)
  await sleep(500)
  const o3 = await w3()
  await waitFor(() => fs.existsSync(f('B.hold')) || B.exited, 240000)
  fs.writeFileSync(f('B.hold.go'), '')
  await waitFor(() => B.exited, 60000)
  const o2 = await w2()
  fs.writeFileSync(f('A.hold.go'), '')
  await waitFor(() => A.exited, 60000)
  const [pa, pb] = [pid('A'), pid('B')]
  const sleepPids = cliPidsBy((cmd) => cmd[0] === 'sleep' || cmd.includes('infinity'))
  const holds = (obs, p) => (obs ?? []).some((x) => x.pid === p && x.path === o.target)
  const all = [...(o1 ?? []), ...(o2 ?? []), ...(o3 ?? [])]
  let magic = null
  try {
    const fd = fs.openSync(o.target, 'r')
    const b = Buffer.alloc(16)
    fs.readSync(fd, b, 0, 16, 0)
    fs.closeSync(fd)
    magic = b.toString('hex')
  } catch {
    magic = null
  }
  const data = {
    target: o.target,
    aReady: Boolean(aReady),
    bLineSeen: Boolean(bLineSeen),
    pids: { A: pa, B: pb, negative: ['1', ...sleepPids] },
    lines: { A: A.line(), B: B.line() },
    agentdbLogs: { A: agentdbLog('A'), B: agentdbLog('B') },
    aBeforeB: holds(o1, pa),
    aAfterBLine: holds(o3, pa),
    bOpened: holds(o2, pb) || holds(o3, pb),
    negativeHeld: all.filter((x) => x.pid === '1' || sleepPids.includes(x.pid)),
    magic,
    redb: magic ? Buffer.from(magic, 'hex').subarray(0, 4).toString('latin1') === 'redb' : false,
  }
  const v = contendVerdict(data, Boolean(o.control))
  verdict(row, v.status, v.reason)
  finish('contend', { ...data, observations: { w1: o1, w2: o2, w3: o3 } })
}
function cliPidsBy(pred) {
  return fs.readdirSync('/proc').filter((p) => {
    try {
      return /^\d+$/.test(p) && pred(fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0'))
    } catch {
      return false
    }
  })
}

function cmdStore(o) {
  if (!['before', 'after'].includes(o.phase)) usage('store needs --phase before|after')
  const scratch = path.join(OUT, `store-${o.phase}`)
  fs.mkdirSync(scratch)
  const Database = createRequire(CLI_PKG)(resolveFrom('better-sqlite3'))
  const dbs = {}
  for (const name of ['memory.db', 'agentdb-memory.db']) {
    const src = path.join(SRV, '.swarm', name)
    const rec = (dbs[name] = { files: {}, columns: null, generation: null, error: null })
    for (const sfx of ['', '-wal', '-shm']) {
      try {
        const st = fs.statSync(src + sfx)
        rec.files[name + sfx] = { size: st.size, ino: st.ino, sha256: sha256(src + sfx) }
      } catch {
        /* absent */
      }
    }
    if (!rec.files[name]) {
      rec.error = 'absent'
      continue
    }
    try {
      fs.copyFileSync(src, path.join(scratch, name))
      if (rec.files[`${name}-wal`]) fs.copyFileSync(`${src}-wal`, path.join(scratch, `${name}-wal`))
      const db = new Database(path.join(scratch, name), { fileMustExist: true })
      rec.columns = db
        .prepare('PRAGMA table_info(memory_entries)')
        .all()
        .map((c) => c.name)
      rec.generation = db.prepare('SELECT * FROM store_generation').all()
      db.close()
    } catch (e) {
      rec.error = String(e.message).slice(0, 300)
    }
  }
  const errors = []
  const swarm = walk(path.join(SRV, '.swarm'), [], errors).map((p) => ({
    path: p,
    size: fs.statSync(p).size,
  }))
  finish(`store-${o.phase}`, { dbs, swarm, errors })
}
// ---- dispatch -------------------------------------------------------------------
const [sub, ...rest] = process.argv.slice(2)
const o = { digest: [] }
for (let i = 0; i < rest.length; i += 1) {
  const k = rest[i]
  if (k === '--control') o.control = true
  else if (k === '--digest') o.digest.push(rest[(i += 1)])
  else if (/^--[a-z-]+$/.test(k) && i + 1 < rest.length) o[k.slice(2)] = rest[(i += 1)]
  else usage(`unknown argument ${k}`)
}
// Test-only roots (scripts/tests/ruflo-twin-judges.test.ts); the runner never passes them.
setRoots(o['out-dir'], o['srv-dir'], o['scan-dirs']?.split(','))
const table = {
  xdg: cmdXdg,
  compare: cmdCompare,
  embed: cmdEmbed,
  offline: cmdOffline,
  natives: cmdNatives,
  'imports-child': cmdImportsChild,
  'rvf-child': cmdRvfChild,
  contend: cmdContend,
  store: cmdStore,
  rehearse: cmdRehearse,
}
if (!Object.hasOwn(table, sub ?? '')) usage(`unknown subcommand ${sub}`)
await table[sub](o)
