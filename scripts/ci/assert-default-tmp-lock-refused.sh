#!/usr/bin/env bash
# assert-default-tmp-lock-refused.sh -- SMI-7298 (Change 2). The host
# post-merge-verify lane mounts an exec tmpfs for its fixtures, which would hide
# the worktree lifecycle lock's refusal of the runner's real default temp dir.
# This runs the REAL lock against a fresh git repo on that default temp dir
# (TMPDIR unset) and checks the result against the allowlist, which is
# worktree_lifecycle_fs_supported and nothing else:
#
#   non-empty fstype outside the allowlist -> acquire must return 76
#   fstype on the allowlist                -> acquire 0, then release 0
#   empty stat output, or stat failed      -> fail
#
# Exit 0 when the measured fs got exactly the codes its row requires, 1 in
# every other case. The fixture is removed by an EXIT trap on every path.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=../_lib.sh
source "$SCRIPT_DIR/../_lib.sh"
# shellcheck source=../lib/worktree-lifecycle.sh
source "$SCRIPT_DIR/../lib/worktree-lifecycle.sh"

fail() {
    printf '::error::[default-tmp-lock] %s\n' "$*" >&2
    exit 1
}

fixture=""
acquired=0
cleanup() {
    if [[ "$acquired" == 1 ]]; then
        worktree_lifecycle_lock_release
    fi
    if [[ -n "$fixture" ]]; then
        rm -rf -- "$fixture"
    fi
}
trap cleanup EXIT

default_tmp="$(env -u TMPDIR node -p "require('os').tmpdir()")" || fail "could not resolve the default temp dir"
[[ -n "$default_tmp" && -d "$default_tmp" ]] || fail "default temp dir '$default_tmp' is not a directory"

fixture="$(mktemp -d "$default_tmp/smi7298-default-tmp-lock.XXXXXX")" || fail "mktemp -d in $default_tmp failed"
printf 'fixture=%s\n' "$fixture"
git init -q "$fixture" || fail "git init in $fixture failed"

fstype="$(stat -f -c %T "$default_tmp")"
stat_rc=$?
printf 'default_tmp=%s fstype=%s\n' "$default_tmp" "$fstype"
[[ "$stat_rc" -eq 0 ]] || fail "stat -f -c %T $default_tmp exited $stat_rc"
[[ -n "$fstype" ]] || fail "stat -f -c %T $default_tmp printed nothing"

if worktree_lifecycle_fs_supported "$default_tmp"; then supported=1; else supported=0; fi

if worktree_lifecycle_lock_acquire "$fixture" 5 assert-default-tmp-lock-refused; then rc=0; else rc=$?; fi
[[ "$rc" -eq 0 ]] && acquired=1

if [[ "$supported" == 0 ]]; then
    [[ "$rc" -eq 76 ]] || fail "fstype '$fstype' is outside the allowlist, so acquire must return 76; it returned $rc"
    printf 'refused as designed (76): %s\n' "$fstype"
    exit 0
fi

[[ "$rc" -eq 0 ]] || fail "fstype '$fstype' is supported, but worktree_lifecycle_lock_acquire returned $rc"
if worktree_lifecycle_lock_release; then rrc=0; else rrc=$?; fi
# Clear the flag only after a clean release, so a failed one is retried by the trap.
[[ "$rrc" -eq 0 ]] || fail "fstype '$fstype' is supported, but worktree_lifecycle_lock_release returned $rrc"
acquired=0
printf 'refusal not applicable: %s is supported\n' "$fstype"
exit 0
