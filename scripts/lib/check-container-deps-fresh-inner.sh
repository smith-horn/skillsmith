#!/bin/sh
# scripts/lib/check-container-deps-fresh-inner.sh
# SMI-6006: the actual lock + self-heal logic, run INSIDE skillsmith-dev-1.
#
# Split out from check-container-deps-fresh.sh (the host-side dispatcher)
# so this file can be executed directly via `docker exec ... sh
# scripts/lib/check-container-deps-fresh-inner.sh` (no shell-quoting/escaping
# hazard from inlining it as a string) and sourced by tests. Runs as ONE
# continuous process for the whole critical section: acquire -> check ->
# install -> write-sentinel -> release.
#
# SMI-7362: the critical section is serialized by a kernel flock(2) on
# node_modules/.skillsmith-deps.flock, held on descriptor 9 for this
# process's life. The kernel frees it when the last descriptor on that open
# file closes, on any exit including SIGKILL, so there is no owner token and
# no stale-owner reclaim. The mkdir/owner-token/reclaim-mutex lock this
# replaces could strand itself (a waiter's `.reclaiming` dir made the
# reclaimer's rmdir of the lock dir fail, leaving an ownerless dir nothing
# ever freed) and was seen on CI letting two installs run at once. Plan:
# docs/internal/implementation/smi-7362-kernel-locks-for-hook-races.md.
#
# Invariant (plan P-2): a child that inherited descriptor 9 (npm install and
# what it spawns) keeps the lock until it exits. That is intended: a running
# install must keep others out. A waiter is bounded by the timeout below.
#
# Transition handshake (owner decision 2026-12-16, after the pre-merge gate
# showed that old guards can't see a flock): guards from older branches
# still use the mkdir lock directory node_modules/.skillsmith-deps-lock.
# After taking the flock, this guard ALSO takes that directory in the old
# protocol (mkdir, then a live "pid:nonce" owner file), so old guards wait
# for it, and removes it on release. If the directory exists:
# - a live owner, an ownerless directory under a minute old (an old guard
#   between its mkdir and its owner write), or an active old reclaimer
#   (.reclaiming present) is waited on, then treated as a timeout;
# - a dead owner, or an ownerless directory over a minute old (the
#   stranding), is cleared with rm + rmdir only (never .reclaiming), and the
#   guard publishes itself.
# Delete this transition code 14 days after it reaches main.
#
# Paths are relative to cwd, which the caller (`docker exec -w /app`) sets to
# the container's /app, or which tests set to a fake app directory.
#
# Tunables (SKILLSMITH_LOCK_MAX_TRIES, SKILLSMITH_LOCK_SLEEP_SECS) come from
# the environment (`docker exec -e` from the caller, validated there). The
# flock wait is their product; the legacy wait polls MAX_TRIES times.
#
# Test seams: SKILLSMITH_LOCK_TEST_SOURCE=1 makes sourcing this file skip
# the main flow. SKILLSMITH_LOCK_EVENT_LOG, if set, names a file that gets
# one "<epoch-ns> <pid> ACQ|REL" line per acquire/release, so tests can
# assert that critical sections never overlap. The caller never forwards it
# into the container, so it is inert in production.
#
# POSIX sh — no `local`, no `[[ ]]`, no arrays.

LOCK_FILE="node_modules/.skillsmith-deps.flock"
LEGACY_DIR="node_modules/.skillsmith-deps-lock"
LOCK_HELD=0

_lock_event() {
    if [ -n "${SKILLSMITH_LOCK_EVENT_LOG:-}" ]; then
        printf '%s %s %s\n' "$(date +%s%N)" "$$" "$1" >> "$SKILLSMITH_LOCK_EVENT_LOG"
    fi
}

