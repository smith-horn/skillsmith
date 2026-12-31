#!/bin/sh
# scripts/lib/kernel-lock.sh (SMI-7368, ADR-187) -- one kernel file lock for the
# host tooling scripts. SOURCED, never executed. POSIX sh: works under bash 3.2
# (stock macOS) and dash. No `case` inside $(...) (bash 3.2 misparses the `)`).
#
# A kernel lock belongs to an open file description. The kernel frees it when
# the last descriptor on that description closes, on any exit including
# SIGKILL, so there is no owner PID file and no stale-holder reclaim to get
# wrong. A child that inherited the fd keeps the lock until it exits.
#
# API (FD is a single digit; callers use 8 and 9):
#   kernel_lock_tool                    print flock | lockf | nothing
#   kernel_lock_acquire FD FILE WAIT_S  0 acquired; 1 busy after the wait; 2 no
#                                       working tool; 3 FILE can't be opened;
#                                       4 any other tool failure. On non-zero
#                                       FD is closed.
#   kernel_lock_still_held FD FILE      0 if FD is still the file at FILE
#   kernel_lock_release FD              close FD
#
# Tool: flock(1) on PATH, else lockf(1)'s fd form. A candidate is accepted only
# after an exclusion probe (a holder locks, a contender must be refused, then
# acquire after release); a conclusive result is cached per shell.
#
# Test seam (only with SKILLSMITH_KERNEL_LOCK_TEST=1):
#   SKILLSMITH_KERNEL_LOCK_FORCE_TOOL=none   behave as if no tool exists
#   SKILLSMITH_KERNEL_LOCK_FORCE_TOOL=lockf  skip flock(1)

_KL_TOOL=""
_KL_TOOL_KEY=""
_KL_TOOL_DONE=""
_KL_OS=""
KERNEL_LOCK_DETAIL=""
_kl_nl='
'
_kl_tab=$(printf '\t')
_kl_std_ifs=" $_kl_tab$_kl_nl"

# --- tool invocation -----------------------------------------------------------

# _kl_tool_run TOOL FD WAIT_S: WAIT_S 0 means do not wait.
_kl_tool_run() {
  if [ "$1" = flock ]; then
    if [ "$3" -le 0 ]; then flock -n "$2"; else flock -w "$3" "$2"; fi
  elif [ "$1" = lockf ]; then
    lockf -s -t "$3" "$2"
  else
    return 127
  fi
}

# Status each tool reports for "somebody else holds it".
_kl_busy_rc() {
  if [ "$1" = lockf ]; then echo 75; else echo 1; fi
}

# --- file identity (fd vs path) -----------------------------------------------

# Linux compares dev:inode. macOS /dev/fd reports the fdesc device, so there
# only the inode is comparable (measured, SMI-7368 plan finding 2).
_kl_ident() {
  [ -n "$_KL_OS" ] || _KL_OS=$(uname -s 2>/dev/null) || _KL_OS=unknown
  if [ "$_KL_OS" = Darwin ]; then
    /usr/bin/stat -L -f %i "$1" 2>/dev/null
  else
    stat -L -c %d:%i "$1" 2>/dev/null
  fi
}

# _kl_same_file FD FILE: 0 same file; 1 FILE is a different file or gone;
# 2 the fd itself can't be inspected.
_kl_same_file() {
  _kl_ia=$(_kl_ident "/dev/fd/$1") || return 2
  [ -n "$_kl_ia" ] || return 2
  _kl_ib=$(_kl_ident "$2") || return 1
  [ "$_kl_ia" = "$_kl_ib" ]
}

kernel_lock_still_held() {
  _kl_same_file "$1" "$2" && return 0
  return 1
}

kernel_lock_release() {
  eval "exec $1>&-" 2>/dev/null || true
}

# --- process helpers for the probe (no ps/pgrep needed on Linux) ----------------

