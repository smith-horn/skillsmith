/**
 * SMI-7365 — find pipes into readers that can exit before reading all input.
 *
 * Under `set -o pipefail`, `producer | reader` fails with the producer's
 * SIGPIPE status (141) when the reader exits early and the producer is still
 * writing (SMI-7363). This scanner keeps the known shapes of that hazard out
 * of the smoke-prod scripts. It is a text scanner, not a shell: see
 * Residuals below.
 *
 * Two stages:
 *
 * - A small shell lexer. It turns the source into words and operators with
 *   line numbers. A word keeps its concatenated parts with the quotes
 *   removed, so `-'q'` is the word `-q`, which is what the program receives.
 *   `'…'`, `"…"` (a backslash escapes only `$`, `` ` ``, `"`, `\` and
 *   newline), `$'…'` and `${…}` (quoted runs skipped while counting braces)
 *   are part of a word. `|`, `|&`, `||`, `&&`, `;`, `&`, `(`, `)`, `$(` and
 *   newline end a word. `#` at the start of a word, outside quotes, starts a
 *   comment. A backslash-newline is removed, even inside a word.
 * - A per-pipe parse. After each `|` or `|&` (and any newlines), the next
 *   simple command's wrappers (`command`, `env`, `exec`, `nohup`, `stdbuf`,
 *   `time`, `builtin`) are skipped by their own option grammar, honouring
 *   `--`. The next word's basename is the reader, and a per-reader argv rule
 *   decides whether it exits early: `head` always; `grep -q/-m/-l` as an
 *   option, by position (not `-L`: measured, it never stops early); `sed`
 *   with a `q`/`Q` command; `awk` whose program uses `exit` or `nextfile`
 *   outside strings, regexp literals and comments.
 *
 * Residuals (not seen): pipes hidden in strings, heredocs, aliases, functions
 * or `eval`; `env -S '…'`; `xargs head`; `sh -c '…'`; a subshell reader
 * `( head )`; a compound reader (`{ head; }`, `! grep -q`, `if grep -q …`); a
 * pipe inside a double-quoted substitution (`x="$(cat f | head -n1)"`); an awk
 * program read with `-f`; readers outside the list above. Behaviour tests
 * cover with_retry and the skip-marker helper; the other here-string sites
 * rest on measured equivalence (SMI-7365). This guard keeps the known shapes out.
 */

export interface Token {
  t: 'w' | 'op'
  v: string
  line: number
}

export interface EarlyExitPipe {
  line: number
  reader: string
}

const countNewlines = (s: string): number => s.split('\n').length - 1

// A double-quoted run starting at src[start] === '"'. Returns its decoded
// text, the index just past the closing quote and the newlines it spans.
function readDoubleQuoted(src: string, start: number): { text: string; end: number; nl: number } {
  let j = start + 1
  let text = ''
  let nl = 0
  while (j < src.length && src.charAt(j) !== '"') {
    const ch = src.charAt(j)
    if (ch === '\\' && j + 1 < src.length) {
      const n = src.charAt(j + 1)
      if (n === '\n') {
        nl++
        j += 2
        continue
      }
      if ('$`"\\'.includes(n)) {
        text += n
        j += 2
        continue
      }
      text += '\\'
      j++
      continue
    }
    if (ch === '\n') nl++
    text += ch
    j++
  }
  return { text, end: j + 1, nl }
}

// The index of the `}` closing a `${` at src[start] === '$', skipping quoted
// runs so a quoted `}` does not end it.
function braceExpansionEnd(src: string, start: number): number {
  let depth = 0
  let j = start + 1
  for (; j < src.length; j++) {
    const ch = src.charAt(j)
    if (ch === '\\') {
      j++
      continue
    }
    if (ch === "'") {
      const e = src.indexOf("'", j + 1)
      j = e < 0 ? src.length : e
      continue
    }
    if (ch === '"') {
      let e = j + 1
      while (e < src.length && src.charAt(e) !== '"') {
        if (src.charAt(e) === '\\') e++
        e++
      }
      j = e
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) break
  }
  return j
}

