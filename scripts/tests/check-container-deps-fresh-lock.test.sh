#!/usr/bin/env bash
# scripts/tests/check-container-deps-fresh-lock.test.sh
# SMI-6006 / SMI-7362 — scripts/lib/check-container-deps-fresh-inner.sh lock
# tests. Since SMI-7362 the self-heal is serialized by a kernel flock on
# node_modules/.skillsmith-deps.flock (the kernel frees it when the last
# descriptor closes, so there is no stale-owner reclaim), plus a one-way
# check of the legacy mkdir lock directory left by older guards.
#
# Scenarios: S5 live holder times out; S5b live legacy owner blocks; S6 a
# SIGKILLed holder frees the lock; S6b a child that inherited the descriptor
# keeps it until the child exits; S6c-e legacy dead-owner / old ownerless
# removed, fresh ownerless respected; S7 barrier race; S8 concurrent guards
# never overlap acquire-to-release (test-only event log, SMI-7362 P-3).
#
# SMI-6437: split out of check-container-deps-fresh.test.sh. Sources the same
# shared setup as the sibling file.
#
# Run: bash scripts/tests/check-container-deps-fresh-lock.test.sh
#
# File-wide: every scenario sets FAKE_* / SKILLSMITH_* vars read only inside
# run_guard() (in the sourced fixtures file) and reads $pass/$fail (assigned
# by that file's assert_eq()); shellcheck can't follow that across files.
# shellcheck disable=SC2034,SC2154

set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_lib/check-container-deps-fresh-fixtures.sh
source "$SELF_DIR/_lib/check-container-deps-fresh-fixtures.sh"

LOCKF_NAME=".skillsmith-deps.flock"
LEGACY_NAME=".skillsmith-deps-lock"

# Runs the guard directly (not via run_guard) with the mount-gate seams and
# extra env, for scenarios that need their own timing. $1 main repo, $2 app.
direct_guard() {
  local main="$1" app="$2"
  shift 2
  ( cd "$main" && env FAKE_APP_DIR="$app" SKILLSMITH_MOUNT_GATE_APP_ROOT_TEST="$app" \
      SKILLSMITH_MOUNT_GATE_MOUNTINFO_TEST="$(fake_mountinfo_path "$app")" \
      FAKE_DOCKER_LOG="$(mktemp)" SKILLSMITH_NATIVE_CHECK_TEST=ok "$@" "$GUARD" </dev/null >/dev/null 2>&1; echo $? )
}

# Starts a background holder of the new flock for $2 seconds; prints its PID.
# The holder's own `sleep` closes the descriptor (9>&-), so only the holder
# shell itself holds the lock.
start_holder() {
  local app="$1" secs="$2"
  ( exec 9>>"$app/node_modules/$LOCKF_NAME"; flock 9; : > "$app/holder.ready"; sleep "$secs" 9>&- ) >/dev/null 2>&1 &
  echo $!
}

wait_for_file() { local f="$1" n=0; while [ ! -e "$f" ] && [ "$n" -lt 100 ]; do sleep 0.05; n=$((n + 1)); done; }

# =========================================================================
# S5: a live holder of the flock -> the guard times out (exit 1), no install
# =========================================================================
MAIN5="$TMP_ROOT/main5"; APP5="$TMP_ROOT/app5"
setup_main_repo "$MAIN5"; setup_fake_app_dir "$APP5" stale
H5=$(start_holder "$APP5" 30); wait_for_file "$APP5/holder.ready"
: > "$NPM_CALL_LOG"
rc=$(direct_guard "$MAIN5" "$APP5" SKILLSMITH_LOCK_MAX_TRIES=2 SKILLSMITH_LOCK_SLEEP_SECS=0)
kill "$H5" 2>/dev/null || true; wait "$H5" 2>/dev/null || true
assert_eq "S5: live flock holder -> guard fails (not silently proceeding)" "1" "$rc"
assert_eq "S5: npm install NOT called while the lock is held" "0" "$(npm_call_count)"

# =========================================================================
# S5b: a legacy (old-protocol) lock directory with a LIVE owner blocks the
# new guard (exit 1, no install) and is left untouched.
# =========================================================================
MAIN5B="$TMP_ROOT/main5b"; APP5B="$TMP_ROOT/app5b"
setup_main_repo "$MAIN5B"; setup_fake_app_dir "$APP5B" stale
mkdir -p "$APP5B/node_modules/$LEGACY_NAME"
printf '%s:%s\n' "$$" "$(date +%s)" > "$APP5B/node_modules/$LEGACY_NAME/owner"
: > "$NPM_CALL_LOG"
rc=$(direct_guard "$MAIN5B" "$APP5B" SKILLSMITH_LOCK_MAX_TRIES=2 SKILLSMITH_LOCK_SLEEP_SECS=0)
assert_eq "S5b: live legacy owner -> guard fails" "1" "$rc"
assert_eq "S5b: npm install NOT called under a live legacy owner" "0" "$(npm_call_count)"
assert_eq "S5b: live legacy lock left in place" "yes" "$([ -f "$APP5B/node_modules/$LEGACY_NAME/owner" ] && echo yes || echo no)"

