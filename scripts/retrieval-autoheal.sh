#!/usr/bin/env bash
# audit:host-npm-required — see SMI-4814 (host-side native binding auto-heal per SMI-4549; cannot run in Docker)
#
# retrieval-autoheal.sh (SMI-5426) — out-of-band, autonomous host native-binding
# auto-heal. Wraps repair-host-native-deps.sh (SMI-4549) with the guardrails an
# UNATTENDED loop needs: a disable opt-out, a Docker no-op, a real-time
# concurrent-install detector, a kernel file lock (SMI-7368), an atomic
# cooldown/attempt-cap state, and a banner that cannot go silent.
#
# Launched detached from .husky/post-merge ON lockfile change (SMI-6614,
# ADR-158) — kicked only when the classifier finds nothing to install
# (fresh/cosmetic); deferred on a real/unknown verdict, and re-kicked by
# scripts/regen-lockfile.sh once that refresh finishes:
#   nohup bash scripts/retrieval-autoheal.sh </dev/null >/dev/null 2>&1 &
#
# Modes:
#   (default)        run the guarded auto-heal (detached; exit code irrelevant).
#   --print-banner   fast + fail-soft: print one banner line for the post-merge
#                    hook, or NOTHING when the binding is healthy. Never mutates.
#
# Spec: docs/internal/implementation/smi-5426-w01-host-autoheal.md (D1–D6).
# NOTE: no `set -e` — a non-zero probe/detector is normal control flow and must
# not abort the heal mid-flight. `set -u`/pipefail stay on; all paths use ${x:-}.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./lib/running-script-pids.sh
source "$SCRIPT_DIR/lib/running-script-pids.sh"
# shellcheck source=./lib/kernel-lock.sh
source "$SCRIPT_DIR/lib/kernel-lock.sh"

# --- Resolve the main repo (state key + probe cwd + repair target) -----------
# Identical derivation to autoheal-state.ts resolveMainRepoKey(): the first
# `worktree` entry of `git worktree list --porcelain` is always the main tree.
# Use sed (full line after the prefix), NOT `awk '{print $2}'` — awk would
# truncate a path containing a space, diverging from the TS full-path slice and
# silently breaking the heal + banner on such a path.
MAIN_REPO="$(git -C "$SCRIPT_DIR" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p' | head -1)"
if [ -z "${MAIN_REPO:-}" ]; then
  MAIN_REPO="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || echo "")"
fi
[ -z "${MAIN_REPO:-}" ] && MAIN_REPO="$(cd "$SCRIPT_DIR/.." && pwd)"

# --- Paths / constants -------------------------------------------------------
# SKILLSMITH_AUTOHEAL_HOME isolates all state/lock/logs under a test temp dir;
# honored identically by autoheal-state.ts resolveAutohealStateDir(). Unset in
# production → the real $HOME.
STATE_DIR="${SKILLSMITH_AUTOHEAL_HOME:-$HOME}/.skillsmith"
STATE_FILE="$STATE_DIR/retrieval-autoheal.state"
FLOCK_FILE="$STATE_DIR/retrieval-autoheal.flock"
LOG_DIR="$STATE_DIR/logs"
LOG_FILE="$LOG_DIR/retrieval-autoheal-$(date +%Y-%m-%d).log"
STATE_CLI="$SCRIPT_DIR/retrieval-autoheal-state.ts"
REPAIR_SCRIPT="$SCRIPT_DIR/repair-host-native-deps.sh"

LOCK_FLOCK_WAIT=5  # kernel-lock wait (s) — defer (never evict) if a live heal holds it

# --- Logging (fail-soft) -----------------------------------------------------
log() {
  mkdir -p "$LOG_DIR" 2>/dev/null || true
  printf '%s %s\n' "$(date +%Y-%m-%dT%H:%M:%S%z)" "$*" >> "$LOG_FILE" 2>/dev/null || true
}

# --- tsx runner (prefer the local bin; npx fallback matches session priming) -
run_state_cli() {
  # Pass the bash-resolved MAIN_REPO as the explicit state key so bash and the CLI
  # never disagree, and so keying survives a `git worktree list` failure (MAIN_REPO
  # has a worktree-list → rev-parse → parent-dir fallback chain; it is never empty).
  local tsx_bin="$MAIN_REPO/node_modules/.bin/tsx"
  if [ -x "$tsx_bin" ]; then
    "$tsx_bin" "$STATE_CLI" "$@" --key "$MAIN_REPO" 2>/dev/null
  else
    npx --no-install tsx "$STATE_CLI" "$@" --key "$MAIN_REPO" 2>/dev/null
  fi
}

