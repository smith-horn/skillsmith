#!/bin/bash
# audit:host-npm-required — see SMI-4814 (npm runs inside a `docker compose run … sh -c '…'` block the per-line audit scanner cannot see)
# scripts/eval-baseline-cron.sh — SMI-4764 Wave 2; SMI-5353 decoupled-checkout rewrite
#
# Canonical-developer cron entry point for the retrieval-eval baseline.
#
# SMI-5353: the eval runs against an ISOLATED clone (~/.skillsmith/eval-checkout)
# pinned to origin/main, inside a DEDICATED ephemeral container — NEVER the dev's
# live working tree. This decouples the weekly eval from the canonical dev's
# perpetual WIP (submodule pointer drift on docs/internal + .claude/skills, plus
# the cron's own untracked heartbeat), which used to trip the old clean-tree
# guard and silently skip the run every week (last clean run before the rewrite:
# 2026-06-07). A clean checkout pinned to origin/main is also the *intended*
# corpus, so this is more faithful than the old in-place `git reset --hard`.
#
# Plan reference: docs/internal/implementation/smi-5353-eval-cron-decoupled-checkout.md
#
# Flow:
#   1. Guard: Docker daemon reachable.
#   2. Preflight: distinct heartbeat paths, dev-tree heartbeat dir writable, disk.
#   3. Ensure the isolated clone exists (clone origin once).
#   4. Run the eval in a ONE-SHOT container (`compose run`, entrypoint overridden);
#      trap teardown. (Not `up` — a fresh node_modules volume makes the dev
#      entrypoint hard-exit, and its healthcheck races the native rebuild.)
#   5. Sync the clone to origin/main + pin ALL corpus submodules (docs/internal + .claude/skills).
#   6. npm ci inside the eval container.
#   7. Memory bind-mount preflight (corpus REQUIRES the memory adapter).
#   8. Run RETRIEVAL_EVAL_REAL=1 eval in the eval container.
#   9. Write heartbeat (OK / FAIL / WARN-PARTIAL) in the clone; copy it back to the dev tree.
#  10. Drift detection -> auto-PR opened from the clone.
#  11. Cleanup: wipe the clone's .ruvector; container torn down by the EXIT trap.
#
# The old branch==main + clean-working-tree guards on the dev's live tree are
# GONE — the isolated clone is clean + pinned by construction.
#
# Heartbeat lifecycle (SMI-5353): copy-back to the dev tree every run keeps
# `audit:standards` Check 44 fresh locally WITHOUT the old fragile manual-weekly
# heartbeat push. On drift, the auto-PR still commits the tracked heartbeat +
# baseline.json to main.
#
# Usage:
#   ./scripts/eval-baseline-cron.sh             # Real run
#   ./scripts/eval-baseline-cron.sh --dry-run   # Validate setup only, no eval
#
# Logs: ~/.skillsmith/logs/eval-cron-<YYYY-MM-DD>.log (30-day rotation external).

set -euo pipefail

# ---------------------------------------------------------------------------
# Args
# ---------------------------------------------------------------------------

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    *)
      echo "Unknown argument: $arg" >&2
      echo "Usage: $0 [--dry-run]" >&2
      exit 2
      ;;
  esac
done

# ---------------------------------------------------------------------------
# Paths + setup
# ---------------------------------------------------------------------------

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"          # the canonical dev's PRIMARY tree

# Isolated, cron-owned clone (OUTSIDE the repo — never the dev's live tree).
EVAL_CLONE="${SKILLSMITH_EVAL_CLONE:-${HOME}/.skillsmith/eval-checkout}"
EVAL_PROJECT="skillsmith-eval-cron"                # Compose project (scopes volumes + run-container names)

REL_BASELINE="packages/doc-retrieval-mcp/eval/baseline.json"
REL_HEARTBEAT="packages/doc-retrieval-mcp/eval/.cron-heartbeat"
# SMI-5708 Item #9: the same real-mode run that updates baseline.json also
# appends a matching entry to .signatures.log (eval-runner-signatures.ts's
# emitBaselineSignature). Staged alongside baseline.json below so the
# committed baseline is never left without a signature the pre-push
# validator can find for the next human touching ranking files.
REL_SIGNATURES="packages/doc-retrieval-mcp/eval/.signatures.log"
BASELINE_FILE="$EVAL_CLONE/$REL_BASELINE"
ISOLATED_HEARTBEAT_FILE="$EVAL_CLONE/$REL_HEARTBEAT"
DEV_TREE_HEARTBEAT_FILE="$REPO_ROOT/$REL_HEARTBEAT"

