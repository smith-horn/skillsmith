#!/usr/bin/env node
/**
 * SMI-6744 -- ruflo seed lockfile gate (plan: docs/internal/implementation/
 * smi-6744-ruflo-pin-bump.md, section 1 "Lockfile gate").
 *
 * Compares the `.packages` maps of two npm lockfiles (lockfileVersion 3) BY
 * INSTALL PATH, because a lock can hold several copies of one package name at
 * different paths. Every added / removed / changed path is listed. A path is
 * "changed" when it is present in both locks and any of its version, resolved,
 * integrity or link fields differs (a missing field compares as absent), so a
 * same-version re-resolution or tarball swap is a change too; the listing
 * shows versions and names the other fields when only they changed. A path
 * whose package name is on WATCHED_NAMES must be accepted explicitly, by exact
 * path and new version (`@removed` for a removal); unused accept specs also
 * fail. A name counts as watched after stripping a platform suffix (so the
 * platform binary of a watched native package is watched), and every package
 * in the `@ruvector/` scope plus `ruvector-core` is watched. An npm alias is
 * watched by its real package too: a line counts as watched if its install
 * path, its lock entry's `name`, or its tarball's package is. Acceptance never
 * waives registry binding: a watched added/changed line whose `resolved` is
 * is not the exact registry tarball for its name and version, or has no integrity, fails (SMI-7233); every accepted line
 * prints its resolved and integrity for the PR body.
 *
 * Usage:
 *   node scripts/ruflo-seed/lock-gate.mjs <before-lock.json> <after-lock.json> \
 *     [--accept <path>@<version>]...
 * Exit: 0 clean, 1 unaccepted watched line or unused accept, 2 usage/IO/parse
 * error (fail closed: an unparseable lock is never "no changes").
 */
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const WATCHED_NAMES = [
  'agentdb',
  'better-sqlite3',
  'sql.js',
  '@huggingface/transformers',
  '@xenova/transformers',
  'onnxruntime-node',
  'ruvector',
  '@claude-flow/memory',
  '@claude-flow/neural',
  'agentic-flow',
  'hnswlib-node',
  '@ruvector/core',
]

const MARK = 'node_modules/'

/** Every watched line's new `resolved` must sit under this registry (SMI-7233). */
export const REGISTRY_PREFIX = 'https://registry.npmjs.org/'

/** Platform suffix of a native binary package, e.g. `-linux-arm64-gnu`. */
const PLATFORM_SUFFIX =
  /-(linux|darwin|win32|freebsd)-(arm64|x64|ia32|arm)(-gnu|-musl|-msvc|-gnueabihf)?$/

/**
 * Watched = the name (platform suffix stripped) is on WATCHED_NAMES, OR it is
 * in the `@ruvector/` scope, OR it is `ruvector` or any unscoped `ruvector-*`
 * package (e.g. `ruvector-core`, `ruvector-onnx-embeddings-wasm`). The platform binary
 * copy is what actually loads at runtime, so it is watched with its parent.
 */
export function isWatched(name) {
  const base = name.replace(PLATFORM_SUFFIX, '')
  return (
    WATCHED_NAMES.includes(name) ||
    WATCHED_NAMES.includes(base) ||
    name.startsWith('@ruvector/') ||
    base === 'ruvector' ||
    base.startsWith('ruvector-')
  )
}

/**
 * The only tarball URL a watched line may carry: registry + name + '/-/' +
 * unscoped name + '-' + version + '.tgz' (scoped: @scope/pkg/-/pkg-<v>.tgz).
 * Host-only checks let another package's tarball or a wrong version through.
 */
export function expectedResolved(name, version) {
  const unscoped = name.slice(name.lastIndexOf('/') + 1)
  return `${REGISTRY_PREFIX}${name}/-/${unscoped}-${version}.tgz`
}