# Prints live, stale or absent for the legacy mkdir lock directory.
legacy_state() {
    if [ ! -d "$LEGACY_DIR" ]; then
        echo absent
        return 0
    fi
    _tok=$(cat "$LEGACY_DIR/owner" 2>/dev/null)
    _pid=${_tok%%:*}
    if [ -n "$_pid" ]; then
        if kill -0 "$_pid" 2>/dev/null; then echo live; else echo stale; fi
        return 0
    fi
    # Ownerless: stale only once older than a minute (an old guard writes
    # its owner file right after its mkdir).
    if [ -n "$(find "$LEGACY_DIR" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
        echo stale
    else
        echo live
    fi
}

# Tries to publish this guard in the legacy protocol: mkdir the legacy lock
# directory and write a live owner in the old "pid:nonce" format, so old
# guards (which only understand the directory) wait for us. Returns 0 when
# published, 1 when the directory exists and is not ours to clear yet.
#
# The owner PID is a LEASE process, not this shell: `flock "$LOCK_FILE" true`
# started with fd 9 closed, so it blocks behind our flock and stays alive
# exactly as long as anything holds fd 9 (this guard, npm, npm's children).
# If this guard is SIGKILLed mid-install, npm keeps the flock, the lease
# stays alive, and old guards keep waiting; when the last holder exits the
# lease takes the lock for an instant and exits, and old guards may reclaim.
_legacy_publish() {
    if mkdir "$LEGACY_DIR" 2>/dev/null; then
        printf '%s\n' "$LEGACY_TOKEN" > "$LEGACY_DIR/owner"
        LEGACY_PUBLISHED=1
        return 0
    fi
    # Never touch it while an old guard is mid-reclaim (.reclaiming exists):
    # after its own dead-owner check it removes whatever owner file is there,
    # which could be ours. It finishes in milliseconds; wait instead.
    [ -d "$LEGACY_DIR/.reclaiming" ] && return 1
    # An entry left by another NEW-protocol session ("<lease>:smi7362") is
    # stale whenever we hold the flock: that session no longer holds it. Its
    # lease is alive only because it is queued behind US, so judging it by
    # PID would deadlock until the timeout.
    _cur=$(cat "$LEGACY_DIR/owner" 2>/dev/null)
    case "$_cur" in
        *:smi7362) _st=stale ;;
        *) _st=$(legacy_state) ;;
    esac
    if [ "$_st" = stale ]; then
        # Clear with rm + rmdir only, never deleting .reclaiming: if an old
        # reclaimer slipped in meanwhile, rmdir fails and we simply wait.
        rm -f "$LEGACY_DIR/owner"
        rmdir "$LEGACY_DIR" 2>/dev/null || return 1
        _legacy_publish
        return $?
    fi
    return 1
}

# Returns 0 holding both locks, 1 on timeout, 2 if the lock file can't be
# opened (missing or read-only node_modules: not contention, reported apart).
acquire() {
    _tries="${SKILLSMITH_LOCK_MAX_TRIES:-45}"
    _sleep="${SKILLSMITH_LOCK_SLEEP_SECS:-2}"
    _wait=$(awk -v t="$_tries" -v s="$_sleep" 'BEGIN { print t * s }')
    # Probe in a subshell: a failed redirection on the special builtin
    # `exec` would make POSIX sh exit the whole script, skipping this check.
    if ! ( : >>"$LOCK_FILE" ) 2>/dev/null; then
        return 2
    fi
    exec 9>>"$LOCK_FILE"
    if ! flock -w "$_wait" 9; then
        exec 9>&-
        return 1
    fi
    # The lease (see _legacy_publish): fd 9 closed, so it waits on our flock.
    # When it finally gets the lock (every real holder gone), it removes our
    # legacy entry if that entry still names it ($PPID of its sh is the
    # flock process, $!). That matters after a SIGKILL: the orphaned lease
    # can end up a zombie under a PID 1 that never reaps (the dev container's
    # is `tail -f /dev/null`), which `kill -0` would report as alive forever.
    flock "$LOCK_FILE" sh -c '
        o=$(cat "$1/owner" 2>/dev/null)
        if [ "$o" = "$PPID:smi7362" ] && mv "$1" "$1.released.$PPID" 2>/dev/null; then
            rm -rf "$1.released.$PPID"
        fi
    ' _ "$LEGACY_DIR" 9>&- </dev/null >/dev/null 2>&1 &
    LEASE_PID=$!
    LEGACY_TOKEN="$LEASE_PID:smi7362"
    _n=0
    while ! _legacy_publish; do
        _n=$((_n + 1))
        if [ "$_n" -ge "$_tries" ]; then
            _reap_lease
            exec 9>&-
            return 1
        fi
        sleep "$_sleep"
    done
    LOCK_HELD=1
    _lock_event ACQ
    return 0
}

