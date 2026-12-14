#!/usr/bin/env bash
# fetch-private-submodules.sh -- SMI-7345 (ADR-186 shape). Subcommands:
#
#   resolve : which requested paths have a gitlink at HEAD and are touched.
#             Nothing touched -> decision=none, and the run stops there.
#   decide  : lane_class + touched + token presence -> run | ack | none, or fail.
#   fetch   : (decision=run) auth probe per remote, submodule update, verify.
#   cleanup : remove the persisted credential rewrite from global git config.
#   classes : print the lane classes `decide` accepts (the classifier contract).
#   canary  : daily token check: probe every private remote, then fail when the
#             token's expiry header is under FETCH_EXPIRY_WARN_DAYS (14) away.
#
# A trusted run that cannot fetch FAILS with a message naming the fault. Only a
# fork PR, or a Dependabot PR that touches no requested mount, may run without
# the submodules. Nothing passes by inference from a missing directory.
#
# The token is never printed (stderr is scrubbed) and this file never runs
# with `set -x`. The credential rewrite is keyed on each private remote's full
# URL from .gitmodules, so no other GitHub URL ever carries the token.
# Fetch-only mode passes it as `git -c url...` on the probe and fetch commands
# and writes it nowhere; persisted mode writes the same rewrites to global git
# config until `cleanup` removes them.
#
# Test seams (the action sets none of these): FETCH_REWRITE_FROM,
# FETCH_REWRITE_TO ("{token}" is substituted), FETCH_RETRY_WAIT (seconds),
# FETCH_EXPIRY_API, FETCH_NOW (epoch seconds).
set -uo pipefail
shopt -u patsub_replacement 2>/dev/null || true

LOG='[submodule-fetch]'
REWRITE_FROM="${FETCH_REWRITE_FROM:-https://github.com/}"
RETRY_WAIT="${FETCH_RETRY_WAIT:-5}"
export GIT_TERMINAL_PROMPT=0

fail() {
  printf '%s FAIL: %s\n' "$LOG" "$1" >&2
  exit 1
}

emit_output() { # name value
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf '%s=%s\n' "$1" "$2" >>"$GITHUB_OUTPUT"
  fi
}

# Replace every occurrence of the token in $1 with ***.
scrub() {
  local s="$1"
  if [[ -n "${TOKEN:-}" ]]; then s="${s//"$TOKEN"/***}"; fi
  printf '%s' "$s"
}

rewrite_to() {
  local default='https://x-access-token:{token}@github.com/'
  local t="${FETCH_REWRITE_TO:-$default}"
  printf '%s' "${t//\{token\}/${TOKEN:-}}"
}

# The credentialed form of one private remote URL. The rewrite is keyed on that
# full URL, never on the https://github.com/ prefix, so the token is sent only
# to the private repos this run fetches, not with every GitHub request a later
# step makes.
cred_url() { # url
  local u="$1"
  [[ "$u" == "$REWRITE_FROM"* ]] || return 1
  printf '%s%s' "$(rewrite_to)" "${u#"$REWRITE_FROM"}"
}

# The only remotes the token may ever be sent to. A .gitmodules URL comes from
# the PR's own tree, so a PR could point a mount anywhere on GitHub; the token
# goes to these exact URLs or nowhere. FETCH_ALLOWED_REMOTES is a test seam.
ALLOWED_REMOTES="${FETCH_ALLOWED_REMOTES:-https://github.com/smith-horn/skillsmith-docs.git https://github.com/smith-horn/skillsmith-strategy.git}"

require_allowed() { # url label
  case " $ALLOWED_REMOTES " in
    *" $1 "*) return 0 ;;
  esac
  fail "$2 points at $1, which is not an approved private remote ($ALLOWED_REMOTES). The token is never sent there."
}

# REMOTES: the distinct private remote URLs this run fetches (set by cmd_fetch).
REMOTES=()