# _kl_children PID: direct children, one per line.
_kl_children() {
  _kl_target=$1
  if [ -r /proc/1/stat ]; then
    for _kl_s in /proc/[0-9]*/stat; do
      _kl_line=""
      read -r _kl_line 2>/dev/null < "$_kl_s" || continue
      _kl_rest=${_kl_line##*) }
      set -- $_kl_rest
      [ "${2:-}" = "$_kl_target" ] || continue
      _kl_pp=${_kl_s#/proc/}
      echo "${_kl_pp%%/*}"
    done
  else
    # if/fi, not `[ ] && echo`: a failing last test must not be this loop's status
    # (under `set -e` in a POSIX-mode shell that status aborts the caller).
    ps -A -o pid= -o ppid= 2>/dev/null | while read -r _kl_cp _kl_pp; do
      if [ "$_kl_pp" = "$_kl_target" ]; then echo "$_kl_cp"; fi
    done || true
  fi
  return 0
}

# _kl_kill_tree PID: SIGKILL PID and every descendant (collected first).
_kl_kill_tree() {
  _kl_all="$1"
  _kl_front="$1"
  while :; do
    _kl_next=""
    for _kl_p in $_kl_front; do
      _kl_next="$_kl_next $(_kl_children "$_kl_p")"
    done
    # stop when no PID was found (an all-blank list must not loop forever)
    case "$_kl_next" in
      *[0-9]*) ;;
      *) break ;;
    esac
    _kl_all="$_kl_all $_kl_next"
    _kl_front="$_kl_next"
  done
  for _kl_p in $_kl_all; do kill -9 "$_kl_p" 2>/dev/null || true; done
  return 0
}

# _kl_alive PID: running, and not an unreaped zombie (kill -0 says a zombie is
# alive, and this container's PID 1 never reaps).
_kl_alive() {
  kill -0 "$1" 2>/dev/null || return 1
  if [ -r "/proc/$1/stat" ]; then
    _kl_l=""
    read -r _kl_l 2>/dev/null < "/proc/$1/stat" || return 1
    _kl_r=${_kl_l##*) }
    [ "${_kl_r%% *}" = Z ] && return 1
    return 0
  fi
  command -v ps >/dev/null 2>&1 || return 0
  _kl_st=$(ps -o stat= -p "$1" 2>/dev/null) || return 1
  case "$_kl_st" in
    Z*) return 1 ;;
  esac
  return 0
}

# --- exclusion probe -----------------------------------------------------------
# Runs in a subshell so every exit path hits one cleanup trap. Exit status:
# 0 accepted, 1 rejected, 2 inconclusive (timeout, I/O error, holder died early).