release() {
    if [ "$LOCK_HELD" = "1" ]; then
        _lock_event REL
        LOCK_HELD=0
        if [ "${LEGACY_PUBLISHED:-0}" = "1" ]; then
            # Move our entry aside atomically, then delete it. `mv` doesn't
            # need the directory empty, so an old waiter's .reclaiming inside
            # can't make it fail and strand an ownerless directory (which old
            # guards never reclaim). Only if the entry is still ours.
            if [ "$(cat "$LEGACY_DIR/owner" 2>/dev/null)" = "$LEGACY_TOKEN" ] \
                && mv "$LEGACY_DIR" "$LEGACY_DIR.released.$$" 2>/dev/null; then
                rm -rf "$LEGACY_DIR.released.$$"
            fi
            LEGACY_PUBLISHED=0
        fi
        _reap_lease
        # Closing fd 9 releases the flock once npm and any other inheritor
        # have exited too. Accepted residual (owner, 2026-12-16, transition
        # only): our legacy entry is already gone here, so if npm left a
        # detached child still holding fd 9, an OLD-protocol guard could
        # install alongside it; new guards still wait on the flock.
        exec 9>&-
    fi
}

# Kill our own lease while it is still blocked on our flock, and reap it, so
# no orphan is left for a PID 1 that never reaps. Our legacy entry is
# already gone (or was never published), so the lease has nothing to do.
_reap_lease() {
    if [ -n "${LEASE_PID:-}" ]; then
        kill "$LEASE_PID" 2>/dev/null
        wait "$LEASE_PID" 2>/dev/null
        LEASE_PID=""
    fi
}

# SMI-6614 (ADR-158): mount check before any self-heal install, via the
# shared scripts/lib/node-modules-mount-gate.sh — checks every declared
# node_modules path (root + one per packages/*), not just root, since
# SMI-6516 detached nine of ten individually and a root-only check misses
# "root attached, one workspace detached." The helper normalizes every
# outcome to 0 (every path mounted with a volume-shaped root) / 32 (>=1
# detached, mounted but not volume-shaped, or ambiguous — stderr names
# each) / 127 (mountinfo unreadable) — see that file's own header for the
# full contract and the residual it states plainly. Full history and
# code-review trail: docs/internal/implementation/smi-6614-6606-lockfile-drift-classifier.md.
#
# check-container-deps-fresh.sh's own `docker exec -e ...` forwards nothing
# mount-related, so this function always runs the real helper — there is no
# test-only branch to accidentally exercise instead. Tests point the
# helper's own SKILLSMITH_MOUNT_GATE_MOUNTINFO_TEST seam at a fixture
# mountinfo file, running the exact production code path.
_check_mountpoint() {
    sh scripts/lib/node-modules-mount-gate.sh
}

if [ "${SKILLSMITH_LOCK_TEST_SOURCE:-0}" = "1" ]; then
    return 0 2>/dev/null || exit 0
fi

trap release EXIT INT TERM

acquire
_acq_rc=$?
if [ "$_acq_rc" -eq 2 ]; then
    echo "LOCK_FILE_ERROR cannot open $(pwd)/$LOCK_FILE for writing (node_modules missing or read-only?)" >&2
    exit 6
elif [ "$_acq_rc" -ne 0 ]; then
    echo "LOCK_TIMEOUT" >&2
    exit 3
fi

if sh scripts/lib/check-node-modules-fresh.sh; then
    exit 0
fi

# Mount check sits AFTER the freshness check on purpose: a fresh or cosmetic
# tree needs no install at all, so a mount problem must not block an
# unrelated push. Both non-zero outcomes fail closed and print a distinct
# reason: 32 (>=1 path detached, mounted but not volume-shaped, or
# ambiguous) vs 127 (cannot verify at all — /proc/self/mountinfo is
# unreadable). Captures the helper's own stderr (swap-redirect: `2>&1
# 1>/dev/null` sends stderr to this command-substitution's target and
# discards real stdout, which the helper never uses anyway) so the per-path
# "MOUNT_DETACHED <path>" / "MOUNT_NOT_VOLUME <path> ..." / "MOUNT_AMBIGUOUS
# <path>" lines it prints relay all the way up to
# check-container-deps-fresh.sh's own $OUTPUT capture, naming exactly which
# path(s) are at fault instead of only ever blaming the root.
_mp_out="$(_check_mountpoint 2>&1 1>/dev/null)"
_mp_rc=$?
if [ "$_mp_rc" -ne 0 ]; then
    case "$_mp_rc" in
        32) printf '%s\n' "$_mp_out" >&2 ;;
        127) echo "MOUNT_CHECK_UNAVAILABLE $_mp_rc" >&2 ;;
        *) echo "MOUNT_CHECK_ERROR $_mp_rc" >&2 ;;
    esac
    exit 5
fi

echo "SELF_HEAL_START"
if ! npm install; then
    exit 4
fi
sh scripts/lib/check-node-modules-fresh.sh --write-sentinel
exit 0
