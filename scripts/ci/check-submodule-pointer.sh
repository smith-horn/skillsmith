#!/usr/bin/env bash
# scripts/ci/check-submodule-pointer.sh
# SMI-6260 Wave 1 — docs/internal (and other .gitmodules mount) gitlink
# ancestry gate. Full design:
# docs/internal/implementation/smi-6260-docs-internal-pointer-regression-gate.md
# ("Design decisions" section — binding, reviewed twice).
#
# Closes the PR #2609 failure mode: a submodule pointer bump that LOOKS like
# a clean forward move (git diff/git status show a normal single-line SHA
# change) but is actually a regression relative to the submodule's own
# upstream history, or relative to what the target ref already registers.
#
# Usage:
#   check-submodule-pointer.sh --mode=<block|warn> [--ref=<ref>]
#     [--target=<ref>] [--before=<sha>] [--pat-available=<true|false>]
#
#   --mode=block   CI (pointer-check / pointer-autorepair). Exits non-zero
#                  if any BLOCKING_MOUNTS entry FAILs. Retries a failed
#                  fetch once before reporting R-FETCH.
#   --mode=warn    Pre-push (.husky/pre-push). Always exits 0 — advisory
#                  only; the hard gate is Wave 2's CI job. No fetch retry
#                  (a local failure is cheap to re-run manually).
#   --ref          The ref under test — source of S. Default: HEAD.
#   --target       The diff-base / "already registered" ref — source of B,
#                  and (with --before absent) the R0 diff base too.
#                  Default: origin/main.
#   --before       Overrides --target as B's source ref (post-merge
#                  B_prev reconstruction from `github.event.before`; Wave 2
#                  uses this — Wave 1 accepts and honors the flag without a
#                  caller that passes it yet).
#   --pat-available  Whether a credential is available to fetch a private
#                  mount's remote (R8/R9). Default: true (a local
#                  --mode=warn run uses the developer's own git
#                  credentials, not a CI-issued PAT).
#   --require-initialized  (SMI-7345) A touched mount that is not checked out is
#                  a FAIL (R-UNINIT) instead of a SKIP. CI passes it when the
#                  fetch step decided to fetch, so a missing checkout can never
#                  read as a pass. A non-blocking mount prints WARN and exits 0,
#                  as for every other rule. Default: off (a developer's local
#                  push is never blocked by an uninitialized submodule).
#
# Generic over every .gitmodules entry (parse_gitmodules_mounts /
# get_mount_field in check-submodule-pointer.helpers.sh mirror
# scripts/ci/classify-changes.ts's getSubmoduleMounts()/isSubmoduleMount()
# exact-match discipline — never glob-match a mount path). Blocking
# behavior is gated per-mount by BLOCKING_MOUNTS below: only docs/internal
# is blocking in v1 (per the plan's "Scope boundary" design decision); the
# three skillsmith-strategy mounts are warn-only even under --mode=block.

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# SMI-6598: this `source` and the `sanitize_git_env` call below are BOTH
# checked, because neither is fatal on its own. This script sets `set -u`, not
# `set -e`, so a failed source does not halt it and a call to the resulting
# undefined function is only "command not found" — also non-fatal. Measured
# with the file removed and GIT_DIR poisoned to the submodule's own gitdir:
#
#   line 48: .../git-env-sanitize.sh: No such file or directory
#   line 59: sanitize_git_env: command not found
#   check-submodule-pointer.sh: no .gitmodules found — nothing to check.
#   exit=0
#
# REPO_ROOT below is resolved by a bare `git rev-parse --show-toplevel` with no
# -C and no wrapper (deliberately — outer calls are meant to inherit a
# LEGITIMATE worktree GIT_DIR). Unsanitized, a poisoned one redirects REPO_ROOT
# to the submodule, where .gitmodules does not exist, and the guard reports a
# silent clean pass. That is worse than the SMI-6569 bug it replaced, which was
# at least loud. Fail closed instead.
# shellcheck source=git-env-sanitize.sh
source "$SCRIPT_DIR/git-env-sanitize.sh" || {
    echo "check-submodule-pointer.sh: cannot source git-env-sanitize.sh — refusing to evaluate with an unverified git environment" >&2
    exit 2
}
# A bare `||` does not catch a PARTIALLY sourced file (a syntax error midway
# leaves the function undefined but the source status zero), so verify the
# contract directly rather than trusting that it was established.
if ! declare -F assert_git_env_sanitize_contract >/dev/null 2>&1; then
    echo "check-submodule-pointer.sh: git-env-sanitize.sh sourced but its contract helper is undefined — refusing to evaluate with an unverified git environment" >&2
    exit 2