/** Package name = text after the LAST `node_modules/` in the install path. */
export function packageName(path) {
  const i = path.lastIndexOf(MARK)
  return i === -1 ? path : path.slice(i + MARK.length)
}

/** The package a registry tarball URL names (`.../<name>/-/...`), or null. */
export function tarballName(resolved) {
  if (typeof resolved !== 'string' || !resolved.startsWith(REGISTRY_PREFIX)) return null
  const rest = resolved.slice(REGISTRY_PREFIX.length)
  const i = rest.indexOf('/-/')
  return i > 0 ? rest.slice(0, i) : null
}

/**
 * An npm alias installs one package under another name: the install path says
 * `db-adapter`, the lock entry's `name` says `agentdb`, and so does its tarball.
 * realName is the entry's `name` (npm records it only for an alias), else the
 * path's. The line is watched if ANY of the path, `name` or tarball names is.
 */
export function identities(entries, path) {
  const names = new Set([packageName(path)])
  let realName = packageName(path)
  for (const e of entries) {
    if (!e) continue
    if (typeof e.name === 'string' && e.name !== '') {
      names.add(e.name)
      realName = e.name
    }
    const t = tarballName(e.resolved)
    if (t) names.add(t)
  }
  return { realName, names: [...names] }
}

/**
 * Pure comparison. Returns { added, removed, changed, watched, unaccepted,
 * unusedAccepts }. Each line: { kind, path, name, before, after, detail }
 * (detail: the non-version fields that changed, e.g. 'resolved/integrity', or '').
 */
export function compareLocks(beforePackages, afterPackages, acceptSpecs = []) {
  const keys = (p) => Object.keys(p).filter((k) => k !== '')
  const ver = (p, k) => (p[k] && p[k].version !== undefined ? String(p[k].version) : '?')
  const field = (p, k, f) => (p[k] && p[k][f] !== undefined ? JSON.stringify(p[k][f]) : '')
  const SIG_FIELDS = ['resolved', 'integrity', 'link']
  const added = []
  const removed = []
  const changed = []
  for (const path of keys(afterPackages)) {
    if (!Object.prototype.hasOwnProperty.call(beforePackages, path)) {
      added.push({
        kind: 'added',
        path,
        name: packageName(path),
        before: null,
        after: ver(afterPackages, path),
        detail: '',
      })
    } else {
      const before = ver(beforePackages, path)
      const after = ver(afterPackages, path)
      const diff = SIG_FIELDS.filter(
        (f) => field(beforePackages, path, f) !== field(afterPackages, path, f)
      )
      if (before !== after || diff.length) {
        changed.push({
          kind: 'changed',
          path,
          name: packageName(path),
          before,
          after,
          detail: before === after ? diff.join('/') : '',
        })
      }
    }
  }
  for (const path of keys(beforePackages)) {
    if (!Object.prototype.hasOwnProperty.call(afterPackages, path)) {
      removed.push({
        kind: 'removed',
        path,
        name: packageName(path),
        before: ver(beforePackages, path),
        after: null,
        detail: '',
      })
    }
  }
  const all = [...added, ...removed, ...changed]
  for (const l of all) {
    // The after entry's identity decides the binding; both entries' names decide watching.
    const id = identities([afterPackages[l.path], beforePackages[l.path]], l.path)
    const after = identities([afterPackages[l.path]], l.path)
    l.realName = l.kind === 'removed' ? id.realName : after.realName
    l.idNames = id.names
  }
  const watched = all.filter((l) => l.idNames.some((n) => isWatched(n)))
  const meta = (k, f) =>
    afterPackages[k] && afterPackages[k][f] !== undefined ? afterPackages[k][f] : null
  for (const l of watched) {
    if (l.kind === 'removed') continue
    l.resolved = meta(l.path, 'resolved')
    l.integrity = meta(l.path, 'integrity')
  }
  // Registry binding: independent of acceptance. resolved must be the exact
  // tarball for this name+version and integrity a non-empty string. A watched
  // install path must also hold the package of its own name: an entry at
  // node_modules/agentdb whose `name` (and tarball) say lodash is a swapped
  // package, not an alias, and fails closed.
  const nonRegistry = watched.filter(
    (l) =>
      l.kind !== 'removed' &&
      !(
        (!isWatched(packageName(l.path)) || l.realName === packageName(l.path)) &&
        l.resolved === expectedResolved(l.realName, l.after) &&
        typeof l.integrity === 'string' &&
        l.integrity !== ''
      )
  )
  const accepted = []
  const used = new Set()
  const unaccepted = []
  for (const line of watched) {
    const spec = `${line.path}@${line.kind === 'removed' ? 'removed' : line.after}`
    if (acceptSpecs.includes(spec)) {
      used.add(spec)
      accepted.push(line)
    } else unaccepted.push(line)
  }
  // A spec is used only if it matched a watched line exactly.
  const unusedAccepts = acceptSpecs.filter((s) => !used.has(s))
  return { added, removed, changed, watched, unaccepted, unusedAccepts, nonRegistry, accepted }
}