# =========================================================================
# S6: a holder SIGKILLed mid-hold frees the lock; the next guard self-heals
# exactly once. (Replaces the old dead-PID reclaim test: nothing to reclaim.)
# =========================================================================
MAIN6="$TMP_ROOT/main6"; APP6="$TMP_ROOT/app6"
setup_main_repo "$MAIN6"; setup_fake_app_dir "$APP6" stale
H6=$(start_holder "$APP6" 30); wait_for_file "$APP6/holder.ready"
kill -9 "$H6" 2>/dev/null || true; wait "$H6" 2>/dev/null || true
: > "$NPM_CALL_LOG"
rc=$(direct_guard "$MAIN6" "$APP6" SKILLSMITH_LOCK_MAX_TRIES=2 SKILLSMITH_LOCK_SLEEP_SECS=0)
assert_eq "S6: SIGKILLed holder frees the lock, self-heal proceeds" "0" "$rc"
assert_eq "S6: npm install called exactly once" "1" "$(npm_call_count)"
assert_eq "S6: sentinel rewritten" "$(sha256sum "$APP6/package-lock.json" | cut -d' ' -f1)" "$(cat "$APP6/node_modules/.skillsmith-deps-hash")"

# =========================================================================
# S6b (SMI-7362 P-2): the holder is SIGKILLed while a child it spawned still
# holds the inherited descriptor. The lock stays held until that child
# exits; the next guard acquires only after the child is gone.
# =========================================================================
MAIN6B="$TMP_ROOT/main6b"; APP6B="$TMP_ROOT/app6b"; EV6B="$TMP_ROOT/s6b.ev"
setup_main_repo "$MAIN6B"; setup_fake_app_dir "$APP6B" stale
( exec 9>>"$APP6B/node_modules/$LOCKF_NAME"; flock 9
  ( sleep 6; date +%s%N > "$APP6B/child.end" ) &
  : > "$APP6B/holder.ready"; sleep 30 9>&- ) >/dev/null 2>&1 &
H6B=$!; wait_for_file "$APP6B/holder.ready"
kill -9 "$H6B" 2>/dev/null || true; wait "$H6B" 2>/dev/null || true
: > "$NPM_CALL_LOG"; : > "$EV6B"
rc=$(direct_guard "$MAIN6B" "$APP6B" SKILLSMITH_LOCK_MAX_TRIES=12 SKILLSMITH_LOCK_SLEEP_SECS=1 SKILLSMITH_LOCK_EVENT_LOG="$EV6B")
ACQ6B=$(awk '$3=="ACQ"{print $1; exit}' "$EV6B")
# Wait for the child's own end marker: if the guard returned early (no lock),
# the marker isn't written yet, and a missing value must fail, not compare.
n6b=0; while [ ! -s "$APP6B/child.end" ] && [ "$n6b" -lt 200 ]; do sleep 0.05; n6b=$((n6b + 1)); done
END6B=$(cat "$APP6B/child.end" 2>/dev/null)
assert_eq "S6b: guard proceeds once the inheriting child exits" "0" "$rc"
assert_eq "S6b: guard acquired only after the child exited" "yes" "$([ -n "$ACQ6B" ] && [ -n "$END6B" ] && [ "$ACQ6B" -ge "$END6B" ] && echo yes || echo no)"

# =========================================================================
# S6c-e: legacy lock directory states. Dead owner and old ownerless (the
# measured stranding) are removed and the guard proceeds; a FRESH ownerless
# directory may be an old guard between its mkdir and its owner write, so it
# is respected (exit 1).
# =========================================================================
legacy_case() { # $1 name, $2 owner-content-or-empty, $3 age-minutes, [$4 max-tries, default 2]
  local main="$TMP_ROOT/main-$1" app="$TMP_ROOT/app-$1"
  setup_main_repo "$main"; setup_fake_app_dir "$app" stale
  mkdir -p "$app/node_modules/$LEGACY_NAME"
  [ -n "$2" ] && printf '%s\n' "$2" > "$app/node_modules/$LEGACY_NAME/owner"
  [ "$3" -gt 0 ] && touch -d "-$3 minutes" "$app/node_modules/$LEGACY_NAME"
  : > "$NPM_CALL_LOG"
  LC_RC=$(direct_guard "$main" "$app" SKILLSMITH_LOCK_MAX_TRIES="${4:-2}" SKILLSMITH_LOCK_SLEEP_SECS=0)
  LC_LEFT=$([ -d "$app/node_modules/$LEGACY_NAME" ] && echo yes || echo no)
}
( : ) & DEAD6=$!; wait "$DEAD6" 2>/dev/null || true
legacy_case dead "$DEAD6:0" 0
assert_eq "S6c: dead-owner legacy lock -> removed, guard proceeds" "0|1|no" "$LC_RC|$(npm_call_count)|$LC_LEFT"
legacy_case stranded "" 5
assert_eq "S6d: old ownerless legacy lock (the measured stranding) -> removed, guard proceeds" "0|1|no" "$LC_RC|$(npm_call_count)|$LC_LEFT"
legacy_case fresh "" 0
assert_eq "S6e: fresh ownerless legacy lock -> respected (exit 1, no install, kept)" "1|0|yes" "$LC_RC|$(npm_call_count)|$LC_LEFT"
# S6f: clearing stale legacy state must not spend the last try: with one
# try allowed, the guard still proceeds right after removing it.
legacy_case dead1 "$DEAD6:0" 0 1
assert_eq "S6f: stale legacy lock cleared on the only try -> guard proceeds" "0|1|no" "$LC_RC|$(npm_call_count)|$LC_LEFT"