# _kl_pids holds PID:MARKER entries. A child whose marker exists has finished its
# work and is exiting: only wait for it. Killing it by PID could hit an unrelated
# process that recycled the PID.
_kl_probe_cleanup() {
  for _kl_pc in ${_kl_pids:-}; do
    _kl_pcp=${_kl_pc%%:*}
    _kl_pcm=${_kl_pc#*:}
    if [ -z "${_kl_d:-}" ] || [ ! -e "$_kl_d/$_kl_pcm" ]; then
      _kl_kill_tree "$_kl_pcp"
    fi
    { wait "$_kl_pcp"; } 2>/dev/null || true
  done
  [ -n "${_kl_d:-}" ] && rm -rf "$_kl_d" 2>/dev/null
  return 0
}

# _kl_wait_file FILE MAX_TICKS: poll every 0.1 s; also spends the probe budget.
_kl_wait_file() {
  _kl_i=0
  while [ ! -e "$1" ]; do
    [ "$_kl_i" -ge "$2" ] && return 1
    [ "$_kl_budget" -le 0 ] && return 1
    sleep 0.1
    _kl_i=$((_kl_i + 1))
    _kl_budget=$((_kl_budget - 1))
  done
  return 0
}

# _kl_probe_one TOOL
_kl_probe_one() {
  (
    # A caller's `set -e` / `set -f` / IFS must not change the probe: in a
    # POSIX-mode shell `set -e` reaches into $(...) and the EXIT trap and turns a
    # pass into a reject; `set -f` stops the /proc glob, so cleanup cannot find
    # a hung tool's children.
    set +e +f
    IFS=$_kl_std_ifs
    _kl_tool=$1
    _kl_budget=50
    _kl_pids=""
    _kl_d=""
    # shellcheck disable=SC2154  # _kl_rc is assigned inside the trap string
    trap '_kl_rc=$?;_kl_probe_cleanup; exit "$_kl_rc"' EXIT
    trap 'exit 143' TERM
    trap 'exit 130' INT
    _kl_d=$(mktemp -d 2>/dev/null) || { echo "kernel-lock: probe: cannot create a temp dir" >&2; exit 2; }
    : >> "$_kl_d/lock" || { echo "kernel-lock: probe: cannot create the probe lock file" >&2; exit 2; }
    _kl_busy=$(_kl_busy_rc "$_kl_tool")

    # Holder: locks, signals through h.acq, stays locked until `done` appears.
    (
      exec 7>>"$_kl_d/lock"
      _kl_tool_run "$_kl_tool" 7 2 >/dev/null 2>&1 && _kl_hrc=0 || _kl_hrc=$?
      printf '%s\n' "$_kl_hrc" > "$_kl_d/h.acq.tmp" && mv "$_kl_d/h.acq.tmp" "$_kl_d/h.acq"
      [ "$_kl_hrc" -eq 0 ] || { : > "$_kl_d/h.exit"; exit 0; }
      _kl_n=0
      while [ ! -e "$_kl_d/done" ] && [ "$_kl_n" -lt 40 ]; do
        sleep 0.1 7>&-
        _kl_n=$((_kl_n + 1))
      done
      : > "$_kl_d/h.exit"
      exit 0
    ) >/dev/null 2>&1 &
    _kl_hp=$!
    _kl_pids="$_kl_hp:h.exit"

    _kl_wait_file "$_kl_d/h.acq" 20 || { echo "kernel-lock: probe: holder never locked (timeout)" >&2; exit 2; }
    read -r _kl_hrc < "$_kl_d/h.acq"
    if [ "$_kl_hrc" -eq 64 ]; then echo "kernel-lock: probe: $_kl_tool rejected the fd form (usage error)" >&2; exit 1; fi
    [ "$_kl_hrc" -eq 0 ] || { echo "kernel-lock: probe: $_kl_tool failed on an uncontended file (status $_kl_hrc)" >&2; exit 2; }

    # Contender while the holder is held: must be refused.
    (
      exec 7>>"$_kl_d/lock"
      _kl_tool_run "$_kl_tool" 7 0 >/dev/null 2>&1 && _kl_crc=0 || _kl_crc=$?
      printf '%s\n' "$_kl_crc" > "$_kl_d/c1.tmp" && mv "$_kl_d/c1.tmp" "$_kl_d/c1"
      exit 0
    ) >/dev/null 2>&1 &
    _kl_pids="$_kl_pids $!:c1"
    _kl_wait_file "$_kl_d/c1" 20 || { echo "kernel-lock: probe: contender never returned (timeout)" >&2; exit 2; }
    read -r _kl_crc < "$_kl_d/c1"
    if [ "$_kl_crc" -eq 64 ]; then echo "kernel-lock: probe: $_kl_tool rejected the fd form (usage error)" >&2; exit 1; fi
    if [ "$_kl_crc" -eq 0 ]; then
      # Acquired. If the holder is gone that proves nothing about the tool.
      if _kl_alive "$_kl_hp"; then
        echo "kernel-lock: probe: $_kl_tool let a second process lock a held file" >&2
        exit 1
      fi
      echo "kernel-lock: probe: holder exited before the contender was tested" >&2
      exit 2
    fi
    [ "$_kl_crc" -eq "$_kl_busy" ] || { echo "kernel-lock: probe: contender failed with status $_kl_crc" >&2; exit 2; }

    # Release the holder; the next acquire must now succeed.
    : > "$_kl_d/done"
    _kl_wait_file "$_kl_d/h.exit" 15 || { echo "kernel-lock: probe: holder never exited (timeout)" >&2; exit 2; }
    (
      exec 7>>"$_kl_d/lock"
      _kl_tool_run "$_kl_tool" 7 2 >/dev/null 2>&1 && _kl_crc=0 || _kl_crc=$?
      printf '%s\n' "$_kl_crc" > "$_kl_d/c2.tmp" && mv "$_kl_d/c2.tmp" "$_kl_d/c2"
      exit 0
    ) >/dev/null 2>&1 &
    _kl_pids="$_kl_pids $!:c2"
    _kl_wait_file "$_kl_d/c2" 25 || { echo "kernel-lock: probe: second contender never returned (timeout)" >&2; exit 2; }
    read -r _kl_crc < "$_kl_d/c2"
    [ "$_kl_crc" -eq 0 ] && exit 0
    if [ "$_kl_crc" -eq "$_kl_busy" ]; then echo "kernel-lock: probe: $_kl_tool stayed busy after the holder released" >&2; exit 1; fi
    echo "kernel-lock: probe: second contender failed with status $_kl_crc" >&2
    exit 2
  )
}

# --- tool detection (cached when conclusive) -------------------------------------

# _kl_detect: sets _KL_TOOL (flock | lockf | empty). Returns 0 when the answer
# is conclusive, 2 when the probe could not decide (not cached).
_kl_detect() {
  KERNEL_LOCK_DETAIL=""
  _kl_force=""
  if [ "${SKILLSMITH_KERNEL_LOCK_TEST:-}" = "1" ]; then
    _kl_force="${SKILLSMITH_KERNEL_LOCK_FORCE_TOOL:-}"
  fi
  if [ "$_kl_force" = none ]; then
    _KL_TOOL=""
    return 0
  fi
  _kl_key="$_kl_force:${PATH:-}"
  if [ -n "$_KL_TOOL_DONE" ] && [ "$_KL_TOOL_KEY" = "$_kl_key" ]; then
    return 0
  fi
  _kl_cands=""
  if [ "$_kl_force" != lockf ] && command -v flock >/dev/null 2>&1; then _kl_cands="flock"; fi
  if command -v lockf >/dev/null 2>&1; then _kl_cands="$_kl_cands lockf"; fi
  _KL_TOOL=""
  # Word-split the candidates under a known IFS, then give the caller's back.
  _kl_ifs_was_set=${IFS+x}
  _kl_ifs_old=${IFS-}
  IFS=$_kl_std_ifs
  _kl_try_cands && _kl_drc=0 || _kl_drc=$?
  if [ -n "$_kl_ifs_was_set" ]; then IFS=$_kl_ifs_old; else unset IFS; fi
  [ "$_kl_drc" -eq 0 ] || return "$_kl_drc"
  _KL_TOOL_DONE=1
  _KL_TOOL_KEY="$_kl_key"
  return 0
}

# _kl_try_cands: probe each candidate in order (run with the standard IFS).
_kl_try_cands() {
  for _kl_c in $_kl_cands; do
    _kl_probe_one "$_kl_c" && _kl_prc=0 || _kl_prc=$?
    if [ "$_kl_prc" -eq 0 ]; then
      _KL_TOOL="$_kl_c"
      return 0
    fi
    if [ "$_kl_prc" -ne 1 ]; then
      _KL_TOOL=""
      # shellcheck disable=SC2034  # read by the sourcing script
      KERNEL_LOCK_DETAIL="exclusion probe of $_kl_c was inconclusive"
      return 2
    fi
  done
  return 0
}

kernel_lock_tool() {
  _kl_detect || true
  [ -n "$_KL_TOOL" ] && printf '%s\n' "$_KL_TOOL"
  return 0
}

# --- acquire --------------------------------------------------------------------

# _kl_open FD FILE: open FILE for append on FD. The open is probed in a subshell
# first: in dash a failed redirection on `exec` ends the whole script.
_kl_open() {
  ( eval "exec $1>>\"\$2\"" ) 2>/dev/null || return 3
  eval "exec $1>>\"\$2\"" 2>/dev/null || return 3
  return 0
}

kernel_lock_acquire() {
  _kl_fd=$1
  _kl_file=$2
  _kl_wait=${3:-0}
  _kl_detect || true
  [ -n "$_KL_TOOL" ] || return 2
  _kl_deadline=$(( $(date +%s) + _kl_wait ))
  while :; do
    _kl_open "$_kl_fd" "$_kl_file" || return 3
    _kl_rem=$(( _kl_deadline - $(date +%s) ))
    [ "$_kl_rem" -lt 0 ] && _kl_rem=0
    _kl_tool_run "$_KL_TOOL" "$_kl_fd" "$_kl_rem" && _kl_trc=0 || _kl_trc=$?
    if [ "$_kl_trc" -ne 0 ]; then
      kernel_lock_release "$_kl_fd"
      [ "$_kl_trc" -eq "$(_kl_busy_rc "$_KL_TOOL")" ] && return 1
      [ "$_KL_TOOL" = lockf ] && [ "$_kl_trc" -eq 73 ] && return 3
      return 4
    fi
    _kl_same_file "$_kl_fd" "$_kl_file" && _kl_src=0 || _kl_src=$?
    [ "$_kl_src" -eq 0 ] && return 0
    kernel_lock_release "$_kl_fd"
    [ "$_kl_src" -eq 2 ] && return 4
    # The file at FILE is not the one we locked (unlinked or replaced while we
    # waited): reopen and lock the file that is there now.
    [ "$(date +%s)" -ge "$_kl_deadline" ] && return 1
  done
}