# git with the credential rewrites for this one command (fetch-only), or plain
# git when the rewrites were persisted to global config. The rewrites go in
# git's environment config (GIT_CONFIG_COUNT/KEY/VALUE), set with the export
# builtin inside a subshell, so the token is never in any process's argv.
# Measured: the env rewrite reaches the clone `git submodule update` starts.
gitc() {
  (
    local n="${GIT_CONFIG_COUNT:-0}" u
    if [[ "${PERSIST:-false}" != "true" ]]; then
      for u in ${REMOTES[@]+"${REMOTES[@]}"}; do
        export "GIT_CONFIG_KEY_$n=url.$(cred_url "$u").insteadOf"
        export "GIT_CONFIG_VALUE_$n=$u"
        n=$((n + 1))
      done
      export GIT_CONFIG_COUNT="$n"
    fi
    exec git "$@"
  )
}

gitlink_sha() { # rev path -> sha of a 160000 entry, empty otherwise
  git ls-tree "$1" -- "$2" 2>/dev/null | awk '$1 == "160000" { print $3 }'
}

mount_url() { # path -> url from .gitmodules
  local key
  key="$(git config -f .gitmodules --get-regexp '^submodule\..*\.path$' 2>/dev/null |
    awk -v p="$1" '$2 == p { print $1; exit }')"
  [[ -n "$key" ]] || return 0
  git config -f .gitmodules --get "${key%.path}.url" 2>/dev/null
}

slug_of() { printf '%s' "$1" | sed -E 's#^[a-zA-Z]+://[^/]+/##; s#\.git$##'; }

cmd_resolve() {
  case "${TOUCHED_MODE:-}" in
    always | diff) ;;
    *) fail "touched-mode '${TOUCHED_MODE:-}' is outside the closed set (always diff); refusing to guess." ;;
  esac
  [[ -n "${PATHS:-}" ]] || fail "paths is empty; nothing was requested."
  local present="" touched="" p sha base
  set -f
  for p in $PATHS; do
    sha="$(gitlink_sha HEAD "$p")"
    # A requested mount with no gitlink is a mismatch between the workflow and
    # the tree, never a pass: a PR deleting a private mount would otherwise go
    # green with nothing checked. Removing a mount means removing it from the
    # workflow's paths in the same PR.
    [[ -n "$sha" ]] ||
      fail "requested mount $p has no gitlink at HEAD. If this PR removes it, remove it from this workflow's paths too."
    present="$present $p"
  done
  if [[ "$TOUCHED_MODE" == "diff" && -n "$present" ]]; then
    [[ -n "${BASE_SHA:-}" ]] || fail "touched-mode diff needs base-sha, which is empty."
    if ! git cat-file -e "${BASE_SHA}^{commit}" 2>/dev/null; then
      git fetch --depth=1 origin "$BASE_SHA" >/dev/null 2>&1 ||
        fail "base-sha $BASE_SHA is not in the clone and could not be fetched from origin."
    fi
  fi
  for p in $present; do
    if [[ "$TOUCHED_MODE" == "always" ]]; then
      touched="$touched $p"
      continue
    fi
    sha="$(gitlink_sha HEAD "$p")"
    base="$(gitlink_sha "$BASE_SHA" "$p")"
    [[ "$sha" != "$base" ]] && touched="$touched $p"
  done
  set +f
  touched="${touched# }"
  printf '%s resolve: mode=%s requested=[%s] touched=[%s]\n' "$LOG" "$TOUCHED_MODE" "$PATHS" "$touched"
  emit_output touched "$touched"
  if [[ -z "$touched" ]]; then
    printf '%s decision=none (no requested path is touched; no token needed)\n' "$LOG"
    emit_output decision none
  fi
}

CLASSES="trusted-main trusted-pr trusted-manual exempt-fork exempt-dependabot unclassified"

cmd_classes() {
  local c
  for c in $CLASSES; do printf '%s\n' "$c"; done
}

