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

// Pre-merge gate F1: a heredoc body is data. Before the lexer skipped it, the
// apostrophe in `it's` opened a '…' run that never closed and hid every
// later pipe. Must flag the pipe after the body; must not flag one inside it.
const HEREDOCS: Case[] = [
  [`cat <<EOF\nit's\nEOF\nx | head -n1`, 1],
  [`cat <<-EOF\n\tit's\n\tEOF\nx | head`, 1],
  [`cat <<'EOF'\nit's\nEOF\nx | head`, 1],
  [`cat <<"EOF"\nit's\nEOF\nx | head`, 1],
  [`cat <<\\EOF\nit's\nEOF\nx | head`, 1],
  [`cat << EOF\nit's\nEOF\nx | head`, 1],
  [`x=$(cat <<EOF\nit's\nEOF\n); y | head`, 1],
  [`cat <<A <<B\nit's\nA\nx | head\nB\ny | head`, 1], // both bodies skipped
  [`cat <<EOF | head\nit's\nEOF`, 1], // the pipe is on the heredoc's own line
  [`cat <<EOF\nx | head\nEOF`, 0], // inside the body
  [`cat <<EOF\nx | head`, 0], // no terminator: bash reads the rest as body
  [`cat <<-EOF\n\tx | head\n\tEOF`, 0],
  [`cat <<EOF\nEOF2\nx | head\nEOF`, 0], // EOF2 is not the terminator
  [`cat <<EOF\n  EOF\nx | head\nEOF`, 0], // an indented EOF ends only a <<- body
  [`y=$((1<<2))\nx | head`, 1], // a shift, not a heredoc: the next line is code
  [`(( n <<= 1 ))\nx | head`, 1],
  [`cat <<<'it'; x | head`, 1], // a here-string has no body
  // Confirmation round: a shift by a name is still arithmetic, not a heredoc.
  [`echo $((a<<b))\necho 1 | head -n1`, 1],
  [`echo $(( a << b ))\nx | head`, 1],
  [`((x = a << b))\nx | head`, 1],
  [`((x=a<<b)); y=$(( (a) << c ))\nx | head`, 1],
  [`y=$((a<<b)); cat <<EOF\nx | head\nEOF\nz | head`, 1], // a heredoc after the arithmetic still is one
  // A here-string glued to a word is a separate word. Measured in the
  // confirmation round: `grep -q<<<y` cannot pin this, because a glued
  // `-q<<<y` still reads as a -q cluster.
  [`x | head<<<y`, 1], // glued, the reader would be named head<<<y
  [`x | grep -c<<<l y`, 0], // glued, -c<<<l would read as a cluster with l
]

// Pre-merge gate F3: redirections, += prefixes and backticks.
const REDIRECTIONS: Case[] = [
  [`x | 2>/dev/null head`, 1],
  [`x | >out head`, 1],
  [`x | > out head`, 1],
  [`x | <in head`, 1],
  [`x | 2>&1 head`, 1],
  [`x | &>log head`, 1],
  [`x | >|out head`, 1],
  // A digit glued to | is an argument, then a pipe (measured in bash): only a
  // word ending in > takes the | as a clobber.
  [`seq 1 2| head -n1`, 1],
  [`echo a 2| head -n1`, 1],
  [`x | 2>/dev/null grep -q y`, 1],
  [`x | sed 2>/dev/null q`, 1], // the redirection is not sed's script
  [`x | head>out`, 1],
  ['y=`x | head`', 1],
  ['y=`x | head -n1`; z', 1],
  [`x | FOO+=1 head`, 1],
  [`x | A+=b LC_ALL=C grep -q y`, 1],
  [`x | grep '>' file`, 0], // a quoted > is the pattern
  [`x | '>out' head`, 0], // quoted: bash runs a command named >out
  [`x | 2>/dev/null cat`, 0],
  [`x | >out cat`, 0],
  [`x | 'A=1' head`, 0], // quoted: bash runs a command named A=1
  ['y=`x | tail -n1`', 0],
  [`x 2>&1 | tail -n1`, 0],
  [`x >&2 | cat`, 0],
]

// Pre-merge gate F3: unique long-option prefixes (GNU getopt_long). Measured
// in SMI-7365: each must-flag prefix got 141 on GNU grep 3.8; --files-with and
// --fi are ambiguous (grep exits 2 before reading), --files-witho and --no-m
// name other options.
const GREP_PREFIXES: Case[] = [
  [`x | grep --qui foo`, 1],
  [`x | grep --quie foo`, 1],
  [`x | grep --sil foo`, 1],
  [`x | grep --max=1 foo`, 1],
  [`x | grep --max-c=1 foo`, 1],
  [`x | grep --ma 1 foo`, 1],
  [`x | grep --m 1 foo`, 1],
  [`x | grep --files-with-m foo`, 1],
  [`x | grep --col=never -q foo`, 1], // color/colour: one option
  [`x | grep --context 3 -q foo`, 1],
  [`x | grep --files-with foo`, 0],
  [`x | grep --fi foo`, 0],
  [`x | grep --files-witho foo`, 0],
  [`x | grep --no-m foo`, 0],
  [`x | grep --regexp -q foo`, 0], // -q is --regexp's argument
  [`x | grep --reg -q foo`, 0],
]

