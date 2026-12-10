/**
 * Stage 1(a′) of `scripts/ruflo-host-guard.mjs` (SMI-7338): container-confined
 * ruflo work. Design: docs/internal/implementation/
 * smi-7338-ruflo-host-guard-container-confined.md §§ 2, 3 and 5 (D-7 redesign:
 * no container name certifies anything, so there is no twin-exec allow and no
 * twin-name/twin-network deny).
 *
 * ALLOW (each an exact parse over the segment's RAW word tokens):
 *   - `isConfinedRufloRun` (§ 2): `docker run`/`docker container run` of the
 *     ruflo image with `--network none` exactly once, only `ruflo-scratch-*`
 *     or `skillsmith-ruflo-data` volumes, an allowlisted option set and a
 *     literal image;
 *   - the mcp-probe peel (§ 2 "Wrapper"): `node scripts/ruflo-acceptance/
 *     mcp-probe.mjs <its own options> -- <tail>`, whose tail is tested only
 *     against `isConfinedRufloRun` and `isSanctionedDockerExec`.
 * Neither allows a segment that is piped from or into another command, that
 * redirects input, or that writes output outside /tmp/ or /private/tmp/.
 * An arm either matches exactly or returns false, so a parse it does not
 * fully understand falls through to every existing check unchanged
 * (fail-closed by fall-through, plan § 2 "monotonic by construction").
 *
 * DENY (§ 3, reached only when no allow arm matched; word matches with no
 * parse that can fall through to an allow), on any segment headed by
 * `docker`/`docker-compose`:
 *   - `docker-brace`: any `{`/`}` op token — the tokenizer does not model
 *     brace expansion, so it cannot say what Docker would receive;
 *   - `volume-opts` (D-6): a `volume-opt=`/`volume-driver=` word (`--mount`),
 *     `--volume-driver`, or `volume create` with a driver option or an
 *     expanding word — any of which can turn a named volume into a host bind.
 * Checked against the raw argv, the wrapper-normalized argv (`sudo`/`env`/
 * `nice`/`timeout`/… peeled), and every argv after a `--` in an mcp-probe
 * segment, since the probe `spawn`s its tail with no shell.
 */

import { basenameOf } from './shell-command-normalize.mjs'
import { normalizeWrappersWithExec } from './ruflo-host-guard-wrappers.mjs'
import { denyWith, isSanctionedDockerExec } from './ruflo-host-guard-predicates.mjs'

