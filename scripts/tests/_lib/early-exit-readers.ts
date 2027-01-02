/**
 * SMI-7365 — the per-reader argv rules of the early-exit pipe scanner
 * (`early-exit-pipe-scanner.ts`, which holds the lexer and the Residuals).
 * Each rule gets the words after the reader's name, with quotes removed and
 * redirections dropped, and says whether that reader can exit before reading
 * all of its input.
 */

// A long option's argument: none, required (the next word when there is no
// `=`), or optional (only ever attached with `=`).
type LongArg = 'n' | 'r' | 'o'
type LongTable = Record<string, [arg: LongArg, canonical?: string]>

/**
 * Resolve `--name` or `--name=value` the way getopt_long does: an exact name
 * wins, otherwise a prefix must pick out one option (names that share a
 * canonical option, like `color`/`colour`, count as one). Returns null for an
 * unknown or ambiguous name: the program rejects it and exits before reading.
 */
export function resolveLong(
  word: string,
  table: LongTable
): { name: string; arg: LongArg; attached: boolean } | null {
  const eq = word.indexOf('=')
  const given = eq < 0 ? word.slice(2) : word.slice(2, eq)
  const hit = (n: string) => {
    const [arg, canonical] = table[n] ?? ['n']
    return { name: canonical ?? n, arg, attached: eq >= 0 }
  }
  const known = Object.keys(table)
  if (given === '') return null
  if (known.includes(given)) return hit(given)
  const found = known.filter((n) => n.startsWith(given))
  const names = new Set(found.map((n) => hit(n).name))
  return names.size === 1 ? hit(found[0] ?? '') : null
}

// GNU grep 3.8's long options.
const GREP_LONG: LongTable = {
  'after-context': ['r'],
  'basic-regexp': ['n'],
  'before-context': ['r'],
  binary: ['n'],
  'binary-files': ['r'],
  'byte-offset': ['n'],
  color: ['o'],
  colour: ['o', 'color'],
  context: ['r'],
  count: ['n'],
  'dereference-recursive': ['n'],
  devices: ['r'],
  directories: ['r'],
  exclude: ['r'],
  'exclude-dir': ['r'],
  'exclude-from': ['r'],
  'extended-regexp': ['n'],
  file: ['r'],
  'files-with-matches': ['n'],
  'files-without-match': ['n'],
  'fixed-regexp': ['n'],
  'fixed-strings': ['n'],
  'group-separator': ['r'],
  help: ['n'],
  'ignore-case': ['n'],
  include: ['r'],
  'initial-tab': ['n'],
  'invert-match': ['n'],
  label: ['r'],
  'line-buffered': ['n'],
  'line-number': ['n'],
  'line-regexp': ['n'],
  'max-count': ['r'],
  'no-filename': ['n'],
  'no-group-separator': ['n'],
  'no-ignore-case': ['n'],
  'no-messages': ['n'],
  null: ['n'],
  'null-data': ['n'],
  'only-matching': ['n'],
  'perl-regexp': ['n'],
  quiet: ['n'],
  recursive: ['n'],
  regexp: ['r'],
  silent: ['n'],
  text: ['n'],
  'unix-byte-offsets': ['n'],
  version: ['n'],
  'with-filename': ['n'],
  'word-regexp': ['n'],
}
const GREP_LONG_EARLY = new Set(['quiet', 'silent', 'files-with-matches', 'max-count'])

// grep: early exit if -q/-m/-l (or --quiet, --silent, --max-count,
// --files-with-matches, or a unique prefix of one) is given as an option,
// parsed by position. Not -s: in GNU grep it is --no-messages, not quiet. Not
// -L: measured, it never stops early (SMI-7365 owner decision 4). An unknown
// or ambiguous long option (`--files-with`) makes grep exit 2 before it
// reads, so it is not flagged.
const GREP_TAKES_ARG = new Set(['e', 'f', 'm', 'A', 'B', 'C', 'd', 'D'])
export function grepExitsEarly(args: string[]): boolean {
  for (let k = 0; k < args.length; k++) {
    const w = args[k] ?? ''
    if (w === '--') return false
    if (w.startsWith('--')) {
      const opt = resolveLong(w, GREP_LONG)
      if (!opt) return false
      if (GREP_LONG_EARLY.has(opt.name)) return true
      if (opt.arg === 'r' && !opt.attached) k++
      continue
    }
    if (!/^-[^-]/.test(w)) continue // an operand: the pattern or a file
    for (let p = 1; p < w.length; p++) {
      const ch = w.charAt(p)
      if ('qml'.includes(ch)) return true
      if (GREP_TAKES_ARG.has(ch)) {
        if (p === w.length - 1) k++
        break
      }
    }
  }
  return false
}

// GNU sed 4.9's long options.
const SED_LONG: LongTable = {
  binary: ['n'],
  debug: ['n'],
  expression: ['r'],
  file: ['r'],
  'follow-symlinks': ['n'],
  help: ['n'],
  'in-place': ['o'],
  'line-length': ['r'],
  'null-data': ['n', 'z'],
  posix: ['n'],
  quiet: ['n', 'n'],
  'regexp-extended': ['n'],
  sandbox: ['n'],
  separate: ['n'],
  silent: ['n', 'n'],
  unbuffered: ['n'],
  version: ['n'],
  'zero-terminated': ['n', 'z'],
}

