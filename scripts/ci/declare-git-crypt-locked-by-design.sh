#!/usr/bin/env bash
# declare-git-crypt-locked-by-design.sh -- SMI-7298 (ADR-186 section 1). A
# workflow that never receives the git-crypt key calls this before vitest. It
# requires both encrypted trees to be ciphertext and ONLY THEN writes
# SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=1 to $GITHUB_ENV. A workflow must never
# assign that variable itself: a static assignment precedes any check.
#
# Exit 1, writing nothing, when any file is plaintext, or a tree is missing or unreadable.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# A reader that fails never yields a state a caller would accept.
tree_state() {
  local out rc=0
  out="$(node "$SCRIPT_DIR/git-crypt-tree-state.mjs")" || rc=$?
  if [[ "$rc" -ne 0 ]]; then
    case "$out" in MIXED | MISSING) ;; *) out="UNREADABLE" ;; esac
  fi
  printf '%s\n' "$out"
}

if [[ -z "${GITHUB_ENV:-}" ]]; then
  printf '[locked-by-design] FATAL: GITHUB_ENV is unset or empty; nowhere to declare the lock\n' >&2
  exit 1
fi

state="$(tree_state)"
if [[ "$state" != "CIPHERTEXT" ]]; then
  printf '[locked-by-design] FAIL: the encrypted tree is %s, expected CIPHERTEXT. This lane is locked by design and must not hold plaintext; nothing was declared.\n' \
    "$state" >&2
  exit 1
fi

printf 'SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=1\n' >>"$GITHUB_ENV"
printf '[locked-by-design] encrypted trees are ciphertext; declared SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=1\n'
