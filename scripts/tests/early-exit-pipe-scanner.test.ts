/**
 * SMI-7365: the case table for the early-exit pipe scanner
 * (`_lib/early-exit-pipe-scanner.ts`). Each case is a shell fragment and the
 * number of early-exit pipes it must report. The scanner's real-file run over
 * the smoke-prod scripts lives in smoke-prod-lib.test.ts.
 *
 * Measured facts behind the verdicts (SMI-7365 comments hold the numbers):
 * `grep -q`, `-m1` and `awk … exit`/`nextfile` got 141 on a 300 KB pipe on
 * macOS and Linux; `grep -l` did on macOS only (kept); `grep -L` never did
 * (not flagged, owner decision 4); `grep "-\q"` is rejected by grep, which
 * exits 2 before reading, so the writer still takes SIGPIPE (flagged).
 */
import { describe, it, expect } from 'vitest'
import { findEarlyExitPipes } from './_lib/early-exit-pipe-scanner.js'

type Case = [src: string, want: number]

// SMI-7363 originals: must flag.
const SMI_7363_SHAPES: Case[] = [
  [`first=$(printf '%s' "$out" | head -n1)`, 1],
  [`x=$(printf '%s' "$b" | tr -d '\\n' |head -c 500)`, 1],
  [`printf '%s' "$out" |\n  head -n1`, 1],
  [`printf '%s' "$out" | \\\n  head -n1`, 1],
  [`x | command head -n1`, 1],
  [`x | command -p head`, 1],
  [`x | /usr/bin/head -n1`, 1],
  [`x | "head" -n1`, 1],
  [`x | 'head' -n1`, 1],
  [`x | \\head -n1`, 1],
  [`x | env head -n1`, 1],
  [`x | env -i head -n1`, 1],
  [`x | stdbuf -o0 head -n1`, 1],
  [`x |& head -n1`, 1],
  [`x | head`, 1],
  [`x | head)`, 1],
]

// Wrapper options whose argument is a separate word: the old guard missed
// these (residual false negatives named in SMI-7365). Must flag.
const SEPARATE_WORD_OPTIONS: Case[] = [
  [`x | env -u PATH head`, 1],
  [`x | env -u head head`, 1],
  [`x | env --unset=PATH head`, 1],
  [`x | env FOO=bar head`, 1],
  [`x | env -C /tmp head`, 1],
  [`x | stdbuf -o 0 head`, 1],
  [`x | stdbuf --output=L head`, 1],
  [`x | time -f '%e' head`, 1],
  [`x | time -o out.txt head`, 1],
  [`x | exec -a name head`, 1],
  [`x | nohup head`, 1],
]

// Other early-exit readers (owner decision 1). Must flag.
const OTHER_READERS: Case[] = [
  [`printf '%s' "$b" | grep -q '\\[skip-smoke\\]'`, 1],
  [`printf '%s' "$b" | grep -Eq '"signupUrl"|"trialUsed"|Free trial'`, 1],
  [`x | grep -m1 foo`, 1],
  [`x | grep -m 1 foo`, 1],
  [`x | grep --max-count=1 foo`, 1],
  [`x | grep -l foo`, 1],
  [`x | grep --quiet foo`, 1],
  [`x | grep --silent foo`, 1],
  // An assignment prefix still runs the reader (governance finding, 2ef5bc7ce).
  [`x | LC_ALL=C grep -q y`, 1],
  [`x | A=1 B=2 head`, 1],
  [`x | grep -qs foo`, 1],
  [`x | egrep -q foo`, 1],
  [`x | sed q`, 1],
  [`x | sed 1q`, 1],
  [`x | sed -n '1p;q'`, 1],
  [`x | sed '/foo/q'`, 1],
  [`x | tr -d '\\r' | awk -F': ' 'tolower($1)=="content-type"{print $2; exit}')`, 1],
  [`x | awk '{print; exit}'`, 1],
  [`x | head | grep -q y`, 2],
]

// The old guard's false positives (SMI-7365): neither runs head. Must not flag.
const FALSE_POSITIVES: Case[] = [
  [`producer | env -u head cat`, 0],
  [`producer | command -v head`, 0],
  [`producer | command -V head`, 0],
]

// SMI-7363 negatives and readers that read everything. Must not flag.
const NEGATIVES: Case[] = [
  [`status=\${resp%%$'\\n'*}`, 0],
  [`grep -i '^x-head:' file | tail -n1`, 0],
  [`x | headers_parse`, 0],
  [`x | tr a b | sed s/a/b/`, 0],
  [`echo "the header" | cat`, 0],
  [`curl --head "$url"`, 0],
  [`x || head_check`, 0],
  [`x | grep foo`, 0],
  [`x | grep -c foo`, 0],
  // -s is --no-messages, not quiet: measured, it never ends the pipe early (0/5 on
  // macOS and Linux; -q 5/5). Owner decision 2027-01-01.
  [`x | grep -s foo`, 0],
  [`x | grep -E 'a|b'`, 0],
  [`x | grep -v -e '-q'`, 0],
  [`x | sed 's/q/x/'`, 0],
  [`x | sed -n 's/^q//p'`, 0],
  [`x | awk '{print $2}'`, 0],
  [`x | awk '{n++} END{print n}'`, 0],
  [`grep -q foo file`, 0],
  [`if grep -q foo <<<"$body"; then :; fi`, 0],
  [`[[ $b == *"[skip-smoke]"* ]]`, 0],
]