export function lex(src: string): Token[] {
  const toks: Token[] = []
  let i = 0
  let line = 1
  let word: { v: string; line: number } | null = null
  const flush = (): void => {
    if (word !== null) {
      toks.push({ t: 'w', v: word.v, line: word.line })
      word = null
    }
  }
  const op = (v: string): void => {
    flush()
    toks.push({ t: 'op', v, line })
  }
  while (i < src.length) {
    const c = src.charAt(i)
    const next = src.charAt(i + 1)
    if (c === '\\' && next === '\n') {
      i += 2
      line++
      continue
    }
    if (c === '\n') {
      op('\n')
      line++
      i++
      continue
    }
    if (c === ' ' || c === '\t') {
      flush()
      i++
      continue
    }
    if (c === '#' && word === null) {
      while (i < src.length && src.charAt(i) !== '\n') i++
      continue
    }
    if (c === '|' && (next === '|' || next === '&')) {
      op(c + next)
      i += 2
      continue
    }
    if (c === '&' && next === '&') {
      op('&&')
      i += 2
      continue
    }
    if (c === '|' || c === '&' || c === ';' || c === '(' || c === ')') {
      op(c)
      i++
      continue
    }
    if (c === '$' && next === '(') {
      op('(')
      i += 2
      continue
    }
    const w: { v: string; line: number } = word ?? { v: '', line }
    word = w
    if (c === "'") {
      const j = src.indexOf("'", i + 1)
      const e = j < 0 ? src.length : j
      w.v += src.slice(i + 1, e)
      line += countNewlines(src.slice(i, e))
      i = e + 1
      continue
    }
    if (c === '"') {
      const dq = readDoubleQuoted(src, i)
      w.v += dq.text
      line += dq.nl
      i = dq.end
      continue
    }
    if (c === '$' && next === "'") {
      const j = src.indexOf("'", i + 2)
      const e = j < 0 ? src.length : j
      w.v += src.slice(i + 2, e)
      i = e + 1
      continue
    }
    if (c === '$' && next === '{') {
      const j = braceExpansionEnd(src, i)
      w.v += src.slice(i, j + 1)
      i = j + 1
      continue
    }
    if (c === '\\') {
      w.v += next
      i += 2
      continue
    }
    w.v += c
    i++
  }
  flush()
  return toks
}

// Wrapper grammars: given the words after the wrapper's name, return how many
// to skip, or a negative number when the form doesn't execute a reader we can
// see (`command -v`, `env -S`).
type Wrapper = (ws: string[]) => number

const WRAPPERS: Record<string, Wrapper> = {
  command: (ws) => {
    for (let k = 0; k < ws.length; k++) {
      const w = ws[k] ?? ''
      if (w === '--') return k + 1
      if (w === '-p') continue
      if (/^-[pvV]+$/.test(w)) return /[vV]/.test(w) ? -1 : k + 1
      return k
    }
    return ws.length
  },
  builtin: () => 0,
  nohup: (ws) => (ws[0] === '--' ? 1 : 0),
  exec: (ws) => {
    let k = 0
    while (k < ws.length) {
      const w = ws[k] ?? ''
      if (w === '--') return k + 1
      if (w === '-a') k += 2
      else if (/^-[cl]+$/.test(w)) k++
      else break
    }
    return k
  },
  env: (ws) => {
    let k = 0
    while (k < ws.length) {
      const w = ws[k] ?? ''
      if (w === '--') return k + 1
      if (/^-[i0v]+$/.test(w) || /^--(ignore-environment|null|debug)$/.test(w)) k++
      else if (w === '-u' || w === '-C' || w === '--unset' || w === '--chdir') k += 2
      else if (/^-u.|^-C.|^--unset=|^--chdir=/.test(w)) k++
      else if (/^-S|^--split-string/.test(w)) return -2
      else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) k++
      else break
    }
    return k
  },
  stdbuf: (ws) => {
    let k = 0
    while (k < ws.length) {
      const w = ws[k] ?? ''
      if (w === '--') return k + 1
      if (/^-[ioe]$/.test(w)) k += 2
      else if (/^-[ioe].|^--(input|output|error)=/.test(w)) k++
      else break
    }
    return k
  },
  time: (ws) => {
    let k = 0
    while (k < ws.length) {
      const w = ws[k] ?? ''
      if (w === '--') return k + 1
      if (/^-[fo]$/.test(w) || w === '--format' || w === '--output') k += 2
      else if (
        /^-[pav]+$/.test(w) ||
        /^--(format|output)=|^--(append|verbose|portability)$/.test(w)
      )
        k++
      else break
    }
    return k
  },
}