# --- Test seams (inert unless SKILLSMITH_AUTOHEAL_TEST=1) ---------------------
# Let the scripts/tests suite drive the probe/repair/detector deterministically
# without a real broken binding or mutating real node_modules. Gated behind a
# single master switch so production behavior can never be hijacked by a stray
# env var; asserted test-gated by the static-source test.
AUTOHEAL_TEST="${SKILLSMITH_AUTOHEAL_TEST:-}"

# --- Cheap binding probe (ground truth; mirrors repair-host-native-deps.sh) ---
probe_binding() {
  if [ "$AUTOHEAL_TEST" = "1" ] && [ -n "${SKILLSMITH_AUTOHEAL_PROBE_CMD:-}" ]; then
    sh -c "$SKILLSMITH_AUTOHEAL_PROBE_CMD" >/dev/null 2>&1
    return $?
  fi
  ( cd "$MAIN_REPO" 2>/dev/null && node -e "const D=require('better-sqlite3'); new D(':memory:').close()" ) >/dev/null 2>&1
}

# --- Real-time concurrent-install detector (D2) ------------------------------
# An mtime heuristic would false-positive on post-merge's OWN just-finished
# install; a live-process check does not (the heal has spawned no npm yet, so any
# match is foreign). pgrep is on macOS (BSD) and Linux (procps).
#
# SMI-6614 (ADR-158, change 5c/2): also defers while scripts/regen-lockfile.sh
# is running — that script is the advised refresh for a real/unknown
# classifier verdict, and it kicks this heal itself once it finishes
# (regen-lockfile.sh's kick_autoheal_after_exit) — a heal kicked mid-refresh
# by something else (e.g. a later cosmetic post-merge) must defer to it via
# the shared running_script_pids() helper, not the raw npm-pattern pgrep
# above (regen-lockfile.sh's own `npm install`/`npm rebuild` calls run INSIDE
# the container via `docker exec`, invisible to a host-side pgrep).
#
# "Cannot tell whether a foreign install is running" is not a green light
# to proceed — it is the SAME race this detector exists to prevent, just
# undetectable instead of detected. Both missing-tool paths
# (running_script_pids itself failing — e.g. `ps` unavailable — and pgrep
# being absent for the npm-pattern check below) make this function return
# "yes, treat as running" (defer) rather than "no, proceed", logging
# exactly which tool is missing each time.
HAVE_PGREP=0
command -v pgrep >/dev/null 2>&1 && HAVE_PGREP=1
foreign_install_running() {
  if [ "$AUTOHEAL_TEST" = "1" ] && [ "${SKILLSMITH_AUTOHEAL_FORCE_INSTALL:-}" = "1" ]; then
    return 0
  fi
  local rsp_stderr_file rsp_pids rsp_rc
  rsp_stderr_file="$(mktemp)"
  rsp_pids="$(running_script_pids regen-lockfile.sh 2>"$rsp_stderr_file")"
  rsp_rc=$?
  if [ "$rsp_rc" -ne 0 ]; then
    log "defer: cannot verify regen-lockfile.sh isn't running ($(cat "$rsp_stderr_file" 2>/dev/null)) — treating as maybe-running rather than proceeding blind"
    rm -f "$rsp_stderr_file"
    return 0
  fi
  rm -f "$rsp_stderr_file"
  if [ -n "$rsp_pids" ]; then
    return 0
  fi
  if [ "$HAVE_PGREP" != "1" ]; then
    log "defer: pgrep unavailable — cannot verify no concurrent npm install/build is running, treating as maybe-running rather than proceeding blind"
    return 0
  fi
  pgrep -f 'npm (install|ci)|build-release' >/dev/null 2>&1
}