MIN_DISK_GB=3
CONTAINER_UP=0

LOG_DIR="${HOME}/.skillsmith/logs"
LOG_FILE="${LOG_DIR}/eval-cron-$(date -u +%Y-%m-%d).log"
mkdir -p "$LOG_DIR"

log() {
  printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$LOG_FILE" >&2
}

# Portable SHA-256: macOS ships `shasum`; most Linux distros ship `sha256sum`
# and may NOT ship `shasum` (it's a separate Perl package). Prefer sha256sum.
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# `docker compose` wrapper: dedicated project, base compose file only. The
# project name scopes the node_modules volume AND auto-names the one-shot `run`
# container (`<project>-dev-run-<hash>`), so it never collides with the dev's
# hardcoded `container_name: skillsmith-dev-1`. No override file needed.
compose() {
  docker compose --project-name "$EVAL_PROJECT" \
    -f "$EVAL_CLONE/docker-compose.yml" \
    "$@"
}

# Regenerate the index fresh each run — wipe the clone's .ruvector. Defined here
# (before any early-exit point) so the EXIT trap can call it even when the script
# aborts before reaching the eval. Idempotent + safe if the clone is absent.
# shellcheck disable=SC2329  # invoked indirectly via teardown / trap
cleanup_index() {
  rm -rf "$EVAL_CLONE/.ruvector" 2>/dev/null || true
}

# EXIT trap: always tear the ephemeral eval container down (NOT `down -v` — keep
# the project-scoped node_modules volume warm for next week) AND wipe the clone's
# index (so a failed/aborted run can't leave a stale index for next week).
# Preserves the triggering exit code.
# shellcheck disable=SC2329  # invoked indirectly via `trap teardown EXIT`
teardown() {
  local code=$?
  if [ "$CONTAINER_UP" = "1" ]; then
    log "Tearing down eval containers (project ${EVAL_PROJECT})..."
    compose down >>"$LOG_FILE" 2>&1 || log "WARNING: eval container teardown failed — inspect 'docker ps'."
  fi
  cleanup_index
  exit "$code"
}
trap teardown EXIT

# ---------------------------------------------------------------------------
# Guard: Docker daemon reachable
# ---------------------------------------------------------------------------

if ! docker info >/dev/null 2>&1; then
  log "ERROR: Docker daemon not reachable. Start Docker Desktop and retry."
  exit 1
fi

# ---------------------------------------------------------------------------
# Preflight: distinct heartbeat paths + writable dev-tree target + disk
# ---------------------------------------------------------------------------

# H8: the isolated and dev-tree heartbeats MUST be different files, else the
# copy-back is a no-op and Check 44 reads a stale (or self-overwritten) file.
if [ "$ISOLATED_HEARTBEAT_FILE" = "$DEV_TREE_HEARTBEAT_FILE" ]; then
  log "ERROR: isolated and dev-tree heartbeat paths are identical ($ISOLATED_HEARTBEAT_FILE)."
  log "  EVAL_CLONE must differ from REPO_ROOT. Refusing to run."
  exit 1
fi
if [ "$EVAL_CLONE" = "$REPO_ROOT" ]; then
  log "ERROR: EVAL_CLONE equals REPO_ROOT ($REPO_ROOT). The eval must run in a separate clone."
  exit 1
fi

# M8: disk space. `df -Pk` is POSIX (macOS + Linux); convert KB available -> GB.
AVAIL_GB="$(df -Pk "$HOME" | awk 'NR==2 {print int($4/1048576)}')"
if [ "${AVAIL_GB:-0}" -lt "$MIN_DISK_GB" ]; then
  log "ERROR: only ${AVAIL_GB}GB free at \$HOME; need >= ${MIN_DISK_GB}GB (clone + node_modules + .ruvector). Refusing to run."
  exit 1
fi

# ---------------------------------------------------------------------------
# Ensure the isolated clone exists
# ---------------------------------------------------------------------------