// Plan-review round 1 (bead bf-4kc): the lexer's breaking cases.
const REVIEW_ROUND_1: Case[] = [
  [`x | grep -'q' foo`, 1], // concatenated quoted part: argv is -q
  [`x | awk 'BEGIN { print "exit" }'`, 0], // exit only inside a string
  [`x | cat # | head`, 0], // the pipe into head is a comment
  [`x | command -- head`, 1],
  [`x | grep -L foo`, 0], // measured: never exits early (owner decision 4)
  [`x | grep --files-without-match foo`, 0],
]

// Plan-review round 2 (bead bf-5ae).
const REVIEW_ROUND_2: Case[] = [
  [`x | grep -\\\nq foo`, 1], // a backslash-newline joins the word: grep -q
  // bash keeps that backslash, so argv is -\q, not -q; but grep rejects -\
  // and exits 2 before reading, so the writer takes SIGPIPE. Flag it.
  [`x | grep "-\\q" foo`, 1],
  [`y=\${a:-"}"} ; x | head`, 1], // a quoted } must not end the expansion early
  [`x | sed -eq`, 1], // attached -e script q
  [`x | sed '# q'`, 0], // comment-only script
  [`x | awk '/exit/ { print }'`, 0], // exit inside a regexp literal
  [`x | awk '$1 ~ /nextfile/'`, 0],
  [`x | awk '{ if (/x/) exit }'`, 1],
  [`x | grep "-q" foo`, 1], // plain double quotes: still -q
  [`x | awk '{ nextfile }'`, 1],
]

// Option position, awk/sed program forms, wrappers, quoting and residuals.
const POSITION_AND_FORMS: Case[] = [
  [`x | grep -e foo -q`, 1],
  [`x | grep -e -q foo`, 0], // -q is -e's argument, the pattern
  [`x | grep -f pats.txt`, 0],
  [`x | grep -A 3 foo`, 0],
  [`x | grep -m1 foo`, 1],
  [`x | grep -- -q`, 0], // -- ends options: -q is the pattern
  [`x | awk -F: '{print $1}'`, 0],
  [`x | awk -F: '{print $1; exit}'`, 1],
  [`x | awk '# exit here\n{print}'`, 0],
  [`x | awk -f prog.awk`, 0], // a -f program is invisible (residual)
  [`x | sed -e 's/a/b/' -e q`, 1],
  [`x | sed -n '/x/{p;q}'`, 1],
  [`x | sed 's/q/Q/g'`, 0],
  [`x | sed 'y/q/Q/'`, 0],
  [`x | env -S 'head -n1'`, 0], // residual: env -S hides the command
  [`x | command -pv head`, 0],
  [`x | nohup -- head`, 1],
  [`x | time -p head`, 1],
  [`echo "a | head"`, 0],
  [`echo 'a | head'`, 0],
  [`x=\${y:-a|head}`, 0],
  [`x | \\\n  head -n1`, 1],
  [`f() { x | head; }`, 1],
  [`x | ( head -n1 )`, 0], // residual: a subshell reader is not inspected
]

const GROUPS: [string, Case[]][] = [
  ['SMI-7363 shapes', SMI_7363_SHAPES],
  ['separate-word wrapper options', SEPARATE_WORD_OPTIONS],
  ['other early-exit readers', OTHER_READERS],
  ['old-guard false positives', FALSE_POSITIVES],
  ['negatives', NEGATIVES],
  ['plan-review round 1', REVIEW_ROUND_1],
  ['plan-review round 2', REVIEW_ROUND_2],
  ['option position and program forms', POSITION_AND_FORMS],
]

describe('findEarlyExitPipes case table (SMI-7365)', () => {
  it('carries every case of the reviewed prototype table', () => {
    // 63 original cases plus 40 added across the two review rounds, plus 3 pinning
    // the -s / --silent decision (SMI-7365, owner decision 2027-01-01), plus 2
    // for assignment prefixes.
    const total = GROUPS.reduce((n, [, cs]) => n + cs.length, 0)
    expect(total).toBe(108)
    // Both verdicts are present, so a scanner that always answers one way fails.
    const all = GROUPS.flatMap(([, cs]) => cs)
    expect(all.some(([, want]) => want === 0)).toBe(true)
    expect(all.some(([, want]) => want > 0)).toBe(true)
  })

  for (const [group, cases] of GROUPS) {
    describe(group, () => {
      it.each(cases)('%j -> %i', (src, want) => {
        expect(findEarlyExitPipes(src)).toHaveLength(want)
      })
    })
  }
})

describe('findEarlyExitPipes reports the reader and its line', () => {
  it('names the reader word, not the wrapper', () => {
    expect(findEarlyExitPipes(`x | env -u PATH /usr/bin/grep -q y`)).toEqual([
      { line: 1, reader: 'grep' },
    ])
  })

  it('reports the line the reader is on across newlines and continuations', () => {
    expect(findEarlyExitPipes(`a=1\nfirst=$(printf '%s' "$out" |\n  head -n1)`)).toEqual([
      { line: 3, reader: 'head' },
    ])
    expect(findEarlyExitPipes(`first=$(printf '%s' "$out" \\\n  | head -n1)`)).toEqual([
      { line: 2, reader: 'head' },
    ])
    expect(findEarlyExitPipes(`a=1\nb="two\nlines"\nx | awk '{exit}'`)).toEqual([
      { line: 4, reader: 'awk' },
    ])
  })

  it('ignores comments and lookalike words', () => {
    expect(findEarlyExitPipes(`  # a comment may say | head -n1`)).toEqual([])
    expect(findEarlyExitPipes(`x | headers_parse; curl --head "$u"; y | tail -n1`)).toEqual([])
  })
})
