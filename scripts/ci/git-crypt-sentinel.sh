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

# One unlocked file does not prove the tree is unlocked, so verification reads
# EVERY non-empty file in both encrypted trees. Prints PLAINTEXT (none is
# ciphertext), CIPHERTEXT (all are), MIXED, MISSING or UNREADABLE; returns 0 for
# the first two only. grep narrows the files to those naming the marker; the
# header bytes of each then decide.
git_crypt_tree_state() {
  local tree state list file total cipher=0 plain=0 tree_cipher rc
  state="$(git_crypt_sentinel_state)" || {
    printf '%s\n' "$state"
    return 1
  }
  list="$(mktemp)" || {
    printf 'UNREADABLE\n'
    return 1
  }
  for tree in supabase/functions supabase/migrations; do
    if [[ ! -d "$tree" ]]; then
      rm -f "$list"
      printf 'MISSING\n'
      return 1
    fi
    if ! total="$(find "$tree" -type f -size +0 -print0 | LC_ALL=C tr -dc '\0' | wc -c | tr -d ' ')"; then
      rm -f "$list"
      printf 'UNREADABLE\n'
      return 1
    fi
    rc=0
    LC_ALL=C grep -rlaF --null GITCRYPT "$tree" >"$list" || rc=$?
    if [[ "$rc" -gt 1 ]]; then
      rm -f "$list"
      printf 'UNREADABLE\n'
      return 1
    fi
    tree_cipher=0
    while IFS= read -r -d '' file; do
      if [[ "$(git_crypt_sentinel_state "$file")" == "CIPHERTEXT" ]]; then
        tree_cipher=$((tree_cipher + 1))
      fi
    done <"$list"
    if [[ "$total" -eq 0 ]]; then
      rm -f "$list"
      printf 'MISSING\n'
      return 1
    fi
    cipher=$((cipher + tree_cipher))
    plain=$((plain + total - tree_cipher))
  done
  rm -f "$list"
  if [[ "$cipher" -eq 0 ]]; then
    printf 'PLAINTEXT\n'
  elif [[ "$plain" -eq 0 ]]; then
    printf 'CIPHERTEXT\n'
  else
    printf 'MIXED\n'
    return 1
  fi
}
