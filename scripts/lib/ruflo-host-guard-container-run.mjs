/**
 * Stage 1(a′) of `scripts/ruflo-host-guard.mjs` (SMI-7338): container-confined
 * ruflo work. Design: docs/internal/implementation/
 * smi-7338-ruflo-host-guard-container-confined.md §§ 2, 3 and 5.
 *
 * Three ALLOW arms, each an exact parse over the segment's RAW word tokens:
 *   - `isConfinedRufloRun` (§ 2): `docker run`/`docker container run` of the
 *     ruflo image, `--network none` exactly once, named volumes only, an
 *     allowlisted option set, a literal image;
 *   - `isTwinExec` (§ 3a i): `docker exec` into a `ruflo-twin-<id>` container;
 *   - the mcp-probe peel (§ 2 "Wrapper"): `node scripts/ruflo-acceptance/
 *     mcp-probe.mjs <its own options> -- <tail>`, whose tail is tested only
 *     against the two arms above and `isSanctionedDockerExec`.
 * An arm either matches exactly or returns false, so a parse it does not
 * fully understand falls through to every existing check unchanged
 * (fail-closed by fall-through, plan § 2 "monotonic by construction").
 *
 * Three DENY arms (§ 3a ii–iv, plus D-6), reached only when no allow arm matched. They
 * deny by word match with no parse that can fall through to an allow:
 *   - `twin-network`: `network` immediately followed by `connect`, anywhere;
 *   - `twin-name`: any `rename` word, or a `--name`/`--name=` value that
 *     starts `ruflo-twin-` or carries an expansion;
 *   - `volume-opts` (owner decision D-6): `volume create` with a driver
 *     option, which can turn a named volume into a host bind.
 * They are checked against the raw argv, the wrapper-normalized argv
 * (`sudo`/`env`/`nice`/`timeout`/… peeled), and an mcp-probe tail, since the
 * probe `spawn`s its tail with no shell.
 */

import { basenameOf } from './shell-command-normalize.mjs'
import { normalizeWrappersWithExec } from './ruflo-host-guard-wrappers.mjs'
import { denyWith, isSanctionedDockerExec } from './ruflo-host-guard-predicates.mjs'

const SHA_IMAGE_RE = /^sha256:[0-9a-f]{64}$/
const TAG_IMAGE_RE = /^skillsmith-ruflo(:[A-Za-z0-9._-]{1,128})?$/
// Docker's named-volume grammar (at least two characters), which also keeps
// a Windows drive letter (`-v C:/x`) from parsing as a volume name.
const VOLUME_SRC_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]+$/
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const TWIN_NAME_RE = /^ruflo-twin-[a-z0-9][a-z0-9-]*$/
const ENTRYPOINTS = new Set(['node', 'ls', 'cat', 'sleep'])
const RUN_FLAGS = new Set(['--rm', '--interactive', '--tty', '--detach'])
const RUN_FLAG_CLUSTER_RE = /^-[itd]+$/
const EXEC_FLAGS = new Set(['--interactive', '--tty'])
const EXEC_FLAG_CLUSTER_RE = /^-[it]+$/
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

