#!/usr/bin/env bash
# SMI-4459 — smoke-prod shared helpers.
# Sourced (not executed) by scripts/smoke-prod.sh and per-surface modules.
# Conventions: ASCII-only output, no `set -x` (secret-leak risk), all HTTP
# calls bounded by a 10s timeout, single retry with 2s backoff.

# shellcheck shell=bash

# Per-call HTTP timeout. The orchestrator enforces a separate 60s total
# budget on top of these.
SMOKE_HTTP_TIMEOUT="${SMOKE_HTTP_TIMEOUT:-10}"

# Result accumulators populated by report_pass/report_fail. The orchestrator
# reads these at the end to format the summary table / JSON.
#
# SMI-5620: this file is sourced once by the orchestrator up front, then
# AGAIN by every per-surface module it loads in the per-surface loop (each
# module sources lib.sh at its own top). Without a guard, each re-source
# reset these to empty/zero, silently discarding every earlier surface's
# accumulated pass/fail counts so only the last-processed surface's results
# ever reached the final report/exit code — confirmed live: a run with 5
# real check failures across 2 surfaces reported pass=1 fail=0 exit=0.
if [ -z "${SMOKE_LIB_SOURCED:-}" ]; then
  SMOKE_LIB_SOURCED=1
  SMOKE_RESULTS_JSON=""
  SMOKE_FAIL_COUNT=0
  SMOKE_PASS_COUNT=0
fi

# ---- logging -------------------------------------------------------------

smoke_log() {
  # Write to stderr so the orchestrator's stdout stays clean for --json.
  printf '[smoke] %s\n' "$*" >&2
}

smoke_warn() {
  printf '[smoke] WARN: %s\n' "$*" >&2
}

# ---- HTTP helpers --------------------------------------------------------

# http_status METHOD URL [curl-args...]
# Echoes the HTTP status code (or "000" on connection failure) to stdout.
# Discards the body.
http_status() {
  local method="$1"
  local url="$2"
  shift 2
  curl --silent --show-error \
    --max-time "$SMOKE_HTTP_TIMEOUT" \
    --output /dev/null \
    --write-out '%{http_code}' \
    --request "$method" \
    "$@" \
    "$url" 2>/dev/null || echo "000"
}

# http_body METHOD URL [curl-args...]
# Echoes "STATUS\nBODY" to stdout (status on first line, body after).
# Caller separates with `IFS=$'\n' read -d '' status body`.
http_body() {
  local method="$1"
  local url="$2"
  shift 2
  local tmp
  tmp=$(mktemp)
  local status
  status=$(curl --silent --show-error \
    --max-time "$SMOKE_HTTP_TIMEOUT" \
    --output "$tmp" \
    --write-out '%{http_code}' \
    --request "$method" \
    "$@" \
    "$url" 2>/dev/null) || status="000"
  printf '%s\n' "$status"
  cat "$tmp"
  rm -f "$tmp"
}

# with_retry CMD [ARGS...]
# Runs CMD; if the FIRST LINE of stdout (the HTTP status token http_body
# emits) is "000" (connection failure) or the command exits non-zero,
# retries once after 2s.
# SMI-6284: the predicate used to match "000" anywhere in the ENTIRE
# captured output (status line + body) via `"$out" != *"000"*` -- a
# similarity float like 0.30000001192092896 in a fuzzy_search_skills
# response body contains "000" as a substring, so a perfectly healthy 200
# response could still trip a bogus retry, inflating the caller's measured
# wall-clock time by ~2s+ for no real transient failure. Matching only the
# first line (the status token) restores the intended "connection failure"
# semantics.
with_retry() {
  local out first
  if out=$("$@" 2>&1); then
    first=${out%%$'\n'*}
    if [[ "$first" != "000" ]]; then
      printf '%s' "$out"
      return 0
    fi
  fi
  smoke_log "transient failure, retrying in 2s..."
  sleep 2
  "$@"
}

# smoke_trunc_bytes STRING N
# Prints the first N BYTES of STRING, the way `head -c N` did, with no pipe
# (SMI-7363: head exiting early can kill its writer with SIGPIPE, exit 141
# under pipefail). `local LC_ALL=C` makes ${s:0:N} count bytes, not UTF-8
# characters, and is restored when the function returns.
smoke_trunc_bytes() {
  local LC_ALL=C
  printf '%s' "${1:0:$2}"
}