# =========================================================================
# S7: barrier race. B starts only once A's fake npm has recorded its call,
# so B provably arrives during A's install; exactly one install results.
# =========================================================================
MAIN7A="$TMP_ROOT/main7a"; MAIN7B="$TMP_ROOT/main7b"; APP7="$TMP_ROOT/app7"
setup_main_repo "$MAIN7A"; setup_main_repo "$MAIN7B"; setup_fake_app_dir "$APP7" stale
: > "$NPM_CALL_LOG"
direct_guard "$MAIN7A" "$APP7" FAKE_NPM_DELAY=2 > "$TMP_ROOT/s7-a.rc" &
PID_A=$!
barrier_tries=0
while [ ! -s "$NPM_CALL_LOG" ] && [ "$barrier_tries" -lt 100 ]; do sleep 0.1; barrier_tries=$((barrier_tries + 1)); done
assert_eq "S7: barrier — A's install actually started before B launches" "yes" "$([ -s "$NPM_CALL_LOG" ] && echo yes || echo no)"
direct_guard "$MAIN7B" "$APP7" FAKE_NPM_DELAY=2 > "$TMP_ROOT/s7-b.rc" &
PID_B=$!
wait "$PID_A" "$PID_B"
assert_eq "S7: invocation A exits 0" "0" "$(cat "$TMP_ROOT/s7-a.rc")"
assert_eq "S7: invocation B exits 0" "0" "$(cat "$TMP_ROOT/s7-b.rc")"
assert_eq "S7: npm install called exactly once despite B starting mid-install" "1" "$(npm_call_count)"

# =========================================================================
# S8 (SMI-7362 P-3): two guards launched together. The test-only event log
# records ACQ and REL per process; their acquire-to-release intervals must
# never overlap (mutual exclusion over the whole critical section, not just
# the install), and exactly one install results.
# =========================================================================
MAIN8A="$TMP_ROOT/main8a"; MAIN8B="$TMP_ROOT/main8b"; APP8="$TMP_ROOT/app8"; EV8="$TMP_ROOT/s8.ev"
setup_main_repo "$MAIN8A"; setup_main_repo "$MAIN8B"; setup_fake_app_dir "$APP8" stale
: > "$NPM_CALL_LOG"; : > "$EV8"
direct_guard "$MAIN8A" "$APP8" FAKE_NPM_DELAY=1 SKILLSMITH_LOCK_EVENT_LOG="$EV8" > "$TMP_ROOT/s8-a.rc" &
PID_8A=$!
direct_guard "$MAIN8B" "$APP8" FAKE_NPM_DELAY=1 SKILLSMITH_LOCK_EVENT_LOG="$EV8" > "$TMP_ROOT/s8-b.rc" &
PID_8B=$!
wait "$PID_8A" "$PID_8B"
assert_eq "S8: invocation A exits 0" "0" "$(cat "$TMP_ROOT/s8-a.rc")"
assert_eq "S8: invocation B exits 0" "0" "$(cat "$TMP_ROOT/s8-b.rc")"
assert_eq "S8: two acquires and two releases logged" "2|2" "$(grep -c ' ACQ' "$EV8")|$(grep -c ' REL' "$EV8")"
# Sorted by time, the events must alternate ACQ REL ACQ REL with each REL
# from the same PID as the ACQ before it.
S8_SEQ=$(sort -n "$EV8" | awk '{printf "%s:%s ", $3, $2}')
S8_OK=$(sort -n "$EV8" | awk '
  NR%2==1 { if ($3!="ACQ") bad=1; p=$2 }
  NR%2==0 { if ($3!="REL" || $2!=p) bad=1 }
  END { print (bad || NR!=4) ? "no" : "yes" }')
assert_eq "S8: acquire-to-release intervals never overlap ($S8_SEQ)" "yes" "$S8_OK"
assert_eq "S8: exactly one self-heal" "1" "$(npm_call_count)"

echo ""
echo "======================================"
echo "Results: $pass passed, $fail failed"
echo "======================================"
[ "$fail" -eq 0 ]
