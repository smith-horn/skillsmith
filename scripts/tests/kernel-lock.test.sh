#!/usr/bin/env bash
# SMI-7368 Wave 1: tests for scripts/lib/kernel-lock.sh (H1-H23, H17b, H20b, H20c, H21b).
#
# Run on Linux (CI, the dev container: the flock(1) path) and on a macOS host
# (the lockf fd-form path). Under bash 3.2 and bash 5 alike; H8 also drives dash.
#
#   H1  holder excludes a contender          H2  acquire at once after the holder exits
#   H3  SIGKILLed holder frees the lock      H4  inheriting child keeps it after the parent dies
#   H5  explicit release frees it            H6  subshells sharing $$ exclude each other
#   H7  a waiting acquire succeeds           H8  unopenable file: 3, dash script survives
#   H9  `none` seam: 2                       H10 a tool that rejects the fd form is rejected
#   H11 the real lockf path (macOS only; SKIP elsewhere)
#   H12 unlink+recreate while a contender waits -> it ends holding the new file
#   H13 a tool that exits 0 without locking is rejected
#   H14 signal-killed / unmapped-status tool -> 4 and FD closed
#   H15 nothing in the repo deletes a lock file
#   H16 kernel_lock_still_held              H17 hung tool and hung grandchild: bounded, reaped
#   H17b holder dies after marking ready: inconclusive, not cached
#   H18 an inconclusive probe is not cached H19 a slow holder does not reject a working tool
#   H20 a caller's POSIX-mode `set -e` does not reject a working tool
#   H20b ...nor turn a timed-out probe into a cached result or leave a survivor
#   H20c a caller's `set -f` does not stop cleanup reaping a hung tool's children
#   H21 a caller IFS without a space neither hangs nor breaks the probe
#   H21b a caller's set IFS comes back unchanged (sh, dash, bash)
#   H22 an unset IFS under `set -u` does not abort detection
#   H23 probe cleanup kills no finished child; it does kill a hung one
#
# No `-e`: cases inspect non-zero statuses on purpose.
set -uo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")/.." && pwd)
LIB="$SCRIPT_DIR/lib/kernel-lock.sh"
export LIB
# shellcheck source=../lib/kernel-lock.sh
. "$LIB"

pass=0
fail=0
assert_eq() {
  if [ "$2" = "$3" ]; then
    echo "PASS $1"
    pass=$((pass + 1))
  else
    echo "FAIL $1: expected='$2' actual='$3'"
    fail=$((fail + 1))
  fi
}
skip() { echo "SKIP $1"; }