function loadPackages(file) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`cannot read/parse ${file}: ${err.message}`)
  }
  const pk = parsed && parsed.packages
  if (!pk || typeof pk !== 'object' || Array.isArray(pk)) {
    throw new Error(`${file}: missing or non-object "packages" map`)
  }
  return pk
}

export function main(argv, out = console.log, err = console.error) {
  const files = []
  const accepts = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--accept') {
      if (i + 1 >= argv.length) {
        err('usage error: --accept needs a value')
        return 2
      }
      accepts.push(argv[++i])
    } else if (argv[i].startsWith('--')) {
      err(`usage error: unknown flag ${argv[i]}`)
      return 2
    } else files.push(argv[i])
  }
  if (files.length !== 2) {
    err('usage: lock-gate.mjs <before-lock.json> <after-lock.json> [--accept <path>@<version>]...')
    return 2
  }
  let r
  try {
    r = compareLocks(loadPackages(files[0]), loadPackages(files[1]), accepts)
  } catch (e) {
    err(`lock-gate: ${e.message}`)
    return 2
  }
  const fmt = (l) =>
    `${l.path} ${l.before ?? '-'} -> ${l.after ?? '-'}${l.detail ? ` (${l.detail} changed)` : ''}`
  const show = (title, lines) => {
    out(`${title} (${lines.length}):`)
    for (const l of lines) out(`  ${fmt(l)}`)
  }
  show('added', r.added)
  show('removed', r.removed)
  show('changed', r.changed)
  out(`added ${r.added.length}, removed ${r.removed.length}, changed ${r.changed.length}`)
  for (const l of r.unaccepted) out(`UNACCEPTED ${l.kind} ${fmt(l)}`)
  for (const s of r.unusedAccepts) out(`UNUSED-ACCEPT ${s}`)
  for (const l of r.accepted) {
    if (l.kind === 'removed') out(`ACCEPTED ${l.path}@removed`)
    else out(`ACCEPTED ${l.path}@${l.after} resolved=${l.resolved} integrity=${l.integrity}`)
  }
  for (const l of r.nonRegistry) {
    out(
      `NON-REGISTRY ${l.kind} ${l.path}@${l.after} resolved=${l.resolved} integrity=${l.integrity}`
    )
  }
  return r.unaccepted.length || r.unusedAccepts.length || r.nonRegistry.length ? 1 : 0
}

// Entry check by realpath, not URL equality: a URL compare fails open (no
// output, exit 0) when the gate is invoked through a symlink.
function invokedDirectly() {
  if (!process.argv[1]) return false
  try {
    return fileURLToPath(import.meta.url) === realpathSync(process.argv[1])
  } catch {
    return false
  }
}

if (invokedDirectly()) {
  process.exit(main(process.argv.slice(2)))
}
