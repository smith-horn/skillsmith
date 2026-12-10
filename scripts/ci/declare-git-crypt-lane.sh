#!/usr/bin/env bash
# declare-git-crypt-lane.sh -- SMI-7298 (ADR-186). Three subcommands:
#
#   classify : event data -> lane_class, written to $GITHUB_OUTPUT.
#   decide   : lane_class + encrypted_touched + key presence -> run | ack, or fail.
#   verify   : check the tree against the decision; on ack, declare the lock.
#
# The class comes from event data ONLY. Key presence never selects it; it only
# chooses between running and not running inside a class. The key itself is
# never printed: only a present boolean.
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

fail() {
  printf '[git-crypt-lane] FAIL: %s\n' "$1" >&2
  exit 1
}

emit_output() { # name value
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf '%s=%s\n' "$1" "$2" >>"$GITHUB_OUTPUT"
  fi
}

cmd_classify() {
  local event="${EVENT_NAME:-}" ref="${REF:-}" head_repo="${HEAD_REPO:-}"
  local this_repo="${THIS_REPO:-}" author="${PR_AUTHOR:-}" class
  case "$event" in
    push)
      if [[ "$ref" == "refs/heads/main" ]]; then class="trusted-main"; else class="unclassified"; fi
      ;;
    pull_request)
      if [[ -z "$head_repo" || -z "$this_repo" ]]; then
        class="unclassified"
      elif [[ "$(printf '%s' "$head_repo" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$this_repo" | tr '[:upper:]' '[:lower:]')" ]]; then
        class="exempt-fork"
      elif [[ "$author" == "dependabot[bot]" ]]; then
        class="exempt-dependabot"
      else
        class="trusted-pr"
      fi
      ;;
    # SMI-7306: only accounts with write access can trigger either, on any ref.
    workflow_dispatch | release) class="trusted-manual" ;;
    *) class="unclassified" ;;
  esac
  printf '[git-crypt-lane] classify: event=%s lane_class=%s\n' "$event" "$class"
  emit_output lane_class "$class"
}

validate_inputs() {
  case "${LANE_CLASS:-}" in
    trusted-main | trusted-pr | trusted-manual | exempt-fork | exempt-dependabot) ;;
    *) fail "lane_class '${LANE_CLASS:-}' is outside the closed set (trusted-main trusted-pr trusted-manual exempt-fork exempt-dependabot); refusing to guess." ;;
  esac
  case "${ENCRYPTED_TOUCHED:-}" in
    true | false) ;;
    *) fail "encrypted_touched '${ENCRYPTED_TOUCHED:-}' is outside the closed set (true false); refusing to guess." ;;
  esac
}

cmd_decide() {
  validate_inputs
  local key_present=false decision
  [[ -n "${GIT_CRYPT_KEY:-}" ]] && key_present=true
  case "$LANE_CLASS" in
    trusted-*)
      if [[ "$key_present" == true ]]; then decision=run
      else
        printf '[git-crypt-lane] lane=%s key_present=%s touched=%s decision=infra-fail\n' "$LANE_CLASS" "$key_present" "$ENCRYPTED_TOUCHED"
        fail "a trusted lane has no git-crypt key. This is an infrastructure fault (secret deleted, renamed or not exposed), not a fork. Restore GIT_CRYPT_KEY."
      fi
      ;;
    exempt-fork)
      if [[ "$key_present" == true ]]; then decision=run; else decision=ack; fi
      ;;
    exempt-dependabot)
      if [[ "$key_present" == true ]]; then decision=run
      elif [[ "$ENCRYPTED_TOUCHED" == false ]]; then decision=ack
      else
        printf '[git-crypt-lane] lane=%s key_present=%s touched=%s decision=fail\n' "$LANE_CLASS" "$key_present" "$ENCRYPTED_TOUCHED"
        fail "Dependabot changed encrypted paths and this run has no key. Review the dependency change first, then recreate it on a maintainer-owned branch. A re-run does not supply the key."
      fi
      ;;
  esac
  printf '[git-crypt-lane] lane=%s key_present=%s touched=%s decision=%s\n' "$LANE_CLASS" "$key_present" "$ENCRYPTED_TOUCHED" "$decision"
  emit_output decision "$decision"
}

cmd_verify() {
  local state
  case "${DECISION:-}" in
    run)
      state="$(tree_state)"
      if [[ "$state" != "PLAINTEXT" ]]; then
        fail "decision=run but the encrypted tree is $state, expected PLAINTEXT. The unlock did not take effect."
      fi
      printf '[git-crypt-lane] verified: encrypted trees are plaintext after unlock\n'
      ;;
    ack)
      state="$(tree_state)"
      if [[ "$state" != "CIPHERTEXT" ]]; then
        fail "decision=ack but the encrypted tree is $state, expected CIPHERTEXT. Nothing was declared."
      fi
      if [[ -z "${GITHUB_ENV:-}" ]]; then
        fail "decision=ack but GITHUB_ENV is unset or empty; nowhere to declare the lock."
      fi
      printf 'SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=1\n' >>"$GITHUB_ENV"
      printf '[git-crypt-lane] verified: encrypted trees are ciphertext; declared SKILLSMITH_GIT_CRYPT_EXPECTED_LOCKED=1\n'
      ;;
    *) fail "decision '${DECISION:-}' is outside the closed set (run ack)." ;;
  esac
}

case "${1:-}" in
  classify) cmd_classify ;;
  decide) cmd_decide ;;
  verify) cmd_verify ;;
  *) fail "usage: declare-git-crypt-lane.sh classify|decide|verify" ;;
esac
