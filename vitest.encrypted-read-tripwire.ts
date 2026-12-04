// SMI-7298 Wave 3 (ADR-186 section 5, plan D-2): runtime tripwire for raw reads of the git-crypt
// trees. First in sharedTestConfig.setupFiles, so it runs before any test module.
//
// Every raw read of this checkout's supabase/functions or supabase/migrations that no allowance
// covers THROWS at the call, naming the caller, and is also recorded: a caller's try/catch cannot
// hide it, because afterAll fails the file if anything was recorded. There is no mode, no baseline
// and no disable variable.
// Directory listings pass (file names are not encrypted). A read is allowed only inside an
// AsyncLocalStorage allowance holding that exact real path while the allowance is still active; the
// guard (scripts/tests/lib/git-crypt-lock.ts) is the one consumer, and exports no generic way to
// open an allowance. A descriptor or FileHandle opened under an allowance is tracked: reading it
// after the allowance ended throws too.
//
// Known misses (plan D-2 list; each has a fixture asserting it is NOT seen): a child process, a
// worker_threads worker, a hard link to a protected file (the link has its own path, so it is not
// under the protected trees), and a function captured before install (process.binding('fs')).
// Also not covered: native modules, the module loader (Check 80 covers static imports), another
// checkout.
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
interface Live {
  a: Allowance
  real: string
}
interface State {
  records: Rec[]
  fds: Map<number, Live>
  handles: WeakMap<object, Live>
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
    fds: new Map(),
    handles: new WeakMap(),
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
      let then: unknown
      try {
        out = als.run(a, fn)
        // Reading `then` can throw too (a getter), so it is inside the same guard.
        then = (out as { then?: unknown } | null | undefined)?.then
      } catch (e) {
        a.active = false
        throw e
      }
      if (typeof then === 'function') {
        // Normalise any thenable to a promise, and clear the allowance on EVERY exit: it settles,
        // it rejects, or its own `then` throws synchronously.
        return new Promise((resolveP, rejectP) => {
          try {
            then.call(
              out,
              (v: unknown) => {
                a.active = false
                resolveP(v)
              },
              (e: unknown) => {
                a.active = false
                rejectP(e)
              }
            )
          } catch (e) {
            a.active = false
            rejectP(e)
          }
        }) as unknown as typeof out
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

function allowed(real: string): Allowance | undefined {
  for (let a = state.als.getStore(); a; a = a.parent) {
    if (a.active && a.paths.has(real)) return a
  }
  return undefined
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

function violate(api: string, real: string): never {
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

/** A descriptor or handle opened under an allowance may be read only while that allowance lives. */
function checkLive(api: string, live: Live | undefined): void {
  if (live && !live.a.active) violate(api, live.real)
}

/**
 * Checks one path-or-descriptor argument. Returns the allowance that covers a protected path (so
 * an opener can track the descriptor it returns), or undefined when the path is not protected.
 */
function check(api: string, arg: unknown): Live | undefined {
  if (state.depth > 0) return undefined
  if (typeof arg === 'number') {
    checkLive(api, state.fds.get(arg))
    return undefined
  }
  if (arg !== null && typeof arg === 'object' && !Buffer.isBuffer(arg) && !(arg instanceof URL)) {
    checkLive(api, state.handles.get(arg)) // a FileHandle passed to promises.readFile
    return undefined
  }
  const p = pathOf(arg)
  if (p === undefined) return undefined
  const real = canon(p)
  if (!protectedPath(real)) return undefined
  const a = allowed(real)
  if (a) return { a, real }
  return violate(api, real)
}

type Fn = (...a: unknown[]) => unknown

function wrapSync(target: Record<string, unknown>, name: string): void {
  const orig = target[name] as Fn | undefined
  if (typeof orig !== 'function') return
  target[name] = function (this: unknown, ...a: unknown[]) {
    const live = check(name, a[0])
    state.depth++
    try {
      const out = orig.apply(this, a)
      if (name === 'openSync' && typeof out === 'number') {
        if (live) state.fds.set(out, live)
        else state.fds.delete(out) // a reused descriptor number is no longer tracked
      }
      return out
    } finally {
      state.depth--
    }
  }
}

/** Descriptor-first APIs (readSync, read, readv, readvSync) and close: arg 0 is the fd. */
function wrapFd(target: Record<string, unknown>, name: string, closes = false): void {
  const orig = target[name] as Fn | undefined
  if (typeof orig !== 'function') return
  target[name] = function (this: unknown, ...a: unknown[]) {
    if (closes) {
      if (typeof a[0] === 'number') state.fds.delete(a[0])
    } else if (state.depth === 0) {
      checkLive(name, typeof a[0] === 'number' ? state.fds.get(a[0]) : undefined)
    }
    return orig.apply(this, a)
  }
}

// Callback and constructor-style APIs: the original re-enters patched functions later, in other
// ticks, so no depth guard; duplicates are collapsed in the analysis.
function wrapPlain(target: Record<string, unknown>, name: string): void {
  const orig = target[name] as Fn | undefined
  if (typeof orig !== 'function') return
  target[name] = function (this: unknown, ...a: unknown[]) {
    const live = check(name, a[0])
    if (name === 'createReadStream') {
      const fd = (a[1] as { fd?: unknown } | undefined)?.fd
      if (typeof fd === 'number' && state.depth === 0) checkLive(name, state.fds.get(fd))
    }
    if (name === 'open') {
      const i = a.findIndex((x) => typeof x === 'function')
      if (i >= 0) {
        const cb = a[i] as (...r: unknown[]) => unknown
        a[i] = (err: unknown, fd: unknown, ...rest: unknown[]) => {
          if (!err && typeof fd === 'number') {
            if (live) state.fds.set(fd, live)
            else state.fds.delete(fd)
          }
          return cb(err, fd, ...rest)
        }
      }
    }
    return orig.apply(this, a)
  }
}

const HANDLE_ASYNC = ['read', 'readFile', 'readv']
const HANDLE_SYNC = ['createReadStream', 'readLines']

function trackHandle(h: object, live: Live): void {
  state.handles.set(h, live)
  const t = h as Record<string, unknown>
  for (const m of [...HANDLE_ASYNC, ...HANDLE_SYNC]) {
    const orig = t[m] as Fn | undefined
    if (typeof orig !== 'function') continue
    t[m] = function (this: unknown, ...a: unknown[]) {
      try {
        checkLive(`FileHandle.${m}`, live)
      } catch (e) {
        if (HANDLE_SYNC.includes(m)) throw e
        return Promise.reject(e)
      }
      return orig.apply(this, a)
    }
  }
}

function wrapPromise(target: Record<string, unknown>, name: string, tracks = false): void {
  const orig = target[name] as Fn | undefined
  if (typeof orig !== 'function') return
  target[name] = function (this: unknown, ...a: unknown[]) {
    let live: Live | undefined
    try {
      live = check(name, a[0])
    } catch (e) {
      return Promise.reject(e)
    }
    const out = orig.apply(this, a)
    if (tracks && live && out && typeof (out as Promise<object>).then === 'function') {
      return (out as Promise<object>).then((h) => {
        trackHandle(h, live as Live)
        return h
      })
    }
    return out
  }
}

const SYNC = ['readFileSync', 'openSync', 'copyFileSync', 'cpSync']
const PLAIN = ['readFile', 'open', 'createReadStream', 'copyFile', 'cp']
const PROMISE = ['openAsBlob']
const PROMISES = ['readFile', 'copyFile', 'cp']
const FD_FIRST = ['readSync', 'read', 'readv', 'readvSync']

function install(): void {
  const f = fs as unknown as Record<string, unknown>
  for (const n of SYNC) wrapSync(f, n)
  for (const n of PLAIN) wrapPlain(f, n)
  for (const n of PROMISE) wrapPromise(f, n)
  const fp = fs.promises as unknown as Record<string, unknown>
  for (const n of PROMISES) wrapPromise(fp, n)
  wrapPromise(fp, 'open', true)
  for (const n of FD_FIRST) wrapFd(f, n)
  wrapFd(f, 'closeSync', true)
  wrapFd(f, 'close', true)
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