# --- Lock (D3): the shared kernel lock (SMI-7368, scripts/lib/kernel-lock.sh) ---
# A kernel file lock on fd 9, held for the script's life. The kernel frees it on
# ANY exit (incl. SIGKILL), so there is no owner PID file and no stale-holder
# reclaim. A legacy retrieval-autoheal.lock directory from older versions is
# ignored, never touched. No working tool (flock(1) or lockf fd form) -> defer:
# the heal never runs unlocked.

# Test-only marker: one "acquire <pid>" / "release <pid>" line per heal that
# held the lock, so a test can assert two heals never overlap.
lock_evlog() {
  if [ "$AUTOHEAL_TEST" = "1" ] && [ -n "${SKILLSMITH_AUTOHEAL_LOCK_EVLOG:-}" ]; then
    printf '%s %s\n' "$1" "$$" >> "$SKILLSMITH_AUTOHEAL_LOCK_EVLOG" 2>/dev/null || true
  fi
}

acquire_lock() {
  mkdir -p "$STATE_DIR" 2>/dev/null || true
  kernel_lock_acquire 9 "$FLOCK_FILE" "$LOCK_FLOCK_WAIT"
  local rc=$?
  case "$rc" in
    0)
      lock_evlog acquire
      trap 'lock_evlog release' EXIT
      return 0
      ;;
    1) log "defer: kernel lock held by another heal (waited ${LOCK_FLOCK_WAIT}s)" ;;
    2) log "defer: no kernel lock tool (flock or lockf fd form)${KERNEL_LOCK_DETAIL:+ — $KERNEL_LOCK_DETAIL}" ;;
    3) log "defer: could not open the lock file $FLOCK_FILE" ;;
    *) log "defer: kernel lock tool failed (status $rc)" ;;
  esac
  return 1
}

# Revalidate the lock immediately before a protected step: if the lock file was
# replaced while we held it, another heal could hold the file now at the path.
require_lock() {
  kernel_lock_still_held 9 "$FLOCK_FILE" && return 0
  log "defer: lock-lost (the lock file was replaced while held)"
  exit 0
}

# --- ANSI strip — portable across BSD (macOS) + GNU sed --------------------
# The GNU hex-escape form for ESC is a no-op on BSD/macOS sed (it matches the
# literal characters, not the control byte), silently stripping nothing on
# the host target. A bash $'\033' yields a real ESC byte that BOTH seds match.
strip_ansi() { sed $'s/\033\\[[0-9;]*m//g'; }

# --- Reason extraction from repair output (strip ANSI; prefer the Error: line)-
extract_reason() {
  local raw="$1" clean
  clean="$(printf '%s' "$raw" | strip_ansi)"
  local reason
  reason="$(printf '%s\n' "$clean" | grep -m1 -E 'Error:' | sed -E 's/^.*Error:[[:space:]]*//' | cut -c1-200)"
  if [ -z "$reason" ]; then
    reason="$(printf '%s\n' "$clean" | awk 'NF{last=$0} END{print last}' | cut -c1-200)"
  fi
  printf '%s' "$reason"
}

# ============================================================================
# Mode: --print-banner (synchronous, called by the hook BEFORE the detached run)
# ============================================================================
if [ "${1:-}" = "--print-banner" ]; then
  # Healthy host → nothing (no steady-state noise).
  probe_binding && exit 0
  # Broken → render from state via the single-source-of-truth CLI.
  if command -v node >/dev/null 2>&1 && [ -f "$STATE_CLI" ]; then
    run_state_cli banner --cwd "$SCRIPT_DIR" --log "$LOG_FILE" || true
    printf '\n'
  fi
  exit 0
fi

# ============================================================================
# Mode: default (the guarded auto-heal; intended to run detached)
# ============================================================================

# 1. Opt-out — checked FIRST, fail-soft, before any probe.
if [ "${SKILLSMITH_RETRIEVAL_AUTOHEAL_DISABLE:-}" = "1" ]; then
  log "skip: disabled (SKILLSMITH_RETRIEVAL_AUTOHEAL_DISABLE=1)"
  exit 0
fi

# 2. Docker no-op (the container self-heals via its own postinstall path).
#    FORCE_NON_DOCKER test seam: let the scripts/tests suite exercise the heal +
#    lock logic INSIDE the CI container (where /.dockerenv exists) so the core
#    invariants aren't silently skipped exactly where CI runs vitest.
if [ "$AUTOHEAL_TEST" = "1" ] && [ "${SKILLSMITH_AUTOHEAL_FORCE_NON_DOCKER:-}" = "1" ]; then
  : # test override — fall through to the heal logic