/** A word the host shell would expand, or that hides a substitution. */
function isExpanding(tok) {
  return /[$`*?[]/.test(tok.value) || (tok.subs?.length ?? 0) > 0
}

const isAbsolute = (v) => v.startsWith('/')

/** `-v`/`--volume` value: `<named-volume>:<abs-dst>[:ro|:rw]` (§ 2.3). */
function isNamedVolume(v) {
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
  ['-v', isNamedVolume],
  ['--volume', isNamedVolume],
  ['-e', (v) => ENV_RE.test(v)],
  ['--env', (v) => ENV_RE.test(v)],
  ['-w', isAbsolute],
  ['--workdir', isAbsolute],
  ['--name', (v) => TWIN_NAME_RE.test(v)],
  ['--label', (v) => /^[^=]+=/.test(v)],
  ['--entrypoint', (v) => ENTRYPOINTS.has(v)],
])

const EXEC_VALUE_OPTIONS = new Map([
  ['-e', (v) => ENV_RE.test(v)],
  ['--env', (v) => ENV_RE.test(v)],
  ['-w', isAbsolute],
  ['--workdir', isAbsolute],
])

/**
 * Walk docker options from `words[start]` against an allowlist, up to the
 * first positional word. Returns `{ index, counts }` (index of that
 * positional word) or null on any unknown option, missing or bad value, or a
 * redirect-marked word inside the option span.
 * @param {Array<{value: string, redirect?: boolean}>} words
 * @param {number} start
 * @param {{flags: Set<string>, cluster: RegExp, values: Map<string, Function>}} grammar
 */
function parseOptionSpan(words, start, grammar) {
  const counts = new Map()
  let i = start
  while (i < words.length) {
    const w = words[i]
    if (w.redirect) return null
    if (!w.value.startsWith('-')) return { index: i, counts }
    if (grammar.flags.has(w.value) || grammar.cluster.test(w.value)) {
      i++
      continue
    }
    const [name, inline] = splitOption(w.value)
    const check = grammar.values.get(name)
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
    if (!check(value)) return null
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return null
}

const RUN_GRAMMAR = { flags: RUN_FLAGS, cluster: RUN_FLAG_CLUSTER_RE, values: RUN_VALUE_OPTIONS }
const EXEC_GRAMMAR = {
  flags: EXEC_FLAGS,
  cluster: EXEC_FLAG_CLUSTER_RE,
  values: EXEC_VALUE_OPTIONS,
}

const isDockerHead = (w) => w !== undefined && basenameOf(w.value).toLowerCase() === 'docker'

/**
 * § 2 — a confined `docker run` of the ruflo image. `create` is excluded.
 * @param {Array<{value: string, subs?: string[], redirect?: boolean}>} words
 */
export function isConfinedRufloRun(words) {
  if (!isDockerHead(words[0])) return false
  let start
  if (words[1]?.value === 'run') start = 2
  else if (words[1]?.value === 'container' && words[2]?.value === 'run') start = 3
  else return false
  const parsed = parseOptionSpan(words, start, RUN_GRAMMAR)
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
 * § 3a (i) — `docker exec [-i|-t|-e N=V|-w /abs] ruflo-twin-<id> <cmd…>`.
 * @param {Array<{value: string, subs?: string[], redirect?: boolean}>} words
 */
export function isTwinExec(words) {
  if (!isDockerHead(words[0]) || words[1]?.value !== 'exec') return false
  const parsed = parseOptionSpan(words, 2, EXEC_GRAMMAR)
  if (!parsed) return false
  if (!TWIN_NAME_RE.test(words[parsed.index].value)) return false
  return words.slice(parsed.index + 1).some((w) => !w.redirect)
}

/**
 * § 2 "Wrapper" — the mcp-probe tail (the words after its `--`), or null.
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
    i += 2
  }
  return null
}

/** Allow when `words` (a full argv) is one of the three tail shapes. */
function isAllowedTail(words) {
  return (
    isConfinedRufloRun(words) ||
    isTwinExec(words) ||
    isSanctionedDockerExec(words.filter((w) => !w.redirect).map((w) => w.value))
  )
}

/**
 * SMI-7338 D-6 (`volume-opts`): a named volume is only a host-free mount if
 * it was created without driver options — `docker volume create -o type=none
 * -o o=bind -o device=/ v` makes `-v v:/host` a host bind. Denies, after
 * `volume create`, any `--opt`/`--driver` (bare or `=`), any short `-o`/`-d`
 * (bare, glued or `=`), and any expanding word (a host value starting with
 * `-` is parsed as an option even when quoted). `--label k=v` and a literal
 * name stay allowed.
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
 * § 3a (ii)–(iv): deny arms over one argv of `{value, subs}` words, plus
 * D-6's `volume create` option arm (`checkVolumeCreateOptions`).
 * @param {Array<{value: string, subs?: string[]}>} words
 */
function checkTwinDenyArms(words) {
  const head = words[0] && basenameOf(words[0].value).toLowerCase()
  if (head !== 'docker' && head !== 'docker-compose') return null
  const lower = words.map((w) => w.value.toLowerCase())
  for (let i = 1; i < lower.length; i++) {
    if (head === 'docker' && lower[i] === 'network' && lower[i + 1] === 'connect') {
      return denyWith('twin-network', 'network connect')
    }
    if (head === 'docker' && lower[i] === 'rename') return denyWith('twin-name', 'rename')
    if (head === 'docker' && lower[i] === 'volume' && lower[i + 1] === 'create') {
      const optsVerdict = checkVolumeCreateOptions(words.slice(i + 2))
      if (optsVerdict) return optsVerdict
    }
    let nameTok
    if (lower[i] === '--name') nameTok = words[i + 1]
    else if (lower[i].startsWith('--name=')) {
      nameTok = { value: words[i].value.slice('--name='.length), subs: words[i].subs }
    }
    if (nameTok && (/^ruflo-twin-/i.test(nameTok.value) || isExpanding(nameTok))) {
      return denyWith('twin-name', `--name ${nameTok.value}`)
    }
  }
  return null
}

/**
 * Stage 1(a′) entry point. Returns `null` (segment allowed — same contract
 * as `isSanctionedDockerExec`'s early return), a deny verdict, or
 * `undefined` (no opinion: continue the existing pipeline).
 * @param {Array<{type: string, value?: string, subs?: string[], redirect?: boolean}>} segmentTokens
 */
export function checkContainerConfinedStage(segmentTokens) {
  const allWords = segmentTokens.filter((t) => t.type === 'word')
  const words = allWords.filter((t) => !t.redirect)
  if (words.length === 0) return undefined
  const probeTail = peelMcpProbe(allWords)

  // Allow arms: only for a segment that is nothing but plain, unexpanded
  // words (no brace/paren op, no heredoc, no `$`/backtick/glob/substitution
  // in any word, redirect targets included — § 2.2).
  const plain =
    segmentTokens.every((t) => t.type === 'word') && !allWords.some((t) => isExpanding(t))
  if (plain && (isConfinedRufloRun(allWords) || isTwinExec(allWords))) return null
  if (plain && probeTail && isAllowedTail(probeTail)) return null

  const rawDeny = checkTwinDenyArms(words)
  if (rawDeny) return rawDeny
  const { argv } = normalizeWrappersWithExec(words.map((w) => w.value))
  const normalizedDeny = checkTwinDenyArms(argv.map((value) => ({ value, subs: [] })))
  if (normalizedDeny) return normalizedDeny
  if (probeTail) {
    const tailDeny = checkTwinDenyArms(probeTail.filter((w) => !w.redirect))
    if (tailDeny) return tailDeny
  }
  return undefined
}