cmd_decide() {
  local cls="${LANE_CLASS:-}" touched="${TOUCHED:-}" token_present=false decision=""
  [[ -n "${TOKEN:-}" ]] && token_present=true
  if [[ -z "$touched" ]]; then
    printf '%s lane=%s touched=[] token_present=%s decision=none\n' "$LOG" "$cls" "$token_present"
    emit_output decision none
    return 0
  fi
  case "$cls" in
    trusted-main | trusted-pr | trusted-manual)
      if [[ "$token_present" == true ]]; then decision=run; else
        printf '%s lane=%s touched=[%s] token_present=false decision=fail\n' "$LOG" "$cls" "$touched"
        fail "this trusted run needs a private submodule ($touched) but STRATEGY_SUBMODULE_PAT is not available. The secret is missing, renamed or not exposed to this run. Restore it; a re-run does not supply it."
      fi
      ;;
    exempt-fork) decision=ack ;; # never fetch for fork code, even with a token (intentional departure from ADR-186 section 2)
    exempt-dependabot)
      printf '%s lane=%s touched=[%s] token_present=%s decision=fail\n' "$LOG" "$cls" "$touched" "$token_present"
      fail "Dependabot changed a private submodule mount ($touched). Review the dependency change first, then recreate it on a maintainer-owned branch. A re-run does not change this."
      ;;
    unclassified)
      printf '%s lane=%s touched=[%s] token_present=%s decision=fail\n' "$LOG" "$cls" "$touched" "$token_present"
      fail "this run is unclassified (event data did not identify a trusted or exempt lane) and it touches $touched. Refusing to guess."
      ;;
    *) fail "lane_class '$cls' is outside the closed set ($CLASSES); refusing to guess." ;;
  esac
  printf '%s lane=%s touched=[%s] token_present=%s decision=%s\n' "$LOG" "$cls" "$touched" "$token_present" "$decision"
  emit_output decision "$decision"
}

# The probe runs from an empty directory outside any repository. Inside the
# parent repo it would also read that repo's local config, where actions/checkout
# stores the job's own GITHUB_TOKEN as an http extraheader; GitHub then sees that
# token instead of ours and answers "Repository not found" (PR #3366's first live
# run). Submodule clones live in their own git dir and never read that config.
# Created in the main shell (never inside $(...), whose EXIT trap would delete
# it on return) by the first probe, and removed when the script exits.
PROBE_DIR=""
ensure_probe_dir() {
  [[ -n "$PROBE_DIR" ]] && return 0
  PROBE_DIR="$(mktemp -d)" || fail "could not create a scratch directory for the auth probe."
  trap 'rm -rf "$PROBE_DIR"' EXIT
}

# Returns 0 ok, 1 credential rejected, 2 anything else. Output in PROBE_ERR.
probe_once() {
  local rc=0
  PROBE_ERR="$(gitc -C "$PROBE_DIR" ls-remote "$1" HEAD 2>&1 >/dev/null)" || rc=$?
  [[ "$rc" -eq 0 ]] && return 0
  if printf '%s' "$PROBE_ERR" | grep -qE 'Invalid username or token|Authentication failed for|Repository not found'; then
    return 1
  fi
  return 2
}

probe_remote() { # url
  local url="$1" slug rc=0
  ensure_probe_dir
  slug="$(slug_of "$url")"
  probe_once "$url" || rc=$?
  if [[ "$rc" -eq 2 ]]; then
    printf '%s probe of %s failed (not a credential rejection); retrying once in %ss\n' "$LOG" "$slug" "$RETRY_WAIT" >&2
    sleep "$RETRY_WAIT"
    rc=0
    probe_once "$url" || rc=$?
  fi
  case "$rc" in
    0) printf '%s probe ok: %s\n' "$LOG" "$slug" ;;
    1)
      printf '%s\n' "$(scrub "$PROBE_ERR")" >&2
      fail "STRATEGY_SUBMODULE_PAT was rejected by $slug (expired, revoked, or missing access). Rotate it; see SMI-7345."
      ;;
    *)
      printf '%s\n' "$(scrub "$PROBE_ERR")" >&2
      fail "could not reach $slug (network or GitHub error; the token was not judged). Re-run the job."
      ;;
  esac
}

