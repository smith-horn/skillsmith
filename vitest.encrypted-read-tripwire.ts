// SMI-7298 Wave 3 (ADR-186 section 5, plan D-2): runtime tripwire for raw reads of the git-crypt
// trees. First in sharedTestConfig.setupFiles, so it runs before any test module.
//
// Every raw read of this checkout's supabase/functions or supabase/migrations THROWS at the call,
// naming the caller, and is also recorded: a caller's try/catch cannot hide it, because afterAll
// fails the file if anything was recorded. There is no mode, no baseline, no disable variable and
// NO ALLOWANCE: nothing opens a window in which a raw read is permitted, so there is no window to
// leak a descriptor, a stream or a detached read out of. Directory listings pass (file names are
// not encrypted).
//
// The one exception is `readProtected(path): Buffer`, published on the process global below. It
// opens the path with O_NOFOLLOW, checks the descriptor is a regular file, reads to the end,
// closes, and returns the bytes: it takes no callback and returns no descriptor, handle or stream.
// The FINAL PATH COMPONENT is never followed; a symlink in a parent directory is followed (a check
// across every component would false-fail on /tmp -> /private/tmp). It is the guard's private
// channel (scripts/tests/lib/git-crypt-lock.ts `readWhole`) and not exported.
// IT DOES NOT CHECK THE LOCK: the guard checks lock state on the
// bytes it gets back. A test that deliberately calls `readProtected` from the global gets raw bytes
// with no lock check. That is a deliberate bypass of the kind ADR-186 section 4 places out of scope
// (like a hard link), not something this file defends against.
//
// Known misses (plan D-2 list; each has a fixture asserting it is NOT seen):
//   - a child process;
//   - a worker_threads worker;
//   - a hard link to a protected file (the link has its own path, so it is not under the trees);
//   - process.binding('fs'): the internal binding is not a patched function (the
//     miss-process-binding fixture covers exactly this);
//   - a function captured before install: a --require preload in the spawned run keeps the pristine
//     readFileSync (the miss-preload-captured-function fixture);
//   - a migration (or function) imported through the module loader with a Vite suffix such as ?raw:
//     measured not seen (miss-migration-raw-import); Check 80 names the static form of it;
//   - a symlink in a PARENT directory of a path handed to the guard (miss-guard-follows-parent-symlink).
// Also not covered: native modules, the module loader (Check 80 covers static imports into
// supabase/functions and supabase/migrations), another checkout.
import fs from 'node:fs'
import { dirname, join, resolve, sep, relative, basename } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { fileURLToPath as urlToPath } from 'node:url'
import { readFileSync as namedRead } from 'node:fs'
import { afterAll } from 'vitest'

const KEY = Symbol.for('skillsmith.encryptedReadTripwire')

interface Rec {
  api: string
  path: string
  caller: string
}
interface State {
  records: Rec[]
  installed: boolean
  depth: number
  roots: string[]
  /** The guard's closed read. No lock check here; see the header. */
  readProtected(path: string): Buffer
}

const g = globalThis as unknown as Record<symbol, State | undefined>
const REPO_ROOT = dirname(urlToPath(import.meta.url))
// The read flags readProtected uses: never through a symlink, never blocking on a FIFO.
const FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK

// `realpathNative` and `readdirRaw` are captured here at module level: neither is ever patched, so
// a second evaluation under --no-isolate still gets the real ones. The functions that ARE patched
// (openSync, fstatSync, readFileSync, closeSync) are captured once, in create(), onto the process
// state, because a second evaluation would otherwise capture the patched versions.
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
  const orig = {
    openSync: fs.openSync,
    fstatSync: fs.fstatSync,
    readFileSync: fs.readFileSync,
    closeSync: fs.closeSync,
  }
  const state: State = {
    records: [],
    installed: false,
    depth: 0,
    roots,
    readProtected(path) {
      state.depth++ // our own calls are not violations
      try {
        const fd = orig.openSync(path, FLAGS)
        try {
          if (!orig.fstatSync(fd).isFile()) throw new Error(`not a regular file: ${path}`)
          return orig.readFileSync(fd)
        } finally {
          orig.closeSync(fd)
        }
      } finally {
        state.depth--
      }
    },
  }
  return state
}

const state = (g[KEY] ??= create())

function protectedPath(real: string): boolean {
  return state.roots.some((r) => real === r || real.startsWith(r + sep))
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

function check(api: string, arg: unknown): void {
  if (state.depth > 0) return
  const p = pathOf(arg)
  if (p === undefined) return
  const real = canon(p)
  if (!protectedPath(real)) return
  const fr = frames()
  const rec: Rec = {
    api,
    path: relative(REPO_ROOT, real),
    caller: fr[0] ?? '<unknown>',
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
    state.depth++ // an internal re-entry into a patched function is not a second violation
    try {
      return orig.apply(this, a)
    } finally {
      state.depth--
    }
  }
}

// Callback and constructor-style APIs: the original re-enters patched functions later, in other
// ticks, so no depth guard: one call can leave a second record, and afterAll lists every record as is.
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
  try {
    // utf8 on purpose: a Buffer read re-enters the patched openSync internally and would trip
    // through a stale binding too (measured), so it cannot tell an installed tripwire from a broken one.
    namedRead(path, 'utf8')
  } catch {
    threw = true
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