fi
# Existence is not the contract. `declare -F sanitize_git_env` passes for a
# STALE copy of that file whose variable list predates what this script needs —
# demonstrated: a stub defining only `unset GIT_DIR` satisfied the existence
# check while GIT_CONFIG_COUNT stayed live. Require the version AND verify the
# function actually clears everything its own list claims.
_CSP_CONTRACT_ERR="$(assert_git_env_sanitize_contract 4)" || {
    echo "check-submodule-pointer.sh: git environment sanitizer failed its contract — ${_CSP_CONTRACT_ERR}; refusing to evaluate" >&2
    exit 2
}
# shellcheck source=check-submodule-pointer.helpers.sh
source "$SCRIPT_DIR/check-submodule-pointer.helpers.sh" || {
    echo "check-submodule-pointer.sh: cannot source check-submodule-pointer.helpers.sh — the rule engine is missing" >&2
    exit 2
}
if ! declare -F evaluate_mount >/dev/null 2>&1; then
    echo "check-submodule-pointer.sh: helpers sourced but evaluate_mount is undefined — the rule engine is incomplete" >&2
    exit 2
fi

# SMI-6569: clear the inherited git environment BEFORE resolving the repo root
# below. Every git call in this script and its helpers — outer-repo calls
# included — depends on this. See git-env-sanitize.sh for the executed
# counterexamples; the short version is that an inherited GIT_DIR pointed at a
# different valid repository makes the outer `ls-tree` return empty with exit
# 0, which evaluate_mount reads as "no gitlink entry, nothing to check" and
# reports as a PASS.
sanitize_git_env

# v1 blocking allowlist (plan's "Scope boundary" design decision). The three
# skillsmith-strategy mounts (.claude/skills, .claude/plans,
# .claude/hive-mind) run warn-only even under --mode=block.
BLOCKING_MOUNTS=("docs/internal")

MODE=""
REF="HEAD"
TARGET="origin/main"
BEFORE=""
PAT_AVAILABLE="true"
REQUIRE_INITIALIZED=0

for arg in "$@"; do
    case "$arg" in
        --mode=*) MODE="${arg#*=}" ;;
        --ref=*) REF="${arg#*=}" ;;
        --target=*) TARGET="${arg#*=}" ;;
        --before=*) BEFORE="${arg#*=}" ;;
        --pat-available=*) PAT_AVAILABLE="${arg#*=}" ;;
        --require-initialized) REQUIRE_INITIALIZED=1 ;;
        *)
            echo "check-submodule-pointer.sh: unknown argument: $arg" >&2
            exit 2
            ;;
    esac
done

if [ "$MODE" != "block" ] && [ "$MODE" != "warn" ]; then
    echo "Usage: $0 --mode=<block|warn> [--ref=<ref>] [--target=<ref>] [--before=<sha>] [--pat-available=<true|false>] [--require-initialized]" >&2
    exit 2
fi

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)"
if [ -z "$REPO_ROOT" ]; then
    echo "check-submodule-pointer.sh: not inside a git repository" >&2
    exit 2
fi

GITMODULES="$REPO_ROOT/.gitmodules"
if [ ! -f "$GITMODULES" ]; then
    echo "check-submodule-pointer.sh: no .gitmodules found — nothing to check."
    exit 0
fi

DIFF_BASE="${BEFORE:-$TARGET}"

if ! git -C "$REPO_ROOT" rev-parse --verify -q "${REF}^{commit}" >/dev/null 2>&1; then
    echo "check-submodule-pointer.sh: --ref='$REF' does not resolve to a commit in this repo" >&2
    exit 2
fi
if ! git -C "$REPO_ROOT" rev-parse --verify -q "${DIFF_BASE}^{commit}" >/dev/null 2>&1; then
    echo "check-submodule-pointer.sh: diff-base '$DIFF_BASE' (--before or --target) does not resolve to a commit in this repo" >&2
    exit 2
fi

CHANGED_FILES="$(git -C "$REPO_ROOT" diff --name-only "$DIFF_BASE" "$REF" 2>/dev/null || true)"
MOUNTS="$(parse_gitmodules_mounts "$GITMODULES")"

if [ -z "$MOUNTS" ]; then
    echo "check-submodule-pointer.sh: no submodule mounts declared in .gitmodules"
    exit 0
fi

is_blocking_mount() {
    for _CSP_BM in "${BLOCKING_MOUNTS[@]}"; do
        [ "$_CSP_BM" = "$1" ] && return 0
    done
    return 1
}

ANY_BLOCKING_FAIL=0

while IFS= read -r MOUNT; do
    [ -z "$MOUNT" ] && continue
    BLOCKING=0
    is_blocking_mount "$MOUNT" && BLOCKING=1

    evaluate_mount "$REPO_ROOT" "$MOUNT" "$REF" "$DIFF_BASE" "$CHANGED_FILES" "$MODE" "$PAT_AVAILABLE" "$BLOCKING" "$REQUIRE_INITIALIZED"
    MOUNT_STATUS=$?

    if [ "$MOUNT_STATUS" -ne 0 ] && [ "$BLOCKING" -eq 1 ] && [ "$MODE" = "block" ]; then
        ANY_BLOCKING_FAIL=1
    fi
done <<EOF
$MOUNTS
EOF

if [ "$MODE" = "warn" ]; then
    exit 0
fi

if [ "$ANY_BLOCKING_FAIL" -eq 1 ]; then
    exit 1
fi
exit 0