if [ ! -d "$EVAL_CLONE/.git" ]; then
  if [ "$DRY_RUN" = "1" ]; then
    log "ERROR (dry-run): isolated clone missing at $EVAL_CLONE."
    log "  Run the one-time setup first (see .claude/development/eval-cron-setup.md)."
    exit 1
  fi
  ORIGIN_URL="$(git -C "$REPO_ROOT" remote get-url origin)"
  log "Cloning $ORIGIN_URL into $EVAL_CLONE (one-time)..."
  mkdir -p "$(dirname "$EVAL_CLONE")"
  git clone "$ORIGIN_URL" "$EVAL_CLONE" >>"$LOG_FILE" 2>&1
fi

# ---------------------------------------------------------------------------
# Sync the clone to origin/main
# ---------------------------------------------------------------------------

log "Fetching origin/main in the isolated clone..."
git -C "$EVAL_CLONE" fetch origin main >>"$LOG_FILE" 2>&1

if [ "$DRY_RUN" = "0" ]; then
  # Force checkout — the clone is disposable + cron-owned, so this self-heals from
  # any prior stuck state (e.g. a drift run that died mid-auto-PR left it on a
  # feature branch with staged changes). reset --hard then re-aligns to origin/main.
  git -C "$EVAL_CLONE" checkout -f main >>"$LOG_FILE" 2>&1
  git -C "$EVAL_CLONE" reset --hard origin/main >>"$LOG_FILE" 2>&1
fi

# Pin corpus submodules. docs/internal is REQUIRED (requireSubmodule); fail-fast.
# .claude/skills is in the corpus globs too but non-fatal — warn-and-continue (M2).
PARTIAL=0
if [ "$DRY_RUN" = "0" ]; then
  if ! git -C "$EVAL_CLONE" submodule update --init --force docs/internal >>"$LOG_FILE" 2>&1; then
    log "ERROR: docs/internal submodule update failed — corpus REQUIRES it. Aborting."
    exit 1
  fi
  if ! git -C "$EVAL_CLONE" submodule update --init --force .claude/skills >>"$LOG_FILE" 2>&1; then
    log "WARNING: .claude/skills submodule update failed; continuing with prior checkout (PARTIAL corpus)."
    PARTIAL=1
  fi
fi

# Dry-run: corpus submodule sentinels must already be present.
if [ ! -f "$EVAL_CLONE/docs/internal/index.md" ]; then
  log "ERROR: docs/internal not initialized in the clone (missing index.md sentinel)."
  log "  Run 'git -C $EVAL_CLONE submodule update --init --force docs/internal' (needs private-submodule access)."
  exit 1
fi

# ---------------------------------------------------------------------------
# Memory bind-mount preflight (H1)
# ---------------------------------------------------------------------------
#
# The memory-topic-files adapter reads /skillsmith-memory, bind-mounted from
# ${HOME}/.claude/projects/${SKILLSMITH_PROJECT_DIR_ENCODED}/memory. If that var
# is unset/wrong the mount is empty and the eval's GAP 1 check process.exit(1)s
# mid-run. Check the host bind-source directly (the one-shot model below has no
# persistent container to exec into).

MEM_DIR="${HOME}/.claude/projects/${SKILLSMITH_PROJECT_DIR_ENCODED:-__unset__}/memory"
if [ ! -d "$MEM_DIR" ] || [ -z "$(ls -A "$MEM_DIR" 2>/dev/null)" ]; then
  log "ERROR: memory dir empty or SKILLSMITH_PROJECT_DIR_ENCODED unset ($MEM_DIR)."
  log "  Export SKILLSMITH_PROJECT_DIR_ENCODED (see eval-cron-setup.md) so the eval container's"
  log "  /skillsmith-memory bind-mount resolves. Refusing to run a memory-less corpus."
  exit 1
fi