// grep: early exit if -q/-m/-l (or --quiet, --silent, --max-count,
// --files-with-matches) is given as an option, parsed by position. Not -s: in
// GNU grep it is --no-messages, not quiet. Not -L: measured, it never stops
// early (SMI-7365 owner decision 4).
const GREP_TAKES_ARG = new Set(['e', 'f', 'm', 'A', 'B', 'C', 'd', 'D'])
function grepExitsEarly(args: string[]): boolean {
  for (let k = 0; k < args.length; k++) {
    const w = args[k] ?? ''
    if (w === '--') return false
    if (/^--(quiet|silent|files-with-matches)$/.test(w) || /^--max-count(=|$)/.test(w)) return true
    if (/^--(regexp|file|context|after-context|before-context)$/.test(w)) {
      k++
      continue
    }
    if (w.startsWith('--')) continue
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

// sed: early exit if its script (-e arguments, or the first operand) has a
// q/Q command once s/// and y/// commands and # comments are removed.
function sedExitsEarly(args: string[]): boolean {
  const scripts: string[] = []
  for (let k = 0; k < args.length; k++) {
    const w = args[k] ?? ''
    if (w === '-e' || w === '--expression') {
      scripts.push(args[++k] ?? '')
      continue
    }
    if (w.startsWith('--expression=')) {
      scripts.push(w.slice('--expression='.length))
      continue
    }
    // A short cluster ending in e: the rest of the word is the script, or the next word.
    const ce = /^-[nrEsuz]*e(.*)$/.exec(w)
    if (ce) {
      const rest = ce[1] ?? ''
      scripts.push(rest !== '' ? rest : (args[++k] ?? ''))
      continue
    }
    if (/^-[nrEsuz]+$/.test(w) || w.startsWith('-i')) continue
    if (scripts.length === 0) scripts.push(w)
  }
  return scripts.some((s) => {
    const code = s
      .replace(/s(.)(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[gpIiMme0-9w]*/g, ' ')
      .replace(/y(.)(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1/g, ' ')
      .replace(/(^|[;\n])\s*#[^\n]*/g, '$1')
    return /(^|[;{}\n\s0-9$/])[qQ]\s*[0-9]*\s*($|[;}\n])/.test(code)
  })
}

// awk: early exit if the program (the first operand after -F/-v options) uses
// exit or nextfile outside string literals, regexp literals and # comments.
// A program read with -f is invisible, so not flagged.
function awkExitsEarly(args: string[]): boolean {
  let prog: string | null = null
  for (let k = 0; k < args.length; k++) {
    const w = args[k] ?? ''
    if (w === '-f') return false
    if (w === '-F' || w === '-v') {
      k++
      continue
    }
    if (/^-[Fv]./.test(w)) continue
    prog = w === '--' ? (args[k + 1] ?? null) : w
    break
  }
  if (prog === null) return false
  const code = prog
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(
      /(^|[(,{;!~&|\n]|\b(?:if|while|return)\b)(\s*)\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])*\//g,
      '$1$2//'
    )
    .replace(/#[^\n]*/g, '')
  return /\b(exit|nextfile)\b/.test(code)
}

const basename = (w: string): string => w.replace(/^.*\//, '')

function readerExitsEarly(reader: string, args: string[]): boolean {
  if (reader === 'head') return true
  if (/^[ef]?grep$/.test(reader)) return grepExitsEarly(args)
  if (reader === 'sed') return sedExitsEarly(args)
  if (/^[gm]?awk$/.test(reader)) return awkExitsEarly(args)
  return false
}

// The index of the reader word in a simple command's words, skipping
// wrappers, or -1 when there is none to see.
function readerIndex(ws: string[]): number {
  let k = 0
  while (k < ws.length) {
    // A NAME=value assignment prefix (`LC_ALL=C grep -q`) runs the next word.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[k] ?? '')) {
      k++
      continue
    }
    const wrap = WRAPPERS[basename(ws[k] ?? '')]
    if (!wrap) return k
    const skip = wrap(ws.slice(k + 1))
    if (skip < 0) return -1
    k += 1 + skip
  }
  return -1
}

/** Every pipe into an early-exit reader in `src`, with the reader's line. */
export function findEarlyExitPipes(src: string): EarlyExitPipe[] {
  const toks = lex(src)
  const out: EarlyExitPipe[] = []
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i]
    if (!tok || tok.t !== 'op' || (tok.v !== '|' && tok.v !== '|&')) continue
    let j = i + 1
    while (toks[j]?.t === 'op' && toks[j]?.v === '\n') j++
    const words: Token[] = []
    for (let k = j; toks[k]?.t === 'w'; k++) words.push(toks[k] as Token)
    const values = words.map((w) => w.v)
    const r = readerIndex(values)
    const readerTok = r < 0 ? undefined : words[r]
    if (!readerTok) continue
    const reader = basename(readerTok.v)
    if (readerExitsEarly(reader, values.slice(r + 1))) out.push({ line: readerTok.line, reader })
  }
  return out
}