verify_path() { # path
  local p="$1" want url slug head
  want="$(gitlink_sha HEAD "$p")"
  url="$(mount_url "$p")"
  slug="$(slug_of "$url")"
  [[ -e "$p/.git" ]] || fail "$p was not checked out after the fetch (see the output above)."
  if [[ "${VERIFY:-}" == "checkout" ]]; then
    head="$(git -C "$p" rev-parse HEAD 2>/dev/null)"
    [[ "$head" == "$want" ]] ||
      fail "$p points at $want, which $slug does not have. Push that commit, or fix the pointer."
  else
    git -C "$p" remote get-url origin >/dev/null 2>&1 ||
      fail "$p has a .git entry but no origin remote; the clone is unusable."
  fi
  printf '%s verified %s (%s)\n' "$LOG" "$p" "$VERIFY"
}

cmd_fetch() {
  case "${VERIFY:-}" in
    checkout | remote) ;;
    *) fail "verify '${VERIFY:-}' is outside the closed set (checkout remote); refusing to guess." ;;
  esac
  case "${PERSIST:-false}" in
    true | false) ;;
    *) fail "persist-credential '${PERSIST:-}' is outside the closed set (true false)." ;;
  esac
  [[ -n "${TOUCHED:-}" ]] || fail "fetch was called with nothing touched."
  [[ -n "${TOKEN:-}" ]] || fail "fetch was called without a token."
  local p url seen="" rc i out=""
  local -a paths_arr
  read -r -a paths_arr <<<"$TOUCHED"
  set -f
  for p in $TOUCHED; do
    url="$(mount_url "$p")"
    [[ -n "$url" ]] || fail "$p has no url in .gitmodules."
    require_allowed "$url" "$p"
    cred_url "$url" >/dev/null || fail "$p's url ($url) does not start with $REWRITE_FROM; refusing to send the token to it."
    case " $seen " in *" $url "*) continue ;; esac
    seen="$seen $url"
    REMOTES+=("$url")
  done
  if [[ "$PERSIST" == "true" ]]; then
    for url in "${REMOTES[@]}"; do
      git config --global "url.$(cred_url "$url").insteadOf" "$url" ||
        fail "could not write the credential rewrite to global git config."
    done
  fi
  for url in "${REMOTES[@]}"; do probe_remote "$url"; done
  rc=1
  for i in 1 2; do
    if out="$(gitc submodule update --init -- "${paths_arr[@]}" 2>&1)"; then rc=0; fi
    printf '%s\n' "$(scrub "$out")"
    [[ "$rc" -eq 0 ]] && break
    [[ "$i" -eq 1 ]] && printf '%s submodule update failed; retrying once\n' "$LOG" >&2
  done
  # In checkout mode a failed update is attributed before verify runs: only
  # git's own "the remote lacks this commit" wording earns the content message.
  # Anything else after an accepted credential (a dropped connection, a 5xx) is
  # reported as an update failure, never as a missing commit.
  if [[ "$rc" -ne 0 && "$VERIFY" == "checkout" ]] &&
    ! printf '%s' "$out" | grep -qE 'not our ref|did not contain|unadvertised object'; then
    fail "git submodule update failed for [$TOUCHED] although the credential was accepted, and git did not report a missing commit (network or GitHub error?). Re-run the job; see the output above."
  fi
  for p in $TOUCHED; do verify_path "$p"; done
  set +f
  if [[ "$rc" -ne 0 && "$VERIFY" == "checkout" ]]; then
    fail "git submodule update failed for [$TOUCHED] although the credential was accepted (see the output above)."
  fi
  if [[ "$rc" -ne 0 ]]; then
    printf '%s submodule update exited non-zero; tolerated in verify=remote so the pointer script can report it\n' "$LOG"
  fi
}

