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
 *   removed, so `-'q'` is the word `-q`, which is what the program receives,
 *   and its leading unquoted text separately. `'…'`, `"…"` (a backslash
 *   escapes only `$`, `` ` ``, `"`, `\` and newline), `$'…'` and `${…}`
 *   (quoted runs skipped while counting braces) are part of a word. `|`,
 *   `|&`, `||`, `&&`, `;`, `&`, `(`, `)`, `$(`, a backtick and newline end a
 *   word; an unquoted `<` or `>` starts one, and `2>&1`, `&>f` and `>|f`
 *   stay one word. `#` at the start of a word, outside quotes, starts a
 *   comment. A backslash-newline is removed, even inside a word. A heredoc
 *   (`<<WORD`, `<<-WORD`, `<<'WORD'`, `<<"WORD"`, `<<\WORD`) becomes one
 *   redirection word, and its body, from the next line through the
 *   terminator line (leading tabs stripped for `<<-`), is skipped as data.
 *   Inside `$((…))` and `((…))`, `<<` is a shift and starts nothing.
 * - A per-pipe parse. After each `|` or `|&` (and any newlines), the next
 *   simple command's redirection words are dropped wherever they appear
 *   (`2>/dev/null head`, `> out head`), its `NAME=value` and `NAME+=value`
 *   prefixes are skipped, and its wrappers (`command`, `env`, `exec`,
 *   `nohup`, `stdbuf`, `time`, `builtin`) are skipped by their own option
 *   grammar, honouring `--`. The next word's basename is the reader, and a
 *   per-reader argv rule (`early-exit-readers.ts`) decides whether it exits
 *   early: `head` always; `grep -q/-m/-l` or a unique prefix of
 *   `--quiet/--silent/--max-count/--files-with-matches`, by position (not
 *   `-L`: measured, it never stops early); `sed` whose script has a
 *   `q`/`Q` command, after its options (`-n`, `-E`, `-l N`, `--quiet`, …);
 *   `awk` whose program uses `exit` or `nextfile` outside strings, regexp
 *   literals and comments, after `-F`/`-v`/`-W` options or from `-e`.
 *
 * Residuals (not seen): pipes hidden in strings, aliases, functions or
 * `eval`; pipes in a heredoc body, including real ones inside `$(…)` in an
 * unquoted heredoc; a heredoc whose delimiter starts with a digit or `$`,
 * or that sits in a `$(…)` nested inside arithmetic (`$(( $(cat <<EOF`),
 * which is not recognised, so its body is lexed as code and can desync the
 * lexer for everything after it (an apostrophe in it opens a `'…'` run that
 * may never close); `env -S '…'`; `xargs head`; `sh -c '…'`; a subshell
 * reader `( head )`; a compound reader (`{ head; }`, `! grep -q`, `if grep
 * -q …`); a pipe inside a double-quoted substitution (`x="$(cat f | head
 * -n1)"`, or a backtick one); an awk or sed program read with `-f`; gawk long-option
 * abbreviations; grep/sed long options GNU resolves but BSD rejects (`grep
 * --m 1`) or the reverse; readers outside the list above. The real-file test
 * appends a known pipe to each file to catch a desync that lasts to the end
 * of the file; one that closes again before the end is not caught. Behaviour
 * tests cover with_retry and the skip-marker helpers; the other here-string
 * sites rest on measured equivalence (SMI-7365). This guard keeps the known
 * shapes out.
 */

import { awkExitsEarly, grepExitsEarly, sedExitsEarly } from './early-exit-readers.js'

export interface Token {
  t: 'w' | 'op'
  /** A word with its quotes removed, or the operator. */
  v: string
  /** A word's leading unquoted, unescaped text; redirections and assignments are read from it. */
  lit: string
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

// A heredoc's delimiter word after `<<` at src[start]: `-` strips leading
// tabs from the body and terminator; quotes are removed. Null when what
// follows is not a delimiter: `<<=`, or a word that does not start with a
// letter, `_`, a quote or a backslash (a digit-led delimiter is a residual).
// The lexer never calls this inside `$((…))` or `((…))`, where `<<` is a
// shift (`$((a<<b))`).
function heredocDelimiter(
  src: string,
  start: number
): { delim: string; strip: boolean; end: number } | null {
  let j = start
  const strip = src.charAt(j) === '-'
  if (strip) j++
  while (src.charAt(j) === ' ' || src.charAt(j) === '\t') j++
  if (!/^[A-Za-z_'"\\]/.test(src.charAt(j))) return null
  let delim = ''
  while (j < src.length && !/[\s;|&()<>`]/.test(src.charAt(j))) {
    const ch = src.charAt(j)
    if (ch === "'" || ch === '"') {
      const e = src.indexOf(ch, j + 1)
      const end = e < 0 ? src.length : e
      delim += src.slice(j + 1, end)
      j = end + 1
    } else if (ch === '\\') {
      delim += src.charAt(j + 1)
      j += 2
    } else {
      delim += ch
      j++
    }
  }
  return { delim, strip, end: j }
}

// Skip a heredoc body starting at src[i]: through the terminator line, or
// to the end of src when there is none (as bash reads it). Returns the index
// after it and the number of lines skipped.
function skipHeredocBody(
  src: string,
  i: number,
  hd: { delim: string; strip: boolean }
): { end: number; lines: number } {
  let lines = 0
  while (i < src.length) {
    const nl = src.indexOf('\n', i)
    const e = nl < 0 ? src.length : nl
    const text = src.slice(i, e)
    i = e + 1
    lines++
    if ((hd.strip ? text.replace(/^\t+/, '') : text) === hd.delim) break
  }
  return { end: Math.min(i, src.length), lines }
}

interface WordState {
  v: string
  lit: string
  // Nothing quoted, escaped or expanded has been appended yet: lit === v.
  open: boolean
  line: number
}

export function lex(src: string): Token[] {
  const toks: Token[] = []
  let i = 0
  let line = 1
  let word: WordState | null = null
  const heredocs: { delim: string; strip: boolean }[] = []
  // Open parentheses inside `$((…))` or `((…))`, 0 outside. Bash reads `((`
  // as arithmetic, where `<<` is a shift, not a heredoc or here-string.
  let arith = 0
  const flush = (): void => {
    if (word !== null) {
      toks.push({ t: 'w', v: word.v, lit: word.lit, line: word.line })
      word = null
    }
  }
  const op = (v: string): void => {
    flush()
    toks.push({ t: 'op', v, lit: '', line })
  }
  const cur = (): WordState => {
    word = word ?? { v: '', lit: '', open: true, line }
    return word
  }
  const plain = (text: string): void => {
    const w = cur()
    w.v += text
    if (w.open) w.lit += text
  }
  const quoted = (text: string): void => {
    const w = cur()
    w.v += text
    w.open = false
  }
  // The word so far is only a redirection's start (`2>`, `&`, `>`), so a
  // following `<`, `>`, `&` or `|` belongs to the same operator.
  const inRedirection = (): boolean =>
    word !== null && word.open && /^(\d+|\{[A-Za-z_][A-Za-z0-9_]*\}|&)?[<>]*$/.test(word.v)
  // A function, because the loop's narrowing of `word` misses closure writes.
  const wordText = (): string => word?.v ?? ''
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
      // Heredoc bodies start on the line after their `<<`: data, not code.
      for (const hd of heredocs) {
        const body = skipHeredocBody(src, i, hd)
        i = body.end
        line += body.lines
      }
      heredocs.length = 0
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
    if (c === '<' && next === '<' && arith === 0) {
      if (src.charAt(i + 2) === '<') {
        if (!inRedirection()) flush()
        plain('<<<')
        i += 3
        continue
      }
      const hd = heredocDelimiter(src, i + 2)
      if (hd) {
        const text = (hd.strip ? '<<-' : '<<') + hd.delim
        flush()
        toks.push({ t: 'w', v: text, lit: text, line })
        heredocs.push(hd)
        i = hd.end
        continue
      }
    }
    // A redirection operator starts a new word (`head>out` is `head` `>out`).
    if ((c === '<' || c === '>') && word !== null && !inRedirection()) flush()
    // `2>&1`, `&>log`, `>|file`: the `&` or `|` is part of the redirection.
    const redirAmp = c === '&' && (next === '>' || (word !== null && inRedirection()))
    const clobber = c === '|' && inRedirection() && wordText().endsWith('>')
    if (redirAmp || clobber) {
      plain(c)
      i++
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
    if (c === '|' || c === '&' || c === ';' || c === '(' || c === ')' || c === '`') {
      if (c === '(') arith = arith > 0 ? arith + 1 : next === '(' ? 1 : 0
      else if (c === ')' && arith > 0) arith--
      op(c)
      i++
      continue
    }
    if (c === '$' && next === '(') {
      arith = arith > 0 ? arith + 1 : src.charAt(i + 2) === '(' ? 1 : 0
      op('(')
      i += 2
      continue
    }
    if (c === "'") {
      const j = src.indexOf("'", i + 1)
      const e = j < 0 ? src.length : j
      quoted(src.slice(i + 1, e))
      line += countNewlines(src.slice(i, e))
      i = e + 1
      continue
    }
    if (c === '"') {
      const dq = readDoubleQuoted(src, i)
      quoted(dq.text)
      line += dq.nl
      i = dq.end
      continue
    }
    if (c === '$' && next === "'") {
      const j = src.indexOf("'", i + 2)
      const e = j < 0 ? src.length : j
      quoted(src.slice(i + 2, e))
      i = e + 1
      continue
    }
    if (c === '$' && next === '{') {
      const j = braceExpansionEnd(src, i)
      quoted(src.slice(i, j + 1))
      i = j + 1
      continue
    }
    if (c === '\\') {
      quoted(next)
      i += 2
      continue
    }
    plain(c)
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

const basename = (w: string): string => w.replace(/^.*\//, '')

function readerExitsEarly(reader: string, args: string[]): boolean {
  if (reader === 'head') return true
  if (/^[ef]?grep$/.test(reader)) return grepExitsEarly(args)
  if (reader === 'sed') return sedExitsEarly(args)
  if (/^[gm]?awk$/.test(reader)) return awkExitsEarly(args)
  return false
}

// A redirection word, read from its unquoted prefix: `2>/dev/null`, `>out`,
// `<in`, `2>&1`, `&>log`, `<<<"$x"`, a heredoc's `<<EOF`. Bash removes it
// from the command's words wherever it appears. When the word is the operator
// alone (`> out`), its target is the next word.
const REDIRECTION = /^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:<<<|<<-?|<>|<&|>>|>&|>\||&>>|&>|<|>)/

function withoutRedirections(words: Token[]): Token[] {
  const out: Token[] = []
  for (let k = 0; k < words.length; k++) {
    const w = words[k] as Token
    const m = REDIRECTION.exec(w.lit)
    if (!m) out.push(w)
    else if (m[0] === w.v) k++
  }
  return out
}

// The index of the reader word in a simple command's words, skipping
// wrappers, or -1 when there is none to see.
function readerIndex(words: Token[]): number {
  const ws = words.map((w) => w.v)
  let k = 0
  while (k < ws.length) {
    // A NAME=value or NAME+=value assignment prefix (`LC_ALL=C grep -q`) runs
    // the next word. Only an unquoted name counts: `'A=1' head` runs `A=1`.
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(words[k]?.lit ?? '')) {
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
    const all: Token[] = []
    for (let k = j; toks[k]?.t === 'w'; k++) all.push(toks[k] as Token)
    const words = withoutRedirections(all)
    const r = readerIndex(words)
    const readerTok = r < 0 ? undefined : words[r]
    if (!readerTok) continue
    const reader = basename(readerTok.v)
    const args = words.slice(r + 1).map((w) => w.v)
    if (readerExitsEarly(reader, args)) out.push({ line: readerTok.line, reader })
  }
  return out
}