const SHA_IMAGE_RE = /^sha256:[0-9a-f]{64}$/
// Docker's tag grammar: `[A-Za-z0-9_][A-Za-z0-9._-]{0,127}`.
const TAG_IMAGE_RE = /^skillsmith-ruflo(:[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?$/
// A scratch volume, or the live store (D-4 keeps the live volume in scope of
// the procedures, not this guard). No other volume: a dev volume such as
// `skillsmith_node_modules` sits beside a host bind of the repo.
const VOLUME_SRC_RE = /^(ruflo-scratch-[a-z0-9][a-z0-9_.-]*|skillsmith-ruflo-data)$/
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const TWIN_NAME_RE = /^ruflo-twin-[a-z0-9][a-z0-9-]*$/
const ENTRYPOINTS = new Set(['node', 'ls', 'cat', 'sleep'])
const RUN_FLAGS = new Set(['--rm', '--interactive', '--tty', '--detach'])
const RUN_FLAG_CLUSTER_RE = /^-[itd]+$/
const PROBE_PATHS = new Set([
  'scripts/ruflo-acceptance/mcp-probe.mjs',
  './scripts/ruflo-acceptance/mcp-probe.mjs',
])
/** Equal to `mcp-probe.mjs` `parseArgs`'s value options (a unit test compares). */
export const PROBE_OPTIONS = new Set([
  '--out',
  '--plan',
  '--canaries',
  '--timeout-ms',
  '--published-canary',
  '--published-mutant',
  '--hold-file',
  '--hold-ms',
])
/** Probe options whose value is a path the probe WRITES. */
const PROBE_WRITE_OPTIONS = new Set(['--out', '--hold-file'])
const REDIRECT_RE = /^([0-9]*)(&>>|&>|>>|>\||>&|>|<<<|<>|<&|<)(.*)$/s

/** A word the host shell would expand, or that hides a substitution. */
function isExpanding(tok) {
  return /[$`*?[]/.test(tok.value) || (tok.subs?.length ?? 0) > 0
}

const isAbsolute = (v) => v.startsWith('/')

/** A file path under /tmp/ or /private/tmp/, with no `..` segment. */
export function isTmpPath(p) {
  return /^\/(private\/)?tmp\/./.test(p) && !p.split('/').includes('..')
}

/** `-v`/`--volume` value: `<allowed-volume>:<abs-dst>[:ro|:rw]` (§ 2.3). */
function isAllowedVolume(v) {
  const parts = v.split(':')
  if (parts.length !== 2 && parts.length !== 3) return false
  if (!VOLUME_SRC_RE.test(parts[0]) || !isAbsolute(parts[1])) return false
  return parts.length === 2 || parts[2] === 'ro' || parts[2] === 'rw'
}

/**
 * Split an option word into `[name, inlineValue|undefined]`. Only a long
 * option takes the `--opt=value` spelling; a short one never does here.
 */
function splitOption(word) {
  if (word.startsWith('--')) {
    const eq = word.indexOf('=')
    if (eq !== -1) return [word.slice(0, eq), word.slice(eq + 1)]
  }
  return [word, undefined]
}

/** Per-option value check for the confined run (§ 2.3). */
const RUN_VALUE_OPTIONS = new Map([
  ['--network', (v) => v === 'none'],
  ['--net', (v) => v === 'none'],
  ['-v', isAllowedVolume],
  ['--volume', isAllowedVolume],
  ['-e', (v) => ENV_RE.test(v)],
  ['--env', (v) => ENV_RE.test(v)],
  ['-w', isAbsolute],
  ['--workdir', isAbsolute],
  ['--name', (v) => TWIN_NAME_RE.test(v)],
  ['--label', (v) => /^[^=]+=/.test(v)],
  ['--entrypoint', (v) => ENTRYPOINTS.has(v)],
])

/**
 * Walk `docker run` options from `words[start]` against the allowlist, up to
 * the first positional word. Returns `{ index, counts }` (index of that
 * positional word) or null on any unknown option, a missing or bad value, a
 * value starting with `-` (Docker would take it as the value; this guard
 * refuses to guess), or a redirect-marked word inside the option span.
 * @param {Array<{value: string, redirect?: boolean}>} words
 * @param {number} start
 */
function parseRunOptions(words, start) {
  const counts = new Map()
  let i = start
  while (i < words.length) {
    const w = words[i]
    if (w.redirect) return null
    if (!w.value.startsWith('-')) return { index: i, counts }
    if (RUN_FLAGS.has(w.value) || RUN_FLAG_CLUSTER_RE.test(w.value)) {
      i++
      continue
    }
    const [name, inline] = splitOption(w.value)
    const check = RUN_VALUE_OPTIONS.get(name)
    if (!check) return null
    let value = inline
    if (value === undefined) {
      const next = words[i + 1]
      if (next === undefined || next.redirect) return null
      value = next.value
      i += 2
    } else {
      i++
    }
    if (value.startsWith('-') || !check(value)) return null
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return null
}

/**
 * § 2 — a confined `docker run` of the ruflo image. `create` is excluded, and
 * argv[0] must be exactly `docker` (no path or case variants).
 * @param {Array<{value: string, subs?: string[], redirect?: boolean}>} words
 */
export function isConfinedRufloRun(words) {
  if (words[0]?.value !== 'docker') return false
  let start
  if (words[1]?.value === 'run') start = 2
  else if (words[1]?.value === 'container' && words[2]?.value === 'run') start = 3
  else return false
  const parsed = parseRunOptions(words, start)
  if (!parsed) return false
  const { index, counts } = parsed
  // `--network` and `--net` are one setting: exactly one occurrence across
  // both spellings (P51–P53, P60); a repeat attaches more networks.
  if ((counts.get('--network') ?? 0) + (counts.get('--net') ?? 0) !== 1) return false
  if ((counts.get('--entrypoint') ?? 0) !== 1) return false
  if ((counts.get('--name') ?? 0) > 1) return false
  const image = words[index].value
  return SHA_IMAGE_RE.test(image) || TAG_IMAGE_RE.test(image)
}

/**
 * § 2 "Wrapper" — the mcp-probe tail (the words after its `--`), or null.
 * `--out`/`--hold-file` must name a /tmp path: the probe writes them.
 * @param {Array<{value: string, redirect?: boolean}>} words
 */
export function peelMcpProbe(words) {
  if (words.length < 3 || basenameOf(words[0].value) !== 'node') return null
  if (!PROBE_PATHS.has(words[1].value)) return null
  let i = 2
  while (i < words.length) {
    const w = words[i]
    if (w.redirect) return null
    if (w.value === '--') return words.slice(i + 1)
    if (!PROBE_OPTIONS.has(w.value)) return null
    const v = words[i + 1]
    if (v === undefined || v.redirect || v.value === '--') return null
    if (PROBE_WRITE_OPTIONS.has(w.value) && !isTmpPath(v.value)) return null
    i += 2
  }
  return null
}

/**
 * Every redirect in the segment is an output redirect to a /tmp path or an
 * fd duplication (`2>&1`). Input redirects (`<`, `<<<`, `<>`, `<&`) refuse.
 * @param {Array<{value: string, redirect?: boolean}>} words all word tokens
 */
export function redirectsAreSafe(words) {
  for (let i = 0; i < words.length; i++) {
    if (!words[i].redirect) continue
    const m = REDIRECT_RE.exec(words[i].value)
    if (!m) return false
    const op = m[2]
    let target = m[3]
    if (target === '') {
      const next = words[i + 1]
      if (next === undefined || !next.redirect) return false
      target = next.value
      i++
    }
    if (op.startsWith('<')) return false
    if (op === '>&' && /^([0-9]+-?|-)$/.test(target)) continue
    if (!isTmpPath(target)) return false
  }
  return true
}

/** Allow when `words` (the probe tail) is a confined run or the sanctioned exec. */
function isAllowedTail(words) {
  return (
    isConfinedRufloRun(words) ||
    isSanctionedDockerExec(words.filter((w) => !w.redirect).map((w) => w.value))
  )
}

/**
 * D-6 (`volume-opts`): after `volume create`, any `--opt`/`--driver` (bare
 * or `=`), any short `-o`/`-d` (bare, glued or `=`), or any expanding word
 * (a host value starting with `-` is parsed as an option even when quoted).
 * `--label k=v` and a literal name stay allowed.
 * @param {Array<{value: string, subs?: string[]}>} rest words after `create`
 */
function checkVolumeCreateOptions(rest) {
  for (const w of rest) {
    const v = w.value.toLowerCase()
    if (/^--(opt|driver)(=|$)/.test(v) || /^-[od]/.test(v) || isExpanding(w)) {
      return denyWith('volume-opts', `docker volume create … ${w.value}`)
    }
  }
  return null
}

/**
 * § 3 deny arms over one argv of `{value, subs}` words.
 * @param {Array<{value: string, subs?: string[]}>} words
 * @param {boolean} hasBrace the segment carries a `{`/`}` op token
 */
function checkDockerDenyArms(words, hasBrace) {
  const head = words[0] && basenameOf(words[0].value).toLowerCase()
  if (head !== 'docker' && head !== 'docker-compose') return null
  if (hasBrace) return denyWith('docker-brace', 'a `{`/`}` brace expression in a docker command')
  const lower = words.map((w) => w.value.toLowerCase())
  for (let i = 1; i < lower.length; i++) {
    const v = lower[i]
    if (v.includes('volume-opt=') || v.includes('volume-driver=')) {
      return denyWith('volume-opts', words[i].value)
    }
    if (v === '--volume-driver' || v.startsWith('--volume-driver=')) {
      return denyWith('volume-opts', words[i].value)
    }
    if (head === 'docker' && v === 'volume' && lower[i + 1] === 'create') {
      const optsVerdict = checkVolumeCreateOptions(words.slice(i + 2))
      if (optsVerdict) return optsVerdict
    }
  }
  return null
}

/**
 * Stage 1(a′) entry point. Returns `null` (segment allowed — same contract
 * as `isSanctionedDockerExec`'s early return), a deny verdict, or
 * `undefined` (no opinion: continue the existing pipeline).
 * @param {Array<{type: string, value?: string, subs?: string[], redirect?: boolean}>} segmentTokens
 * @param {Array<{precedingOp: string|null}>} [segments] every segment of the command
 * @param {number} [segmentIndex] this segment's index into `segments`
 */
export function checkContainerConfinedStage(segmentTokens, segments = [], segmentIndex = 0) {
  const allWords = segmentTokens.filter((t) => t.type === 'word')
  const words = allWords.filter((t) => !t.redirect)
  if (words.length === 0) return undefined
  const probeTail = peelMcpProbe(allWords)

  // Allow arms: only a segment of plain, unexpanded words (no op or heredoc
  // token, no `$`/backtick/glob/substitution in any word — § 2.2), not piped
  // from or into another command, whose redirects stay under /tmp.
  const piped =
    segments[segmentIndex]?.precedingOp === '|' || segments[segmentIndex + 1]?.precedingOp === '|'
  const plain =
    !piped &&
    segmentTokens.every((t) => t.type === 'word') &&
    !allWords.some((t) => isExpanding(t)) &&
    redirectsAreSafe(allWords)
  if (plain && isConfinedRufloRun(allWords)) return null
  if (plain && probeTail && isAllowedTail(probeTail)) return null

  const hasBrace = segmentTokens.some(
    (t) => t.type === 'op' && (t.value === '{' || t.value === '}')
  )
  const rawDeny = checkDockerDenyArms(words, hasBrace)
  if (rawDeny) return rawDeny
  const { argv } = normalizeWrappersWithExec(words.map((w) => w.value))
  const normalizedDeny = checkDockerDenyArms(
    argv.map((value) => ({ value, subs: [] })),
    hasBrace
  )
  if (normalizedDeny) return normalizedDeny
  if (PROBE_PATHS.has(words[1]?.value ?? '')) {
    for (let j = 2; j < words.length; j++) {
      if (words[j].value !== '--') continue
      const tailDeny = checkDockerDenyArms(words.slice(j + 1), hasBrace)
      if (tailDeny) return tailDeny
    }
  }
  return undefined
}