elif [ "${IS_DOCKER:-}" = "true" ] || [ -f /.dockerenv ]; then
  log "skip: inside Docker — host-only"
  exit 0
fi

# 3. node is required for both the probe and the repair.
if ! command -v node >/dev/null 2>&1; then
  log "skip: node not on PATH"
  exit 0
fi

# 4. Cheap probe — a healthy binding means nothing to do (no lock, no state).
if probe_binding; then
  log "skip: binding healthy"
  exit 0
fi

# 5. Concurrent-install detector (pre-lock). foreign_install_running() owns
#    the whole decision (incl. the FORCE_INSTALL test seam) AND the
#    missing-tool fail-closed defer — it already logs when it defers
#    because a detection tool is unavailable, so there is nothing left for
#    this call site to warn about separately.
if foreign_install_running; then
  log "defer: concurrent npm install/build detected (pre-lock)"
  exit 0
fi

# 6. Acquire the lock (defer, never evict a live holder).
if ! acquire_lock; then
  exit 0
fi

# 7. Double-checked locking: another heal may have healed the shared tree while
#    we waited. Re-probe under the lock; if healthy now, record + skip the rebuild.
if probe_binding; then
  require_lock
  log "double-check: binding already healed by another instance — recording ok, skipping rebuild"
  run_state_cli record --cwd "$SCRIPT_DIR" --result ok --module better-sqlite3 || true
  exit 0
fi

# 7b. Re-check the install detector after acquiring the lock (a foreign install
#     may have started during the wait).
if foreign_install_running; then
  log "defer: concurrent npm install/build detected (post-lock)"
  exit 0
fi

# 8. Cooldown / attempt-cap (single source of truth in autoheal-state.ts).
DECISION="$(run_state_cli decision --cwd "$SCRIPT_DIR" || echo run)"
case "$DECISION" in
  capped*)
    log "hold: attempt cap reached — manual reset required (rm $STATE_FILE)"
    exit 0
    ;;
  cooldown*)
    log "defer: in cooldown ($DECISION)"
    exit 0
    ;;
  *) : ;; # run
esac

# 9. Run the repair, then re-probe for the ground-truth verdict (the repair exits
#    0 on [skip] too, so its exit code is not the verdict — the binding load is).
#    RESIDUAL (audit L1, accepted): the install-detector is point-in-time, so a
#    foreign `npm install` that STARTS during this rebuild is not gated (the lock
#    only serializes heals vs heals, not vs an arbitrary human npm install). True
#    install-side exclusion is out of scope for W0.1. Partial mitigation: the
#    post-rebuild re-probe below catches a tree a foreign install corrupted and
#    records a failure → backoff, so the heal self-corrects on the next trigger.
require_lock
log "heal: binding broken — invoking repair-host-native-deps.sh"
if [ "$AUTOHEAL_TEST" = "1" ] && [ -n "${SKILLSMITH_AUTOHEAL_REPAIR_CMD:-}" ]; then
  REPAIR_OUT="$(sh -c "$SKILLSMITH_AUTOHEAL_REPAIR_CMD" 2>&1)"
  REPAIR_RC=$?
else
  REPAIR_OUT="$(bash "$REPAIR_SCRIPT" 2>&1)"
  REPAIR_RC=$?
fi

require_lock
if probe_binding; then
  log "heal: success (repair rc=$REPAIR_RC) — binding loads"
  run_state_cli record --cwd "$SCRIPT_DIR" --result ok --module better-sqlite3 || true
else
  REASON="$(extract_reason "$REPAIR_OUT")"
  [ -z "$REASON" ] && REASON="repair rc=$REPAIR_RC; binding still missing"
  log "heal: FAILED (repair rc=$REPAIR_RC): $REASON"
  {
    printf -- '--- repair output (tail) ---\n'
    printf '%s\n' "$REPAIR_OUT" | strip_ansi | tail -20
    printf -- '--- end repair output ---\n'
  } >> "$LOG_FILE" 2>/dev/null || true
  run_state_cli record --cwd "$SCRIPT_DIR" --result fail --reason "$REASON" --module better-sqlite3 || true
fi

exit 0
