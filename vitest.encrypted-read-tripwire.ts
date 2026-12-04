// SMI-7298 Wave 3 (ADR-186 section 5, plan D-2): runtime tripwire for raw reads of the git-crypt
// trees. First in sharedTestConfig.setupFiles, so it runs before any test module.
//
// Every raw read of this checkout's supabase/functions or supabase/migrations that no allowance
// covers THROWS at the call, naming the caller, and is also recorded: a caller's try/catch cannot
// hide it, because afterAll fails the file if anything was recorded. There is no mode, no baseline
// and no disable variable.
// Directory listings pass (file names are not encrypted). A read is allowed only inside an
// AsyncLocalStorage allowance holding that exact real path while the allowance is still active; the
// guard (scripts/tests/lib/git-crypt-lock.ts) is the one consumer. Known misses are in the plan:
// child processes, native modules, worker threads, functions captured before install.
import fs from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { dirname, join, resolve, sep, relative, basename } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { fileURLToPath as urlToPath } from 'node:url'
import { readFileSync as namedRead } from 'node:fs'
import { afterAll } from 'vitest'

const KEY = Symbol.for('skillsmith.encryptedReadTripwire')

interface Allowance {
  paths: Set<string>
  active: boolean
  parent?: Allowance
}
interface Rec {
  api: string
  path: string
  caller: string
  frames: string[]
  testFile: string
  selfCheck: boolean
}
interface State {
  records: Rec[]
  als: AsyncLocalStorage<Allowance | undefined>
  installed: boolean
  suppress: boolean
  depth: number
  roots: string[]
  allow<T>(paths: readonly string[], fn: () => T): T
  allowStream<S extends NodeJS.EventEmitter>(path: string, make: () => S): S
}

const g = globalThis as unknown as Record<symbol, State | undefined>
const REPO_ROOT = dirname(urlToPath(import.meta.url))

// Originals, captured before anything is patched.
const realpathNative = fs.realpathSync.native
const readdirRaw = fs.readdirSync

function canon(p: string): string {
  const abs = resolve(p)
  try {
    return realpathNative(abs)
  } catch {
    try {
      return join(realpathNative(dirname(abs)), basename(abs))
    } catch {
      return abs
    }
  }
}

function create(): State {
  const roots = ['supabase/functions', 'supabase/migrations'].map((r) => canon(join(REPO_ROOT, r)))
  const als = new AsyncLocalStorage<Allowance | undefined>()
  const state: State = {
    records: [],
    als,
    installed: false,
    suppress: false,
    depth: 0,
    roots,
    allow(paths, fn) {
      const a: Allowance = {
        paths: new Set(paths.map(canon)),
        active: true,
        parent: als.getStore(),
      }
      let out: ReturnType<typeof fn>
      try {
        out = als.run(a, fn)
      } catch (e) {
        a.active = false
        throw e
      }
      const t = out as unknown as PromiseLike<unknown> | undefined
      if (t && typeof t.then === 'function') {
        return t.then(
          (v) => {
            a.active = false
            return v
          },
          (e) => {
            a.active = false
            throw e
          }
        ) as unknown as typeof out
      }
      a.active = false
      return out
    },
    allowStream(path, make) {
      const a: Allowance = { paths: new Set([canon(path)]), active: true, parent: als.getStore() }
      let s: ReturnType<typeof make>
      try {
        s = als.run(a, make)
      } catch (e) {
        a.active = false
        throw e
      }
      s.once('close', () => {
        a.active = false
      })
      return s
    },
  }
  return state
}

const state = (g[KEY] ??= create())

function protectedPath(real: string): boolean {
  return state.roots.some((r) => real === r || real.startsWith(r + sep))
}

function allowed(real: string): boolean {
  for (let a = state.als.getStore(); a; a = a.parent) {
    if (a.active && a.paths.has(real)) return true
  }
  return false
}

function pathOf(arg: unknown): string | undefined {
  if (typeof arg === 'string') return arg
  if (Buffer.isBuffer(arg)) return arg.toString()
  if (arg instanceof URL) return urlToPath(arg)
  return undefined // fd number, FileHandle, anything else
}

