#!/usr/bin/env bash
# git-crypt-sentinel.sh -- SMI-7298 (ADR-186 section 3). The ONE sentinel check
# shared by declare-git-crypt-lane.sh and declare-git-crypt-locked-by-design.sh.
#
# Source it; do not execute it. It defines no top-level side effects.
#
# It reads the git-crypt header BYTES (NUL "GITCRYPT" NUL, 10 bytes) of a file
# that is encrypted in this repository. It does not trust a filename, a
# `git-crypt status` answer, or key presence. A missing or unreadable file is
# its own state, never "plaintext": a guard that treated "could not read" as
# "not encrypted" would let a broken checkout pass as an unlocked one.

# Path is relative to the workspace root, where every caller runs.
GIT_CRYPT_SENTINEL_PATH="supabase/functions/_shared/cors.ts"

# Prints exactly one of CIPHERTEXT, PLAINTEXT, MISSING, UNREADABLE and returns 0
# for the first two, 1 otherwise.
git_crypt_sentinel_state() {
  local file="${1:-$GIT_CRYPT_SENTINEL_PATH}"
  local hex
  if [[ ! -e "$file" ]]; then
    printf 'MISSING\n'
    return 1
  fi
  if [[ ! -f "$file" || ! -r "$file" ]]; then
    printf 'UNREADABLE\n'
    return 1
  fi
  # A file shorter than the header (including an empty one) is PLAINTEXT: it
  # cannot hold the header. Existence and readability were checked above.
  if ! hex="$(LC_ALL=C head -c 10 -- "$file" 2>/dev/null | LC_ALL=C od -An -tx1 | LC_ALL=C tr -d ' \n')"; then
    printf 'UNREADABLE\n'
    return 1
  fi
  if [[ "$hex" == "00474954435259505400" ]]; then
    printf 'CIPHERTEXT\n'
  else
    printf 'PLAINTEXT\n'
  fi
  return 0
}