TMP=$(mktemp -d)
TMP=$(cd "$TMP" && pwd -P)
BGPIDS=""
cleanup() {
  rm -f "$TMP"/*.stay 2>/dev/null
  for p in $BGPIDS; do kill -9 "$p" 2>/dev/null; done
  rm -rf "$TMP"
}
trap cleanup EXIT

REAL_FLOCK=$(command -v flock || true)
REAL_LOCKF=$(command -v lockf || true)
ORIG_PATH=$PATH
mkdir -p "$TMP/n"
newdir() { mktemp -d "$TMP/n/d.XXXXXX"; }
wait_file() { local i=0; while [ ! -e "$1" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i + 1)); done; [ -e "$1" ]; }
reap() { { wait "$1"; } 2>/dev/null; }
has_text() { local t; t=$(cat "$1" 2>/dev/null); [[ "$t" == *"$2"* ]] && echo yes || echo no; }
fd_open() { ( : >&"$1" ) 2>/dev/null && echo open || echo closed; }

# hold NAME FILE [child|release]: background holder of FILE on fd 9; sets HP once ready.
hold() {
  local name=$1 file=$2 mode=${3:-plain}
  : > "$TMP/$name.stay"
  (
    kernel_lock_acquire 9 "$file" 5 || exit 9
    [ "$mode" = release ] && kernel_lock_release 9
    [ "$mode" = child ] && ( sleep 3 ) &
    : > "$TMP/$name.ready"
    while [ -e "$TMP/$name.stay" ]; do sleep 0.2 9>&-; done
  ) >/dev/null 2>&1 &
  HP=$!
  BGPIDS="$BGPIDS $HP"
  wait_file "$TMP/$name.ready" || echo "FAIL holder $name never became ready"
}
try_acquire() { ( kernel_lock_acquire 9 "$1" "${2:-0}" 2>/dev/null; echo $? ); }

_kl_detect 2>/dev/null
assert_eq "H0 a working kernel lock tool exists on this host" "yes" "$([ -n "$_KL_TOOL" ] && echo yes || echo no)"
HOST_TOOL=$_KL_TOOL

# ---- H1-H7 (also run again through lockf as H11) ----------------------------------
run_core() {
  local L=$1 d F s e
  d=$(newdir); F=$d/l

  hold "h1$L" "$F"
  assert_eq "H1$L a holder excludes a contender (busy, rc 1)" "1" "$(try_acquire "$F" 1)"
  kill -9 "$HP"; reap "$HP"
  assert_eq "H3$L a SIGKILLed holder frees the lock at once" "0" "$(try_acquire "$F" 0)"
  rm -f "$TMP/h1$L.stay"

  d=$(newdir); F=$d/l
  hold "h2$L" "$F"
  rm -f "$TMP/h2$L.stay"; reap "$HP"
  assert_eq "H2$L after the holder exits the next acquire succeeds at once" "0" "$(try_acquire "$F" 0)"

  d=$(newdir); F=$d/l
  hold "h4$L" "$F" child
  kill -9 "$HP"; reap "$HP"
  assert_eq "H4$L a child that inherited the fd keeps the lock after the parent is SIGKILLed" "1" "$(try_acquire "$F" 0)"
  sleep 3.5
  assert_eq "H4$L ...and the lock is free once that child exits" "0" "$(try_acquire "$F" 0)"
  rm -f "$TMP/h4$L.stay"

  d=$(newdir); F=$d/l
  hold "h5$L" "$F" release
  assert_eq "H5$L explicit release frees the lock while the caller lives" "0" "$(try_acquire "$F" 0)"
  rm -f "$TMP/h5$L.stay"

  d=$(newdir); F=$d/l
  ( ( kernel_lock_acquire 9 "$F" 0 2>/dev/null; echo "$?" > "$d/a"; sleep 2 9>&- ) &
    ( sleep 0.4; kernel_lock_acquire 9 "$F" 0 2>/dev/null; echo "$?" > "$d/b" ) &
    wait ) >/dev/null 2>&1
  assert_eq "H6$L two subshells sharing \$\$: first acquires" "0" "$(cat "$d/a")"
  assert_eq "H6$L two subshells sharing \$\$: second is excluded" "1" "$(cat "$d/b")"

  d=$(newdir); F=$d/l
  hold "h7$L" "$F"
  ( sleep 1.2; rm -f "$TMP/h7$L.stay" ) &
  s=$(date +%s)
  assert_eq "H7$L a waiting acquire succeeds once the holder releases" "0" "$(try_acquire "$F" 8)"
  e=$(( $(date +%s) - s ))
  assert_eq "H7$L ...and did not wait out the whole timeout" "yes" "$([ "$e" -le 5 ] && echo yes || echo "no ($e s)")"
  reap "$HP"
}
run_core ""

# ---- H8: unopenable lock file -------------------------------------------------------
d=$(newdir); : > "$d/notdir"
H8_SH="sh"
for sh_exe in "$H8_SH" dash; do
  command -v "$sh_exe" >/dev/null 2>&1 || { skip "H8 $sh_exe not installed"; continue; }
  out=$("$sh_exe" -c '. "$LIB"; kernel_lock_acquire 9 "$1/x" 1 2>/dev/null; echo "rc=$?"; echo after' _ "$d/notdir" 2>&1)
  assert_eq "H8 ($sh_exe) an unopenable lock file returns 3 and the script keeps running" "rc=3|after" "$(printf '%s' "$out" | tr '\n' '|' | sed 's/|$//')"
done

# ---- H9: the `none` seam --------------------------------------------------------------
d=$(newdir)
out=$( SKILLSMITH_KERNEL_LOCK_TEST=1 SKILLSMITH_KERNEL_LOCK_FORCE_TOOL=none kernel_lock_acquire 9 "$d/l" 1 2>/dev/null; echo "rc=$?" )
assert_eq "H9 the none seam returns 2" "rc=2" "$out"
assert_eq "H9 ...without creating the lock file" "no" "$([ -e "$d/l" ] && echo yes || echo no)"
out=$( SKILLSMITH_KERNEL_LOCK_FORCE_TOOL=none kernel_lock_acquire 9 "$d/l2" 1 2>/dev/null; echo "rc=$?" )
assert_eq "H9 the seam is ignored without SKILLSMITH_KERNEL_LOCK_TEST=1" "rc=0" "$out"

# ---- fake-tool plumbing ---------------------------------------------------------------
# write_fake DIR NAME REAL BODY: a PATH shim; $REAL and $last (final arg: the fd) are set.
write_fake() {
  mkdir -p "$1"
  { printf '#!/bin/sh\nREAL=%s\nfor a; do last=$a; done\n' "'$3'"; printf '%s\n' "$4"; } > "$1/$2"
  chmod +x "$1/$2"
}
# fakes_for DIR BODY: shim both tool names (for bodies that never delegate).
fakes_for() {
  write_fake "$1" flock "$REAL_FLOCK" "$2"
  write_fake "$1" lockf "$REAL_LOCKF" "$2"
}
# fakes_real DIR BODY: shim only the tools this host really has (bodies that exec "$REAL").
fakes_real() {
  [ -n "$REAL_FLOCK" ] && write_fake "$1" flock "$REAL_FLOCK" "$2"
  [ -n "$REAL_LOCKF" ] && write_fake "$1" lockf "$REAL_LOCKF" "$2"
  return 0
}
tool_under() { # $1 fake dir, rest env assignments: print the detected tool
  ( PATH="$1:$ORIG_PATH"; kernel_lock_tool 2>/dev/null )
}
acquire_under() { # $1 fake dir, $2 lock file
  ( PATH="$1:$ORIG_PATH"; kernel_lock_acquire 9 "$2" 1 2>/dev/null; echo "rc=$?" )
}

# H10: a tool that only knows the command form (exits 64 for the fd form)
d=$(newdir); fakes_for "$d/bin" 'exit 64'
assert_eq "H10 tools that exit 64 for the fd form are rejected: no tool" "" "$(tool_under "$d/bin")"
assert_eq "H10 ...so acquire returns 2" "rc=2" "$(acquire_under "$d/bin" "$d/l")"
d=$(newdir); write_fake "$d/bin" lockf "$REAL_LOCKF" 'exit 64'
out=$( PATH="$d/bin:$ORIG_PATH" SKILLSMITH_KERNEL_LOCK_TEST=1 SKILLSMITH_KERNEL_LOCK_FORCE_TOOL=lockf kernel_lock_tool 2>/dev/null )
assert_eq "H10 forced lockf with a 64-exiting lockf: no tool" "" "$out"

# H11: the real lockf path (macOS)
if [ -n "$REAL_LOCKF" ] && [ "$(uname -s)" = Darwin ]; then
  export SKILLSMITH_KERNEL_LOCK_TEST=1 SKILLSMITH_KERNEL_LOCK_FORCE_TOOL=lockf
  _kl_detect 2>/dev/null
  assert_eq "H11 the real /usr/bin/lockf is detected" "lockf" "$_KL_TOOL"
  run_core "-lockf"
  unset SKILLSMITH_KERNEL_LOCK_TEST SKILLSMITH_KERNEL_LOCK_FORCE_TOOL
  _kl_detect 2>/dev/null
else
  skip "H11 (macOS only: no real lockf on this host)"
fi

# H12: the lock file is unlinked and recreated while a contender waits
d=$(newdir); F=$d/l
hold h12 "$F"
( kernel_lock_acquire 9 "$F" 8 2>/dev/null; echo "$?" > "$d/rc"
  kernel_lock_still_held 9 "$F"; echo "$?" > "$d/held"
  : > "$d/ready"; while [ -e "$d/stay" ]; do sleep 0.2 9>&-; done ) >/dev/null 2>&1 &
CP=$!; BGPIDS="$BGPIDS $CP"; : > "$d/stay"
sleep 0.7
rm -f "$F"; : > "$F"
rm -f "$TMP/h12.stay"; reap "$HP"
wait_file "$d/ready" || echo "FAIL H12 contender never finished"
assert_eq "H12 the contender acquired" "0" "$(cat "$d/rc" 2>/dev/null)"
assert_eq "H12 ...and holds the file now at the path" "0" "$(cat "$d/held" 2>/dev/null)"
assert_eq "H12 ...so a third process is excluded from that file" "1" "$(try_acquire "$F" 0)"
rm -f "$d/stay"; reap "$CP"

# H13: a tool that exits 0 without locking
d=$(newdir); fakes_for "$d/bin" 'exit 0'
assert_eq "H13 an always-0 tool fails the exclusion probe: no tool" "" "$(tool_under "$d/bin")"
assert_eq "H13 ...so acquire returns 2" "rc=2" "$(acquire_under "$d/bin" "$d/l")"

# H14: signal-killed tool and unmapped status; probe calls (fd 7) pass through
d=$(newdir)
fakes_real "$d/bin" 'if [ "$last" = 8 ]; then case "$FAKE_MODE" in signal) kill -9 $$ ;; status) exit 99 ;; esac; fi
exec "$REAL" "$@"'
for mode in signal status; do
  out=$( PATH="$d/bin:$ORIG_PATH" FAKE_MODE=$mode kernel_lock_acquire 8 "$d/l" 2 2>/dev/null; echo "rc=$? fd8=$(fd_open 8)" )
  assert_eq "H14 tool $mode: 4, and FD closed" "rc=4 fd8=closed" "$out"
done
out=$( PATH="$d/bin:$ORIG_PATH" FAKE_MODE=none kernel_lock_acquire 8 "$d/l" 2 2>/dev/null; echo "rc=$?" )
assert_eq "H14 control: the same shims with no failure mode acquire" "rc=0" "$out"

# H15: no repo script deletes a lock file (with a positive control for the grep)
scan_rm() { grep -rEin '(^|[^[:alnum:]_])rm[[:space:]].*(flock|_lock_file|\.skillsmith|state_dir|lock_home|\.flock)' "$@" --exclude-dir=tests --exclude-dir=node_modules 2>/dev/null; }
d=$(newdir); mkdir "$d/planted"
planted_n=0
for planted in 'rm -f "$FLOCK_FILE"' 'rm -f "$_WORKTREE_PORT_LOCK_FILE"' 'rm -rf "$STATE_DIR"' 'rm -rf ~/.skillsmith'; do
  planted_n=$((planted_n + 1))
  printf '%s\n' "$planted" > "$d/planted/x$planted_n.sh"
  assert_eq "H15 control: the scan finds a planted '$planted'" "yes" "$([ -n "$(scan_rm "$d/planted/x$planted_n.sh")" ] && echo yes || echo no)"
done
hits=$(scan_rm "$SCRIPT_DIR" "$SCRIPT_DIR/../.husky")
assert_eq "H15 no script or hook removes a lock file" "" "$hits"

# H16: kernel_lock_still_held
d=$(newdir); F=$d/l
out=$( kernel_lock_acquire 9 "$F" 1 2>/dev/null
  kernel_lock_still_held 9 "$F"; a=$?
  rm -f "$F"; kernel_lock_still_held 9 "$F"; b=$?
  : > "$F"; kernel_lock_still_held 9 "$F"; c=$?
  echo "held=$a unlinked=$b replaced=$c" )
assert_eq "H16 still_held: 0 while held, 1 after unlink, 1 after replacement" "held=0 unlinked=1 replaced=1" "$out"

# H17: hung tool and hung grandchild: bounded, reaped, temp dir removed
survivors() {
  local count=0 c p cmd l rest line st
  if [ -r /proc/1/stat ]; then
    for c in /proc/[0-9]*/cmdline; do
      p=${c%/cmdline}
      cmd=$(tr '\0' ' ' < "$c" 2>/dev/null)
      [[ "$cmd" == *"$1"* ]] || continue
      read -r l 2>/dev/null < "$p/stat" || continue
      rest=${l##*) }
      [ "${rest%% *}" = Z ] && continue
      count=$((count + 1))
    done
  else
    while IFS= read -r line; do
      [[ "$line" == *"$1"* ]] || continue
      st=${line%% *}
      [[ "$st" == Z* ]] && continue
      count=$((count + 1))
    done < <(ps -A -o stat= -o command= 2>/dev/null)
  fi
  echo "$count"
}
# Kill every process whose command line contains $1, so a failed assertion
# cannot leave a long fake-tool sleep running after the suite ends.
kill_survivors() {
  local c p cmd line
  if [ -r /proc/1/stat ]; then
    for c in /proc/[0-9]*/cmdline; do
      p=${c%/cmdline}; p=${p#/proc/}
      cmd=$(tr '\0' ' ' < "$c" 2>/dev/null)
      [[ "$cmd" == *"$1"* ]] && kill -9 "$p" 2>/dev/null
    done
  else
    while read -r p line; do
      [[ "$line" == *"$1"* ]] && kill -9 "$p" 2>/dev/null
    done < <(ps -A -o pid= -o command= 2>/dev/null)
  fi
  return 0
}
MARK="5983.$$"
sleep "${MARK}0" & CTL=$!
assert_eq "H17 control: the survivor scan sees a live process" "1" "$(survivors "sleep ${MARK}0")"
kill -9 "$CTL"; reap "$CTL"
assert_eq "H17 control: ...and not a killed one" "0" "$(survivors "sleep ${MARK}0")"
for variant in hang grandchild; do
  d=$(newdir); mkdir "$d/tmp"
  if [ "$variant" = hang ]; then body='exec sleep "$FAKE_MARK"'; vm="${MARK}1"; else body='sleep "$FAKE_MARK" & wait'; vm="${MARK}2"; fi
  fakes_for "$d/bin" "$body"
  s=$(date +%s)
  out=$( PATH="$d/bin:$ORIG_PATH" TMPDIR="$d/tmp" FAKE_MARK="$vm" kernel_lock_acquire 9 "$d/l" 1 2>"$d/err"; echo "rc=$?" )
  e=$(( $(date +%s) - s ))
  assert_eq "H17 ($variant) the probe degrades: acquire returns 2" "rc=2" "$out"
  assert_eq "H17 ($variant) ...because the holder never locked (timeout), not a failed shim" "yes" "$(has_text "$d/err" 'holder never locked (timeout)')"
  assert_eq "H17 ($variant) ...within the 5 s bound" "yes" "$([ "$e" -le 6 ] && echo yes || echo "no ($e s)")"
  assert_eq "H17 ($variant) ...no descendant of the tool survives" "0" "$(survivors "sleep $vm")"
  assert_eq "H17 ($variant) ...and the probe's temp dir is gone" "" "$(ls -A "$d/tmp")"
done

# H17b / H19: the probe's holder dies early, or is slow
reset_cache() { _KL_TOOL=""; _KL_TOOL_DONE=""; _KL_TOOL_KEY=""; }
d=$(newdir); mkdir "$d/state"
fakes_real "$d/bin" 'if [ "$last" = 7 ]; then
  if [ ! -e "$FAKE_STATE/called" ]; then
    : > "$FAKE_STATE/called"; "$REAL" "$@"; rc=$?; p=$PPID
    ( sleep 0.4; kill -9 "$p" ) >/dev/null 2>&1 &
    exit $rc
  fi
  sleep 1
fi
exec "$REAL" "$@"'
reset_cache
PATH="$d/bin:$ORIG_PATH" FAKE_STATE="$d/state" _kl_detect 2>"$d/err"; rc=$?
assert_eq "H17b a holder that dies after marking ready: inconclusive (2)" "2" "$rc"
assert_eq "H17b ...for the declared reason (the holder died), not a failed shim" "yes" "$(has_text "$d/err" 'holder exited before the contender was tested')"
assert_eq "H17b ...nothing is cached" "" "$_KL_TOOL_DONE"
assert_eq "H17b ...and no tool is reported" "" "$_KL_TOOL"
_kl_detect 2>/dev/null; rc=$?
assert_eq "H17b control: the unmodified tool, probed again, is accepted" "0:$HOST_TOOL" "$rc:$_KL_TOOL"
assert_eq "H17b control: ...and that result is cached" "1" "$_KL_TOOL_DONE"

d=$(newdir)
fakes_real "$d/bin" 'if [ "$last" = 7 ]; then sleep 1; fi
exec "$REAL" "$@"'
reset_cache
PATH="$d/bin:$ORIG_PATH" _kl_detect 2>/dev/null; rc=$?
assert_eq "H19 a holder slow to lock does not make the probe reject a working tool" "0:$HOST_TOOL" "$rc:$_KL_TOOL"

# H18: an inconclusive probe (no temp dir) is not cached; once the cause is gone the tool is accepted
d=$(newdir)
write_fake "$d/bin" mktemp "$(command -v mktemp)" 'if [ -e "$FAKE_BREAK" ]; then exit 1; fi
exec "$REAL" "$@"'
: > "$d/break"
reset_cache
PATH="$d/bin:$ORIG_PATH" FAKE_BREAK="$d/break" _kl_detect 2>"$d/err"; rc=$?
assert_eq "H18 no temp dir: inconclusive (2), no tool, nothing cached" "2::" "$rc:$_KL_TOOL:$_KL_TOOL_DONE"
assert_eq "H18 ...for the declared reason (no temp dir)" "yes" "$(has_text "$d/err" 'cannot create a temp dir')"
out=$( PATH="$d/bin:$ORIG_PATH" FAKE_BREAK="$d/break" kernel_lock_acquire 9 "$d/l" 1 2>/dev/null; echo "rc=$?" )
assert_eq "H18 ...and acquire degrades to 2" "rc=2" "$out"
rm -f "$d/break"
PATH="$d/bin:$ORIG_PATH" FAKE_BREAK="$d/break" _kl_detect 2>/dev/null; rc=$?
assert_eq "H18 once the cause is removed the next call probes again and accepts the tool" "0:$HOST_TOOL" "$rc:$_KL_TOOL"

# H20: under `set -e` in a POSIX-mode shell the probe must still accept a working tool
# (a loop whose last test fails must not turn into a rejection of the tool)
d=$(newdir)
for sh_cmd in "sh" "dash" "${BASH:-bash} -o posix"; do
  # shellcheck disable=SC2086
  set -- $sh_cmd
  command -v "$1" >/dev/null 2>&1 || { skip "H20 $sh_cmd not installed"; continue; }
  out=$("$@" -c 'set -e; . "$LIB"; rc=0; kernel_lock_acquire 9 "$1/l" 1 2>/dev/null || rc=$?; t=$(kernel_lock_tool 2>/dev/null) || true; echo "rc=$rc tool=${t:-NONE}"' _ "$d" 2>&1)
  assert_eq "H20 ($sh_cmd, set -e) acquire succeeds with the host's tool" "rc=0 tool=$HOST_TOOL" "$out"
done
out=$(POSIXLY_CORRECT=1 "${BASH:-bash}" -c 'set -e; . "$LIB"; rc=0; kernel_lock_acquire 9 "$1/l2" 1 2>/dev/null || rc=$?; echo "rc=$rc"' _ "$d" 2>&1)
assert_eq "H20 (POSIXLY_CORRECT bash, set -e) acquire succeeds" "rc=0" "$out"

# H20b: the same `set -e` POSIX-mode shell, but the probe times out (H17's hung
# tool), so its cleanup must kill a live child. That path still reaches the
# process-tree scan; its status must not turn "inconclusive" into a cached
# "rejected" (PR 3408 review: H20 alone passes with the F1 fix reverted).
d=$(newdir); mkdir "$d/tmp"
fakes_for "$d/bin" 'exec sleep "$FAKE_MARK"'
# Output goes to a file, not a pipe: without the fix the aborted cleanup leaves
# the hung tool alive, and an inherited pipe would hang this suite instead of
# failing it. timeout(1) bounds the shell itself.
if command -v timeout >/dev/null 2>&1; then
  PATH="$d/bin:$ORIG_PATH" TMPDIR="$d/tmp" FAKE_MARK="${MARK}3" timeout 20 sh -c 'set -e; . "$LIB"; rc=0; kernel_lock_acquire 9 "$1/l" 1 2>/dev/null || rc=$?; printf "%s" "rc=$rc done=${_KL_TOOL_DONE:-}"' _ "$d" > "$d/out" 2>&1
  h20b_rc=$?
  out="$(cat "$d/out") exit=$h20b_rc"
  assert_eq "H20b (sh, set -e) a timed-out probe stays inconclusive: rc=2, nothing cached, no hang" "rc=2 done= exit=0" "$out"
  assert_eq "H20b ...and no descendant of the hung tool survives" "0" "$(survivors "sleep ${MARK}3")"
  kill_survivors "sleep ${MARK}3"
else
  skip "H20b timeout(1) is not installed"
fi

# H20c: a caller's `set -f` must not stop the probe's cleanup finding a hung
# tool's children. The tool forks its sleep (H17's grandchild shape), so only
# the child walk reaches it. That walk globs /proc, so this constrains the
# Linux path; on macOS the walk reads ps and passes either way.
d=$(newdir); mkdir "$d/tmp"
fakes_for "$d/bin" 'sleep "$FAKE_MARK" & wait'
if command -v timeout >/dev/null 2>&1; then
  PATH="$d/bin:$ORIG_PATH" TMPDIR="$d/tmp" FAKE_MARK="${MARK}4" timeout 20 "${BASH:-bash}" -c 'set -f; . "$LIB"; kernel_lock_acquire 9 "$1/l" 1 2>/dev/null; printf "%s" "rc=$?"' _ "$d" > "$d/out" 2>&1
  h20c_rc=$?
  assert_eq "H20c (set -f) a hung tool still degrades: rc=2, no hang" "rc=2 exit=0" "$(cat "$d/out") exit=$h20c_rc"
  assert_eq "H20c ...and its forked child does not survive cleanup" "0" "$(survivors "sleep ${MARK}4")"
  kill_survivors "sleep ${MARK}4"
else
  skip "H20c timeout(1) is not installed"
fi

# H22: an unset IFS under `set -u` must not abort detection (sh and bash)
d=$(newdir)
for sh_cmd in sh "${BASH:-bash}"; do
  out=$("$sh_cmd" -c 'set -u; unset IFS; . "$LIB"; rc=0; kernel_lock_acquire 9 "$1/l" 1 2>/dev/null || rc=$?; echo "rc=$rc ifs=${IFS-unset}"' _ "$d" 2>&1)
  assert_eq "H22 ($sh_cmd, set -u, IFS unset) acquire succeeds and IFS stays unset" "rc=0 ifs=unset" "$out"
done

# H21: a caller IFS without a space must not hang or break the probe
d=$(newdir)
( IFS=$(printf '\n\t'); export IFS; "${BASH:-bash}" -c '. "$LIB"; IFS=$(printf "\n\t"); kernel_lock_acquire 9 "$1/l" 1 2>/dev/null; echo "rc=$?" > "$1/rc"' _ "$d" ) >/dev/null 2>&1 &
H21P=$!
BGPIDS="$BGPIDS $H21P"
wait_file "$d/rc" || { echo "FAIL H21 acquire did not return within 10 s (hung)"; kill -9 "$H21P" 2>/dev/null; }
assert_eq "H21 a no-space IFS: acquire returns 0 within the bound" "rc=0" "$(cat "$d/rc" 2>/dev/null || true)"
reap "$H21P"

# H21b: a caller's IFS, when set, comes back unchanged (H21 checks only the
# return code; H22 only the unset case). A restore that loses a set IFS leaves
# the caller splitting on space-tab-newline with no error.
d=$(newdir)
for sh_cmd in sh dash "${BASH:-bash}"; do
  command -v "$sh_cmd" >/dev/null 2>&1 || { skip "H21b $sh_cmd not installed"; continue; }
  for ifs_name in colon newline-tab; do
    out=$("$sh_cmd" -c 'if [ "$2" = colon ]; then w=":"; else w=$(printf "\n\tx"); w=${w%x}; fi
IFS=$w; . "$LIB"; rc=0; kernel_lock_acquire 9 "$1/l-$2" 1 2>/dev/null || rc=$?
if [ "$IFS" = "$w" ]; then k=kept; else k=lost; fi; echo "rc=$rc ifs=$k"' _ "$d" "$ifs_name" 2>&1)
    assert_eq "H21b ($sh_cmd, IFS=$ifs_name) acquire succeeds and the caller's IFS is kept" "rc=0 ifs=kept" "$out"
  done
done

# H23 (PR 3408 confirmation round): probe cleanup kills a child only when the
# child has not finished (its marker is absent). On the success path every child
# has finished, so cleanup must kill none; the hung-tool control must kill one.
eval "$(declare -f _kl_kill_tree | sed '1s/^_kl_kill_tree/_h23_real_kill_tree/')"
_kl_kill_tree() { echo "$1" >> "$H23_LOG"; _h23_real_kill_tree "$1"; }
d=$(newdir); mkdir "$d/tmp"
H23_LOG="$d/kills"; : > "$H23_LOG"
reset_cache
_kl_detect 2>/dev/null; rc=$?
assert_eq "H23 a working tool: detection succeeds" "0:$HOST_TOOL" "$rc:$_KL_TOOL"
assert_eq "H23 ...and cleanup kills no finished child" "0" "$(grep -c . "$H23_LOG")"
fakes_for "$d/bin" 'exec sleep "$FAKE_MARK"'
: > "$H23_LOG"
reset_cache
PATH="$d/bin:$ORIG_PATH" TMPDIR="$d/tmp" FAKE_MARK="${MARK}5" _kl_detect 2>/dev/null; rc=$?
assert_eq "H23 control: a hung tool is inconclusive (2)" "2" "$rc"
assert_eq "H23 control: ...and cleanup does kill the unfinished child" "yes" "$([ "$(grep -c . "$H23_LOG")" -ge 1 ] && echo yes || echo no)"
kill_survivors "sleep ${MARK}5"
eval "$(declare -f _h23_real_kill_tree | sed '1s/^_h23_real_kill_tree/_kl_kill_tree/')"
reset_cache

echo ""
echo "===== Results: $pass passed, $fail failed ====="
[ "$fail" -eq 0 ] || exit 1