# ---------------------------------------------------------------------------
# Run the eval in a ONE-SHOT container
# ---------------------------------------------------------------------------
#
# `compose run` (NOT `up`): the dev entrypoint hard-exits when the fresh
# node_modules volume is empty (first run / after a volume wipe), and its
# healthcheck passes independently of the entrypoint's native-module rebuild —
# so `up --wait` could report "healthy" while the rebuild is still mid-flight and
# start the eval against half-rebuilt natives. A one-shot run with the entrypoint
# overridden does deps + native rebuild + workspace build + eval SEQUENTIALLY in
# one process. `--rm` cleans the run container; the EXIT trap's `compose down` is
# the SIGKILL backstop.
#
# Run prelude: npm ci + rebuild native modules + build the workspace. npm ci
# honours .npmrc ignore-scripts=true, so prebuilt/native binaries need an explicit
# --ignore-scripts=false rebuild (mirrors docker-entrypoint.sh's NATIVE_MODULES).
# The build is REQUIRED: the eval runs doc-retrieval-mcp's source via tsx, but its
# cross-package imports resolve to @skillsmith/core's COMPILED dist/. Skip the
# website package — the eval never imports it, and building it in this container
# hits the SMI-6426 EXDEV failure.
#
# Call turbo DIRECTLY (SMI-7159). The root "build" script is compound
# (`turbo run build && bash ...`), and `npm run build -- <args>` appends <args>
# to the end of the whole script, so a filter passed that way reaches the
# trailing command, never turbo. The sentinel write mirrors the root script for
# parity; it is fail-soft. Under `set -e`, a failed turbo build skips it and
# stops the prelude before the eval. scripts/tests/eval-baseline-cron-prelude.test.ts
# pins this.
EVAL_PRELUDE='set -e; cd /app; npm ci; npm rebuild better-sqlite3 onnxruntime-node esbuild hnswlib-node --ignore-scripts=false; npx --no-install turbo run build --filter=!@skillsmith/website && bash scripts/lib/check-dist-fresh.sh --write-sentinel'

if [ "$DRY_RUN" = "1" ]; then
  CONTAINER_UP=1
  log "Dry-run: validating container deps + native modules + workspace build + tsx (no eval)..."
  compose --profile dev run --rm --no-deps --entrypoint sh dev -c \
    "$EVAL_PRELUDE; npx --no-install tsx --version >/dev/null; echo '[dry-run] deps + native + build + tsx OK'" >>"$LOG_FILE" 2>&1
  log "Dry-run OK: clone, submodules, memory mount, container deps/native/build/tsx, heartbeat paths — all validated. Exiting before eval."
  exit 0
fi

# Capture baseline.json hash before the eval (drift detection).
PRE_HASH="$(sha256_file "$BASELINE_FILE")"
log "Pre-eval baseline.json sha256: $PRE_HASH"

CONTAINER_UP=1
log "Running canonical real-mode eval (one-shot container): reindex + eval..."
EVAL_EXIT=0
# REINDEX FIRST, then eval. The eval-runner READS the index (`.ruvector/.index-state.json`)
# — it does NOT build it. In the dev's primary tree the index already existed (built
# by the live doc-retrieval MCP server), so the original cron got away without an
# explicit index step; the isolated clone has no index, so a missing reindex yields
# Recall@5 = 0.0000. `reindex --full` (cli.ts → runIndexer) embeds the full corpus
# (this is the ~1h40m cost). Both steps share SKILLSMITH_REPO_ROOT/EVAL_CANONICAL;
# RETRIEVAL_EVAL_REAL is eval-only. SKILLSMITH_MEMORY_DIR_OVERRIDE comes from the
# container env (docker-compose.yml).
compose --profile dev run --rm --no-deps --entrypoint sh dev -c \
  "$EVAL_PRELUDE; export SKILLSMITH_REPO_ROOT=/app SKILLSMITH_EVAL_CANONICAL=true; npx --no-install tsx packages/doc-retrieval-mcp/src/cli.ts reindex --full --quiet; RETRIEVAL_EVAL_REAL=1 npm run eval:retrieval --workspace=packages/doc-retrieval-mcp" \
  >>"$LOG_FILE" 2>&1 || EVAL_EXIT=$?

# ---------------------------------------------------------------------------
# Telemetry-liveness detection backstop (SMI-5432 W0.2 C2)
# ---------------------------------------------------------------------------
# Run BEST-EFFORT (|| true) — never block the heartbeat on a liveness failure.
# Runs even when EVAL_EXIT != 0 (the "eval just died" case is exactly when the
# stale-feed symptom is most diagnostic). Shadow mode ships as default (see
# launchd/systemd template); set SKILLSMITH_RETRIEVAL_LIVENESS_SHADOW=0 to go live.
"$SCRIPT_DIR/retrieval-liveness-check.sh" >> "$LOG_FILE" 2>&1 || true