function frames(): string[] {
  const out: string[] = []
  for (const line of (new Error().stack ?? '').split('\n').slice(1)) {
    const m = /\(?((?:file:\/\/)?\/[^():]+|node:[^():]+)(?::\d+)?(?::\d+)?\)?\s*$/.exec(line.trim())
    const f = m?.[1]?.replace(/^file:\/\//, '')
    if (!f || f.includes('vitest.encrypted-read-tripwire') || f.startsWith('node:')) continue
    out.push(f)
  }
  return out
}

function testFile(): string {
  const w = (globalThis as { __vitest_worker__?: { filepath?: string } }).__vitest_worker__
  return w?.filepath ?? ''
}

function check(api: string, arg: unknown): void {
  if (state.depth > 0) return
  const p = pathOf(arg)
  if (p === undefined) return
  const real = canon(p)
  if (!protectedPath(real)) return
  if (allowed(real)) return
  const fr = frames()
  const rec: Rec = {
    api,
    path: relative(REPO_ROOT, real),
    caller: fr[0] ?? '<unknown>',
    frames: fr.slice(0, 4),
    testFile: testFile(),
    selfCheck: state.suppress,
  }
  state.records.push(rec)
  throw new Error(
    `[encrypted-read-tripwire] ${api}(${rec.path}) read from ${rec.caller}: encrypted paths are ` +
      'read only through scripts/tests/lib/git-crypt-lock.ts'
  )
}

type Fn = (...a: unknown[]) => unknown

function wrapSync(target: Record<string, unknown>, name: string): void {
  const orig = target[name] as Fn | undefined
  if (typeof orig !== 'function') return
  target[name] = function (this: unknown, ...a: unknown[]) {
    check(name, a[0])
    state.depth++
    try {
      return orig.apply(this, a)
    } finally {
      state.depth--
    }
  }
}

// Callback and constructor-style APIs: the original re-enters patched functions later, in other
// ticks, so no depth guard; duplicates are collapsed in the analysis.
function wrapPlain(target: Record<string, unknown>, name: string): void {
  const orig = target[name] as Fn | undefined
  if (typeof orig !== 'function') return
  target[name] = function (this: unknown, ...a: unknown[]) {
    check(name, a[0])
    return orig.apply(this, a)
  }
}

function wrapPromise(target: Record<string, unknown>, name: string): void {
  const orig = target[name] as Fn | undefined
  if (typeof orig !== 'function') return
  target[name] = function (this: unknown, ...a: unknown[]) {
    try {
      check(name, a[0])
    } catch (e) {
      return Promise.reject(e)
    }
    return orig.apply(this, a)
  }
}

const SYNC = ['readFileSync', 'openSync', 'copyFileSync', 'cpSync']
const PLAIN = ['readFile', 'open', 'createReadStream', 'copyFile', 'cp']
const PROMISE = ['openAsBlob']
const PROMISES = ['readFile', 'open', 'copyFile', 'cp']

function install(): void {
  const f = fs as unknown as Record<string, unknown>
  for (const n of SYNC) wrapSync(f, n)
  for (const n of PLAIN) wrapPlain(f, n)
  for (const n of PROMISE) wrapPromise(f, n)
  for (const n of PROMISES) wrapPromise(fs.promises as unknown as Record<string, unknown>, n)
  syncBuiltinESMExports()
  state.installed = true
}

function sentinel(): string | undefined {
  const dir = join(REPO_ROOT, 'supabase/migrations')
  try {
    const first = (readdirRaw(dir) as string[]).sort().find((n) => n.endsWith('.sql'))
    return first ? join(dir, first) : undefined
  } catch {
    return undefined
  }
}

// Installation self-check: a raw read through a NAMED import must trip, so a tripwire that did not
// install is loud. Its own record is consumed here; it cannot fail the file in afterAll.
function selfCheck(): void {
  const path = sentinel()
  if (!path) return
  const before = state.records.length
  let threw = false
  state.suppress = true
  try {
    // utf8 on purpose: a Buffer read re-enters the patched openSync internally and would trip
    // through a stale binding too (measured), so it cannot tell an installed tripwire from a broken one.
    namedRead(path, 'utf8')
  } catch {
    threw = true
  } finally {
    state.suppress = false
  }
  state.records.splice(before) // consume the self-check's own record
  // Tripped means it threw. It does not also require the record, so a mutation that drops
  // recording is still caught by the file fixtures.
  if (!threw) {
    throw new Error(
      '[encrypted-read-tripwire] self-check failed: a raw named-import read of an encrypted path ' +
        'was not seen. The tripwire is not installed in this process.'
    )
  }
}

if (!state.installed) install()
state.records.length = 0
selfCheck()

afterAll(() => {
  if (state.records.length === 0) return
  const lines = state.records.map((r) => `  ${r.api}(${r.path}) from ${r.caller}`)
  state.records.length = 0
  throw new Error(
    `[encrypted-read-tripwire] ${lines.length} raw read(s) of encrypted paths in this file:\n` +
      lines.join('\n')
  )
})
