#!/bin/sh
# scripts/tests/_lib/legacy-deps-lock.sh — SMI-7362 test fixture.
# The OLD (pre-SMI-7362) pre-push self-heal lock protocol: LOCK_DIR..release()
# below are copied verbatim from check-container-deps-fresh-inner.sh as of
# main 0ed5a0bd, except the marked TEST HOOKs that can pause an old reclaimer
# while it holds .reclaiming (two marked TEST HOOKs: before and after its
# dead-owner check). Used to race a real old-protocol guard against
# the new flock guard during the transition window.
#
# Run as: (cd <app dir> && sh legacy-deps-lock.sh)
# Env: SKILLSMITH_LOCK_MAX_TRIES, SKILLSMITH_LOCK_SLEEP_SECS (as the old
# guard), LEGACY_HOLD_SECS (simulated install time), SKILLSMITH_LOCK_EVENT_LOG
# (ACQ/REL lines, same format as the new guard), LEGACY_PAUSE_FILE and
# LEGACY_PAUSE2_FILE (hooks 1 and 2).
# Exit 0 after a full acquire/hold/release; 3 on timeout.

LOCK_DIR="node_modules/.skillsmith-deps-lock"
OWNER_FILE="$LOCK_DIR/owner"
RECLAIM_DIR="$LOCK_DIR/.reclaiming"
MY_TOKEN="$$:$(od -An -N4 -tu4 /dev/urandom 2>/dev/null | tr -d ' ' || echo 0)"

# Reclaim a lock whose recorded owner is confirmed dead. Mutexed via
# RECLAIM_DIR (its own mkdir is atomic) so only ONE waiter at a time ever
# evaluates + acts on staleness for a given lock — this is what prevents the
# multi-reclaimer race: without it, two waiters can both read the same dead
# owner, and while one is removing the stale lock a third process can
# legitimately acquire a fresh one, which the OTHER waiter (still mid-reclaim
# on stale information) would then delete out from under it. Re-verifying
# ownership immediately before deleting, INSIDE the mutex, closes the window
# where a fresh holder appeared between this waiter's initial staleness read
# and it winning the reclaim mutex.
#
# $1 — the owner token this caller believes is dead (from its own read of
# OWNER_FILE moments earlier). Only removes the lock if OWNER_FILE still says
# exactly that token at the moment this process wins the reclaim mutex.
try_reclaim() {
    if ! mkdir "$RECLAIM_DIR" 2>/dev/null; then
        return 1   # someone else is already evaluating/reclaiming this lock
    fi
    # TEST HOOK (not in the original): pause here, holding .reclaiming, while
    # LEGACY_PAUSE_FILE exists; signal arrival by creating <file>.in.
    if [ -n "${LEGACY_PAUSE_FILE:-}" ] && [ -e "$LEGACY_PAUSE_FILE" ]; then
        : > "$LEGACY_PAUSE_FILE.in"
        while [ -e "$LEGACY_PAUSE_FILE" ]; do sleep 0.05; done
    fi
    cur=$(cat "$OWNER_FILE" 2>/dev/null)
    if [ "$cur" = "$1" ]; then
        # TEST HOOK 2 (not in the original): pause AFTER confirming the dead
        # owner and BEFORE removing it, while LEGACY_PAUSE2_FILE exists.
        if [ -n "${LEGACY_PAUSE2_FILE:-}" ] && [ -e "$LEGACY_PAUSE2_FILE" ]; then
            : > "$LEGACY_PAUSE2_FILE.in"
            while [ -e "$LEGACY_PAUSE2_FILE" ]; do sleep 0.05; done
        fi
        rm -f "$OWNER_FILE"
        rmdir "$RECLAIM_DIR" 2>/dev/null
        rmdir "$LOCK_DIR" 2>/dev/null
    else
        rmdir "$RECLAIM_DIR" 2>/dev/null
    fi
    return 0
}

acquire() {
    tries=0
    while [ "$tries" -lt "${SKILLSMITH_LOCK_MAX_TRIES:-45}" ]; do
        if mkdir "$LOCK_DIR" 2>/dev/null; then
            printf "%s\n" "$MY_TOKEN" > "$OWNER_FILE"
            return 0
        fi
        if [ -f "$OWNER_FILE" ]; then
            owner_token=$(cat "$OWNER_FILE" 2>/dev/null)
            owner_pid=${owner_token%%:*}
            if [ -n "$owner_pid" ] && ! kill -0 "$owner_pid" 2>/dev/null; then
                try_reclaim "$owner_token"
            fi
        fi
        sleep "${SKILLSMITH_LOCK_SLEEP_SECS:-2}"
        tries=$((tries + 1))
    done
    return 1
}

# Ownership check: only ever removes a lock whose owner file still names
# THIS process's own token — a lock legitimately reclaimed and re-acquired
# by someone else since is left completely untouched.
release() {
    if [ -f "$OWNER_FILE" ]; then
        cur=$(cat "$OWNER_FILE" 2>/dev/null)
        if [ "$cur" = "$MY_TOKEN" ]; then
            rm -f "$OWNER_FILE"
            rmdir "$LOCK_DIR" 2>/dev/null
        fi
    fi
}

_ev() {
    if [ -n "${SKILLSMITH_LOCK_EVENT_LOG:-}" ]; then
        printf '%s %s %s\n' "$(date +%s%N)" "$$" "$1" >> "$SKILLSMITH_LOCK_EVENT_LOG"
    fi
}

trap release EXIT INT TERM
if ! acquire; then
    exit 3
fi
_ev ACQ
sleep "${LEGACY_HOLD_SECS:-1}"
_ev REL
exit 0