# ---------------------------------------------------------------------------
# CLI-tool pin drift flagger (SMI-5746) — appended AFTER the liveness check
# above, preserving existing ordering. Best-effort (|| true), whole-script
# `timeout`-wrapped as defense-in-depth beyond the script's own internal
# per-network-call timeouts (SMI-4700: macOS ships neither GNU `timeout` nor
# `gtimeout` by default, so this degrades to unbounded if neither is present
# — matching cli-pin-drift-check.sh's own internal fallback). Shadow mode
# ships as default; set SKILLSMITH_CLI_PIN_DRIFT_SHADOW=0 to go live.
CLI_DRIFT_TIMEOUT_BIN=""
if command -v gtimeout >/dev/null 2>&1 && gtimeout --kill-after=0 0 true >/dev/null 2>&1; then
  CLI_DRIFT_TIMEOUT_BIN="gtimeout"
elif command -v timeout >/dev/null 2>&1 && timeout --kill-after=0 0 true >/dev/null 2>&1; then
  CLI_DRIFT_TIMEOUT_BIN="timeout"
fi
if [ -n "$CLI_DRIFT_TIMEOUT_BIN" ]; then
  "$CLI_DRIFT_TIMEOUT_BIN" 120 "$SCRIPT_DIR/cli-pin-drift-check.sh" >> "$LOG_FILE" 2>&1 || true
else
  "$SCRIPT_DIR/cli-pin-drift-check.sh" >> "$LOG_FILE" 2>&1 || true
fi

# ---------------------------------------------------------------------------
# Heartbeat: write in the clone, copy back to the dev tree (H4)
# ---------------------------------------------------------------------------
#
# Status: FAIL (eval errored) | WARN-PARTIAL (.claude/skills not pinned) | OK.

write_heartbeat() {
  local status="$1" line
  # Write the SAME real status directly to BOTH files (no `cp` — the dev-tree
  # write must carry the run's true status, not silently keep a stale prior line
  # if a copy fails). Check 44 reads the dev-tree file.
  line="$(printf '%s\t%s\t%s' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    "$(git -C "$EVAL_CLONE" rev-parse HEAD)" \
    "$status")"
  printf '%s\n' "$line" > "$ISOLATED_HEARTBEAT_FILE"
  mkdir -p "$(dirname "$DEV_TREE_HEARTBEAT_FILE")"
  if ! printf '%s\n' "$line" > "$DEV_TREE_HEARTBEAT_FILE" 2>/dev/null; then
    log "ERROR: could not write heartbeat to the dev tree ($DEV_TREE_HEARTBEAT_FILE). Check 44 may not reflect this run until the 14-day staleness window expires."
  fi
}

if [ "$EVAL_EXIT" != "0" ]; then
  log "ERROR: eval invocation failed with exit $EVAL_EXIT — see $LOG_FILE"
  write_heartbeat "FAIL"
  exit "$EVAL_EXIT"
fi

if [ "$PARTIAL" = "1" ]; then
  write_heartbeat "WARN-PARTIAL"
  log "Heartbeat written (WARN-PARTIAL): $DEV_TREE_HEARTBEAT_FILE"
else
  write_heartbeat "OK"
  log "Heartbeat written (OK): $DEV_TREE_HEARTBEAT_FILE"
fi

# ---------------------------------------------------------------------------
# Drift detection
# ---------------------------------------------------------------------------

POST_HASH="$(sha256_file "$BASELINE_FILE")"
log "Post-eval baseline.json sha256: $POST_HASH"

if [ "$PRE_HASH" = "$POST_HASH" ]; then
  log "No drift — baseline.json unchanged. Heartbeat written to the dev tree (no commit needed)."
  exit 0  # EXIT trap tears down the container + wipes the index.
fi

log "Drift detected — opening auto-PR from the isolated clone..."