cmd_cleanup() {
  local url c
  # Every approved remote, the only URLs a rewrite is ever written for: cleanup
  # does not know which were fetched, and removing an absent section is a no-op.
  for url in $ALLOWED_REMOTES; do
    c="$(cred_url "$url")" || continue
    git config --global --remove-section "url.$c" 2>/dev/null || true
  done
  # Property check, not a re-read of what was just removed: no global url.*
  # entry may still carry the token in any form.
  if [[ -n "${TOKEN:-}" ]] &&
    git config --global --get-regexp '^url\.' 2>/dev/null | grep -qF -- "$TOKEN"; then
    fail "a credential rewrite carrying the token is still in global git config after cleanup."
  fi
  printf '%s cleanup: no persisted credential rewrite remains\n' "$LOG"
}

# Read GitHub's github-authentication-token-expiration header for the token and
# fail when it is closer than WARN_DAYS. The token goes to curl on stdin, never
# in argv. An absent header is reported, not failed: some token types do not
# send it. An unparseable one fails, because then the instrument is broken.
check_expiry() {
  local api="${FETCH_EXPIRY_API:-https://api.github.com/rate_limit}"
  local warn_days="${FETCH_EXPIRY_WARN_DAYS:-14}" hdr rc=0 exp exp_s now_s left
  hdr="$(printf 'Authorization: Bearer %s\n' "$TOKEN" |
    curl -sS --max-time 20 -o /dev/null -D - -H @- "$api" 2>&1)" || rc=$?
  if [[ "$rc" -ne 0 ]]; then
    printf '%s\n' "$(scrub "$hdr")" >&2
    fail "could not read the token's expiry from $api (curl exit $rc). Re-run the job."
  fi
  exp="$(printf '%s' "$hdr" | tr -d '\r' |
    awk 'tolower($0) ~ /^github-authentication-token-expiration:/ { sub(/^[^:]*:[ \t]*/, ""); print; exit }')"
  if [[ -z "$exp" ]]; then
    printf '%s expiry: the API sent no github-authentication-token-expiration header; this canary alerts on a failed probe only\n' "$LOG"
    emit_output expiry none
    return 0
  fi
  exp_s="$(date -u -d "$exp" +%s 2>/dev/null)" ||
    fail "the token expiry header ('$exp') could not be parsed; the canary cannot judge it."
  now_s="${FETCH_NOW:-$(date -u +%s)}"
  left=$(((exp_s - now_s) / 86400))
  emit_output expiry "$exp"
  if [[ "$left" -lt "$warn_days" ]]; then
    fail "STRATEGY_SUBMODULE_PAT expires on $exp ($left days left, under $warn_days). Rotate it before then; see SMI-7345."
  fi
  printf '%s expiry: %s (%s days left)\n' "$LOG" "$exp" "$left"
}

# Daily canary: probe every private remote in .gitmodules, then check expiry.
cmd_canary() {
  [[ -n "${TOKEN:-}" ]] || fail "the canary needs STRATEGY_SUBMODULE_PAT, which is empty in this run."
  local url
  # The approved list itself, not .gitmodules: the canary checks the token
  # against exactly the repos it is allowed to reach.
  for url in $ALLOWED_REMOTES; do
    cred_url "$url" >/dev/null || fail "approved remote $url does not start with $REWRITE_FROM."
    REMOTES+=("$url")
  done
  PERSIST=false
  for url in "${REMOTES[@]}"; do probe_remote "$url"; done
  check_expiry
}

case "${1:-}" in
  resolve) cmd_resolve ;;
  decide) cmd_decide ;;
  fetch) cmd_fetch ;;
  cleanup) cmd_cleanup ;;
  classes) cmd_classes ;;
  canary) cmd_canary ;;
  *) fail "usage: fetch-private-submodules.sh resolve|decide|fetch|cleanup|classes|canary" ;;
esac
