#!/usr/bin/env bash
# declare-git-crypt-locked-by-design.sh -- SMI-7298 (ADR-186 section 1). A
# workflow that never receives the git-crypt key calls this before vitest. It
# requires the sentinel to be ciphertext and ONLY THEN writes
# SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=1 to $GITHUB_ENV. A workflow must never
# assign that variable itself: a static assignment precedes any check.
#
# Exit 1, writing nothing, when the sentinel is plaintext, missing or unreadable.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=scripts/ci/git-crypt-sentinel.sh
source "$SCRIPT_DIR/git-crypt-sentinel.sh"
if ! declare -F git_crypt_sentinel_state >/dev/null; then
  printf '[locked-by-design] FATAL: git-crypt-sentinel.sh did not load\n' >&2
  exit 1
fi

if [[ -z "${GITHUB_ENV:-}" ]]; then
  printf '[locked-by-design] FATAL: GITHUB_ENV is unset or empty; nowhere to declare the lock\n' >&2
  exit 1
fi

state="$(git_crypt_sentinel_state)"
if [[ "$state" != "CIPHERTEXT" ]]; then
  printf '[locked-by-design] FAIL: sentinel %s is %s, expected CIPHERTEXT. This lane is locked by design and must not hold plaintext; nothing was declared.\n' \
    "$GIT_CRYPT_SENTINEL_PATH" "$state" >&2
  exit 1
fi

printf 'SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=1\n' >>"$GITHUB_ENV"
printf '[locked-by-design] sentinel is ciphertext; declared SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=1\n'