// Pre-merge gate F3: sed addresses and options. Measured in SMI-7365 on GNU
// sed 4.9 (141); --s is ambiguous (sandbox/separate/silent) and exits 1.
const SED_FORMS: Case[] = [
  [`x | sed '1!q'`, 1],
  [`x | sed '$!q'`, 1],
  [`x | sed '/foo/!q'`, 1],
  [`x | sed '/foo/Iq'`, 1],
  [`x | sed '/foo/Mq'`, 1],
  [`x | sed '/foo/I q'`, 1],
  [`x | sed --quiet q`, 1],
  [`x | sed --silent q`, 1],
  [`x | sed --exp=q`, 1],
  [`x | sed -E q`, 1],
  [`x | sed -r q`, 1],
  [`x | sed --regexp-extended q`, 1],
  [`x | sed -s q`, 1],
  [`x | sed -u q`, 1],
  [`x | sed -z q`, 1],
  [`x | sed -l 5 q`, 1],
  [`x | sed -l5 q`, 1],
  [`x | sed --line-length 5 q`, 1],
  [`x | sed -nE 1q`, 1],
  [`x | sed -f prog.sed -e q`, 1],
  [`x | sed -l 5 's/q/x/'`, 0],
  [`x | sed --quiet 's/q/x/'`, 0],
  [`x | sed -E 's/(q)/x/'`, 0],
  [`x | sed -n '/Iq/p'`, 0],
  [`x | sed '1!d'`, 0],
  [`x | sed '/a!q/d'`, 0],
  [`x | sed 's/x/y/I'`, 0],
  [`x | sed --s q`, 0],
  [`x | sed -f prog.sed q`, 0], // q is an input file
]

// Pre-merge gate F3: awk options. Measured in SMI-7365: mawk -W posix and
// macOS awk -Wposix got 141; gawk was not installed (its -e/--source rule
// follows the gawk manual).
const AWK_FORMS: Case[] = [
  [`x | awk -W posix '{exit}'`, 1],
  [`x | awk -Wposix '{exit}'`, 1],
  [`x | gawk -e '{exit}'`, 1],
  [`x | gawk --source='{exit}'`, 1],
  [`x | gawk --posix '{exit}'`, 1],
  [`x | awk -v a=1 '{exit}'`, 1],
  [`x | awk -W posix '{print}'`, 0],
  [`x | gawk -f x.awk`, 0],
  [`x | gawk -e '{print}' -e '{exit}'`, 1], // every -e is program text
  [`x | gawk -e '{print}' exit.awk`, 0], // with -e, the operand is an input file
  [`x | gawk -e '{print}' '{exit}'`, 0],
  [`x | awk -f prog.awk exit.log`, 0], // with -f, likewise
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
  ['heredocs (gate F1)', HEREDOCS],
  ['redirections, += and backticks (gate F3)', REDIRECTIONS],
  ['grep long-option prefixes (gate F3)', GREP_PREFIXES],
  ['sed addresses and options (gate F3)', SED_FORMS],
  ['awk options (gate F3)', AWK_FORMS],
]

describe('findEarlyExitPipes stays linear on adversarial awk and sed programs (CodeQL js/redos)', () => {
  it('gives up quickly on an unterminated literal of 30 bracket pairs, and keeps the verdict', () => {
    // Backtracking only explodes when the literal fails to match, so it is left
    // unterminated (awk would reject it; the scanner must still answer fast).
    const lit = '/' + '[]'.repeat(30) + 'x'
    const started = Date.now()
    const early = findEarlyExitPipes(`x | awk '${lit} {exit}'`)
    const late = findEarlyExitPipes(`x | awk '${lit} {print}'`)
    expect(Date.now() - started).toBeLessThan(500)
    expect([early.length, late.length]).toEqual([1, 0])
  })

  it('gives up quickly on an unterminated sed s or y command of 40 backslashes', () => {
    const tail = '\\'.repeat(40)
    const started = Date.now()
    const verdicts = [`x | sed 's/${tail}'`, `x | sed 'y/${tail}'`, `x | sed 's/q/x/'`].map(
      (src) => findEarlyExitPipes(src).length
    )
    expect(Date.now() - started).toBeLessThan(500)
    expect(verdicts).toEqual([0, 0, 0])
  })
})

describe('findEarlyExitPipes case table (SMI-7365)', () => {
  it('carries every case of the reviewed prototype table', () => {
    // 63 original cases plus 40 added across the two review rounds, plus 3 pinning
    // the -s / --silent decision (SMI-7365, owner decision 2027-01-01), plus 2
    // for assignment prefixes, plus 96 from the pre-merge gate (F1 heredocs 17,
    // F3 redirections 22, grep prefixes 16, sed 29, awk 12), plus 7 from the
    // confirmation round (arithmetic shifts 5, glued here-strings 2), and 2 from the retro gate
    // (a digit glued to a pipe).
    const total = GROUPS.reduce((n, [, cs]) => n + cs.length, 0)
    expect(total).toBe(213)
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

  it('counts heredoc body lines (gate F1)', () => {
    expect(findEarlyExitPipes(`cat <<EOF\nit's\nb\nEOF\nx | head`)).toEqual([
      { line: 5, reader: 'head' },
    ])
    expect(findEarlyExitPipes(`cat <<A <<-B\na\nA\n\tb\n\tB\nx |\n sed q`)).toEqual([
      { line: 7, reader: 'sed' },
    ])
  })

  it('ignores comments and lookalike words', () => {
    expect(findEarlyExitPipes(`  # a comment may say | head -n1`)).toEqual([])
    expect(findEarlyExitPipes(`x | headers_parse; curl --head "$u"; y | tail -n1`)).toEqual([])
  })
})