# SMI-5708 Item #9 (Codex review finding): emitBaselineSignature() failures
# are deliberately non-fatal to the real-mode run itself (an I/O hiccup
# should not invalidate an otherwise-good baseline write) -- but that design
# was chosen for the INTERACTIVE developer case, where a WARNING in the
# run's own stdout is something a human might notice before pushing. This
# cron runs unattended; nothing reads its stdout in real time. Without this
# check, a rare signature-emission failure here would silently commit a
# drifted baseline.json with no matching entry in .signatures.log --
# reproducing the exact bug this item exists to close, with no link back to
# this run visible to whichever developer's later, unrelated push trips the
# pre-push validator weeks from now. Abort the auto-PR (not the whole run --
# the heartbeat is already written) if the post-eval baseline's hash has no
# matching entry in the signature log.
if ! cut -f1 "$EVAL_CLONE/$REL_SIGNATURES" 2>/dev/null | grep -qx "$POST_HASH"; then
  log "ERROR: baseline.json changed but no matching entry for $POST_HASH found in $REL_SIGNATURES -- signature emission likely failed this run. Skipping auto-PR to avoid landing an unsigned baseline; will retry next run."
  git -C "$EVAL_CLONE" checkout -f main >>"$LOG_FILE" 2>&1 || log "WARNING: could not return clone to main."
  exit 1
fi

# ---------------------------------------------------------------------------
# Open auto-PR via gh CLI (from the clone)
# ---------------------------------------------------------------------------
#
# Minute-resolution branch suffix (M1) so a scheduled + manual run on the same
# day cannot collide. PR/push failures are non-fatal: the heartbeat is already
# fresh, and the drift can be re-PR'd next run.

BRANCH="chore/eval-baseline-cron-$(date -u +%Y%m%dT%H%M)"
PR_OK=1
{
  git -C "$EVAL_CLONE" checkout -b "$BRANCH" &&
  git -C "$EVAL_CLONE" add "$REL_BASELINE" "$REL_HEARTBEAT" "$REL_SIGNATURES" &&
  git -C "$EVAL_CLONE" commit --no-verify -m "chore(eval): cron-detected baseline drift ($(date -u +%Y-%m-%d))

Auto-generated by scripts/eval-baseline-cron.sh in the isolated eval checkout.
baseline.json sha256 changed: ${PRE_HASH:0:12} -> ${POST_HASH:0:12}

CI Retrieval Eval Gate exercises the hybrid threshold against this diff;
review the per-category breakdown in the gate output before merging.

[skip-impl-check]" &&
  git -C "$EVAL_CLONE" push -u origin "$BRANCH" --no-verify
} >>"$LOG_FILE" 2>&1 || PR_OK=0

if [ "$PR_OK" = "1" ]; then
  ( cd "$EVAL_CLONE" &&
    # Ensure the cron-specific label exists (idempotent) so `--label` can't fail the
    # PR — the repo may not carry it. Non-fatal if it already exists or can't be made.
    { gh label create eval-baseline-cron \
        --description "Automated retrieval-eval baseline drift PR (SMI-4764)" \
        --color "1d76db" 2>/dev/null || true; } &&
    gh pr create \
    --base main \
    --head "$BRANCH" \
    --title "chore(eval): cron-detected baseline drift ($(date -u +%Y-%m-%d))" \
    --label "eval-baseline-cron" \
    --body "Auto-generated by \`scripts/eval-baseline-cron.sh\` in the isolated eval checkout. Review the Retrieval Eval Gate per-category breakdown before merging.

baseline.json sha256: \`${PRE_HASH:0:12}\` -> \`${POST_HASH:0:12}\`

[skip-impl-check]" ) >>"$LOG_FILE" 2>&1 || PR_OK=0
fi

if [ "$PR_OK" = "1" ]; then
  log "Auto-PR opened on branch ${BRANCH}"
else
  log "WARNING: auto-PR creation failed (gh auth?). Drift recorded; will retry next run. See $LOG_FILE."
  # The branch was already pushed before `gh pr create` ran, so a PR-create failure
  # leaves an orphan remote branch. Delete it so failed runs don't accumulate refs
  # on origin (governance High). Non-fatal — manual cleanup if this also fails.
  git -C "$EVAL_CLONE" push --delete origin "$BRANCH" >>"$LOG_FILE" 2>&1 \
    || log "WARNING: could not delete orphan remote branch ${BRANCH} — remove it manually."
fi

git -C "$EVAL_CLONE" checkout -f main >>"$LOG_FILE" 2>&1 || log "WARNING: could not return clone to main."
# Delete the per-run local branch so they don't accumulate in the clone (Low).
git -C "$EVAL_CLONE" branch -D "$BRANCH" >>"$LOG_FILE" 2>&1 || true

exit 0  # EXIT trap tears down the container + wipes the index.