# smoke_skip_marker_present TEXT
# Returns 0 when TEXT contains the literal [skip-smoke] marker. A here-string,
# not `printf | grep -q`: grep -q exits at the first match, and under
# pipefail a writer still writing then fails with SIGPIPE (141), so a large
# body with the marker near the top read as "no marker" (SMI-7365).
smoke_skip_marker_present() {
  grep -q '\[skip-smoke\]' <<<"$1"
}

# smoke_head_commit_message
# Prints HEAD's full commit message (subject and body: the marker may be in
# either). Prints nothing, and returns 0, outside a git repository.
smoke_head_commit_message() {
  git log -1 --pretty=%B 2>/dev/null || true
}

# ---- assertions ----------------------------------------------------------

assert_eq() {
  # assert_eq ACTUAL EXPECTED LABEL
  local actual="$1" expected="$2" label="$3"
  if [ "$actual" = "$expected" ]; then
    return 0
  fi
  smoke_warn "$label: expected '$expected', got '$actual'"
  return 1
}

assert_contains() {
  # assert_contains HAYSTACK NEEDLE LABEL
  local haystack="$1" needle="$2" label="$3"
  case "$haystack" in
    *"$needle"*) return 0 ;;
    *)
      smoke_warn "$label: expected to find '$needle' in body (truncated 200 chars: ${haystack:0:200})"
      return 1
      ;;
  esac
}

# ---- result reporting ----------------------------------------------------

# report_pass SURFACE CHECK URL [DURATION_MS]
report_pass() {
  local surface="$1" check="$2" url="${3:-}" ms="${4:-0}"
  SMOKE_PASS_COUNT=$((SMOKE_PASS_COUNT + 1))
  smoke_log "PASS $surface :: $check ($url) ${ms}ms"
  _append_result "$surface" "$check" "$url" "" "" "pass" "$ms"
}

# report_fail SURFACE CHECK URL EXPECTED ACTUAL [DURATION_MS]
report_fail() {
  local surface="$1" check="$2" url="${3:-}" expected="${4:-}" actual="${5:-}" ms="${6:-0}"
  SMOKE_FAIL_COUNT=$((SMOKE_FAIL_COUNT + 1))
  smoke_log "FAIL $surface :: $check ($url) expected='$expected' actual='$actual' ${ms}ms"
  _append_result "$surface" "$check" "$url" "$expected" "$actual" "fail" "$ms"
}

# Internal: append a single JSON object to SMOKE_RESULTS_JSON.
_append_result() {
  local surface="$1" check="$2" url="$3" expected="$4" actual="$5" status="$6" ms="$7"
  # JSON-escape values via jq if available; otherwise fall back to a minimal
  # printf escape (sufficient for HTTP statuses and ASCII URLs).
  local entry
  if command -v jq >/dev/null 2>&1; then
    entry=$(jq -nc \
      --arg surface "$surface" \
      --arg check "$check" \
      --arg url "$url" \
      --arg expected "$expected" \
      --arg actual "$actual" \
      --arg status "$status" \
      --argjson ms "$ms" \
      '{surface: $surface, check: $check, url: $url, expected: $expected, actual: $actual, status: $status, ms: $ms}')
  else
    entry=$(printf '{"surface":"%s","check":"%s","url":"%s","expected":"%s","actual":"%s","status":"%s","ms":%d}' \
      "$surface" "$check" "$url" "$expected" "$actual" "$status" "$ms")
  fi
  if [ -z "$SMOKE_RESULTS_JSON" ]; then
    SMOKE_RESULTS_JSON="$entry"
  else
    SMOKE_RESULTS_JSON="${SMOKE_RESULTS_JSON},${entry}"
  fi
}

# now_ms — milliseconds since epoch. Falls back to seconds*1000 when
# `date +%N` is unavailable (BSD date on macOS).
now_ms() {
  local ns
  ns=$(date +%s%N 2>/dev/null || true)
  case "$ns" in
    *N) printf '%d' "$(( $(date +%s) * 1000 ))" ;;
    "") printf '%d' "$(( $(date +%s) * 1000 ))" ;;
    *) printf '%d' "$(( ns / 1000000 ))" ;;
  esac
}