// A q/Q command: after an address (a line number, `$`, or a /regexp/ with
// optional I/M flags), an optional `!`, or a command separator.
const SED_Q = /(^|[;{}\n\s0-9$!]|\/[IM]*)[qQ]\s*[0-9]*\s*($|[;}\n])/

// sed: early exit if its script (-e arguments, or the first operand) has a
// q/Q command once s/// and y/// commands and # comments are removed. A
// script read with -f is invisible; an unknown or ambiguous long option
// makes sed exit before it reads, so neither is flagged.
export function sedExitsEarly(args: string[]): boolean {
  const scripts: string[] = []
  let fromFile = false
  for (let k = 0; k < args.length; k++) {
    const w = args[k] ?? ''
    if (w === '--') {
      if (scripts.length === 0 && !fromFile) scripts.push(args[k + 1] ?? '')
      break
    }
    if (w.startsWith('--')) {
      const opt = resolveLong(w, SED_LONG)
      if (!opt) return false
      const value = opt.attached ? w.slice(w.indexOf('=') + 1) : undefined
      if (opt.name === 'expression') scripts.push(value ?? args[++k] ?? '')
      else if (opt.name === 'file') {
        fromFile = true
        if (value === undefined) k++
      } else if (opt.arg === 'r' && value === undefined) k++
      continue
    }
    if (/^-./.test(w)) {
      for (let p = 1; p < w.length; p++) {
        const ch = w.charAt(p)
        const rest = w.slice(p + 1)
        if (ch === 'e') scripts.push(rest !== '' ? rest : (args[++k] ?? ''))
        else if (ch === 'f' || ch === 'l') {
          if (ch === 'f') fromFile = true
          if (rest === '') k++
        } else if (ch !== 'i') continue // n r E s u z b: flags
        break // e, f, l and i take the rest of the word
      }
      continue
    }
    if (scripts.length === 0 && !fromFile) scripts.push(w)
  }
  return scripts.some((s) => {
    const code = s
      // The two alternatives never both match a backslash, so a failing match
      // cannot backtrack exponentially (CodeQL js/redos).
      .replace(/s(.)(?:\\.|(?!\1)[^\\\n])*\1(?:\\.|(?!\1)[^\\\n])*\1[gpIiMme0-9w]*/g, ' ')
      .replace(/y(.)(?:\\.|(?!\1)[^\\\n])*\1(?:\\.|(?!\1)[^\\\n])*\1/g, ' ')
      .replace(/(^|[;\n])\s*#[^\n]*/g, '$1')
    return SED_Q.test(code)
  })
}

// awk (and gawk/mawk): early exit if the program uses exit or nextfile
// outside string literals, regexp literals and # comments. The program is
// every -e/--source argument (gawk), or else the first operand once the
// -F/-v/-W/-i/-l options and their arguments are skipped. A program read
// with -f/-E/--file/--exec is invisible, so not flagged.
export function awkExitsEarly(args: string[]): boolean {
  const progs: string[] = []
  let fromFile = false
  let operand: string | null = null
  for (let k = 0; k < args.length; k++) {
    const w = args[k] ?? ''
    if (w === '--') {
      operand = args[k + 1] ?? null
      break
    }
    if (w.startsWith('--')) {
      const eq = w.indexOf('=')
      const name = eq < 0 ? w.slice(2) : w.slice(2, eq)
      const value = eq < 0 ? undefined : w.slice(eq + 1)
      if (name === 'source') progs.push(value ?? args[++k] ?? '')
      else if (name === 'file' || name === 'exec') {
        fromFile = true
        if (value === undefined) k++
      } else if (/^(assign|field-separator|include|load)$/.test(name) && value === undefined) k++
      continue
    }
    if (/^-./.test(w)) {
      const ch = w.charAt(1)
      const attached = w.length > 2
      if (ch === 'e') progs.push(attached ? w.slice(2) : (args[++k] ?? ''))
      else if (ch === 'f' || ch === 'E') {
        fromFile = true
        if (!attached) k++
      } else if ('FvWil'.includes(ch) && !attached) k++
      continue
    }
    operand = w
    break
  }
  if (progs.length === 0 && (fromFile || operand === null)) return false
  return (progs.length > 0 ? progs : [operand ?? '']).some((prog) => {
    const code = prog
      .replace(/"(?:\\.|[^"\\])*"/g, '""')
      // A '[' only ever starts a bracket class here, so the alternatives are
      // disjoint and the match is linear (CodeQL js/redos on '/' + '[]'*n). An
      // unclosed '[' is left unstripped; awk rejects such a program anyway.
      .replace(
        /(^|[(,{;!~&|\n]|\b(?:if|while|return)\b)(\s*)\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n[])*\//g,
        '$1$2//'
      )
      .replace(/#[^\n]*/g, '')
    return /\b(exit|nextfile)\b/.test(code)
  })
}
