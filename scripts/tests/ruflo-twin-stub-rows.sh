#!/bin/bash
# shellcheck disable=SC2086,SC2016,SC2143 # $G/$args/$R/$P are deliberate argv word lists; sed/awk programs are literal
# scripts/tests/ruflo-twin-stub-rows.sh -- SMI-7320 runner tests (plan § Runner tests).
#
# Runs every row against a GENERATED copy of scripts/ruflo-twin.sh whose one
# `readonly DOCKER_BIN=/usr/local/bin/docker` line is replaced by a stub's path (the
# committed runner has no seam). The copy lives in a throwaway git checkout whose
# docker-compose.yml and Dockerfile are this repo's, so the parse rows read the real
# files. The stub logs every argv and environment and replies from fixture files.
#
# Runs under bash 5 (scripts/tests/ruflo-twin.test.ts, in the dev container) and under
# macOS /bin/bash -p 3.2.57 (host evidence for the PR body):
#   /bin/bash -p scripts/tests/ruflo-twin-stub-rows.sh
# TWIN_RUNNER_UNDER_TEST points the rows at a scratch copy of the runner (red-tests).
# Last line: "ruflo-twin rows: <passed> passed, <failed> failed"; exit 0 only when 0 failed.
set -uo pipefail
SELF_DIR=$(cd -P "$(dirname "$0")" && pwd -P)
REPO=$(cd -P "$SELF_DIR/../.." && pwd -P)
RUNNER=${TWIN_RUNNER_UNDER_TEST:-$REPO/scripts/ruflo-twin.sh}
TMP=$(cd -P "$(mktemp -d "${TMPDIR:-/tmp}/ruflo-twin-rows.XXXXXX")" && pwd -P)
trap 'rm -rf "$TMP"' EXIT
PASSED=0 FAILED=0
CAND="sha256:$(printf '%064d' 0 | tr 0 c)"
CTL="sha256:$(printf '%064d' 0 | tr 0 b)"
NETSHOOT=nicolaka/netshoot@sha256:7f08c4aff13ff61a35d30e30c5c1ea8396eac6ab4ce19fd02d5a4b3b5d0d09a2
LIVE_LINE='readonly DOCKER_BIN=/usr/local/bin/docker'
# The D-10 measurement rows (COLLECTED), pinned here independently of the runner's own list.
MROWS='V-13m-seed V-13m-snapshot-control V-13m-snapshots V-13m-fdflags V-13m-inventory V-13m-stacks V-13m-store-ops'
export DOCKER_HOST=tcp://127.0.0.1:9 NODE_OPTIONS=--require=/nonexistent-preload.js DOCKER_API_VERSION=1.0 \
  DOCKER_DEFAULT_PLATFORM=linux/s390x

row() { # name ok(0|1) detail
  if [ "$2" = 0 ]; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1))
    echo "ROW FAIL $1: $3"
  fi
}
yes0() { if "$@"; then echo 0; else echo 1; fi; } # a condition as a row status
want_rc() { # name want
  row "$1" "$([ "$RC" = "$2" ] && echo 0 || echo 1)" "exit $RC, want $2; stderr: $(tr '\n' ' ' <"$CO/err.txt" | cut -c1-300)"
}
err_has() { grep -q -- "$1" "$CO/err.txt"; }

# ---- stub docker ------------------------------------------------------------------
write_stub() { # dir state-dir
  cat >"$1" <<EOF
#!/bin/bash
S='$2'
NETSHOOT_ID=sha256:7f08c4aff13ff61a35d30e30c5c1ea8396eac6ab4ce19fd02d5a4b3b5d0d09a2
EOF
  cat >>"$1" <<'EOF'
n=$(( $(cat "$S/n" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$S/n"
{ echo "CALL $n"; for a in "$@"; do printf 'A %s\n' "$a"; done; } >>"$S/log"
env >"$S/env.$n"
fx() { cat "$S/$1" 2>/dev/null; }
drop() { grep -vxF "$2" "$S/$1" >"$S/$1.tmp" 2>/dev/null; mv "$S/$1.tmp" "$S/$1"; }
after() { local i=0; while [ "$i" -lt "${#a[@]}" ]; do [ "${a[$i]}" = "$1" ] && { echo "${a[$((i + 1))]}"; return; }; i=$((i + 1)); done; }
load() { a=(); while IFS= read -r l; do a+=("$l"); done <"$S/c.$1"; }
code_of() { # a helper's exit code: inspect_code, for the containers whose argv holds fail_on (all if unset)
  local c
  c=$(fx inspect_code || echo 0)
  if [ -e "$S/fail_on" ] && ! grep -qxF -- "$(fx fail_on)" "$S/c.$1"; then c=0; fi
  echo "$c"
}
case "$1" in
  context) [ -e "$S/context_fail" ] && exit 1; echo default ;;
  version) [ -e "$S/version_fail" ] && exit 1; echo 99.0.0-stub ;;
  info) case "$*" in *OperatingSystem*) [ -e "$S/os_fail" ] && exit 1
      [ -e "$S/desktop" ] && echo 'Docker Desktop' || echo 'Ubuntu 24.04 LTS'; exit 0 ;; esac
    fx systemtime || date -u +%Y-%m-%dT%H:%M:%S.123456789Z ;;
  image)
    for r in "$@"; do :; done
    case "$r" in sha256:*) id=$r ;; *) id=$NETSHOOT_ID ;; esac
    if [ -e "$S/img_volumes" ]; then echo "HAS|$id"; else echo "NONE|$id"; fi ;;
  create | run)
    id=$(printf '%064x' "$n"); echo "$id" >>"$S/issued"; echo "$id" >>"$S/containers"
    printf '%s\n' "$@" >"$S/c.$id"; echo "$id" ;;
  start)
    for id in "$@"; do :; done
    load "$id"
    ep=$(after --entrypoint); img=$(i=0; while [ "${a[$i]}" != --entrypoint ]; do i=$((i + 1)); done; echo "${a[$((i + 2))]}")
    case "$ep" in
      cat) printf '{\n  "name": "@claude-flow/cli",\n  "version": "%s",\n  "type": "module"\n}\n' "$(fx "version.${img#sha256:}")" ;;
      tar) case " ${a[*]} " in *" -tvzf "*) fx tarlist ;; esac ;;
    esac
    exit "$(code_of "$id")" ;; # docker start -a returns the helper's own exit code
  inspect)
    for id in "$@"; do :; done
    case "$3" in *ExitCode*) code_of "$id"; exit 0 ;; esac
    load "$id"
    img=''; m=''; i=0
    while [ "$i" -lt "${#a[@]}" ]; do
      case "${a[$i]}" in
        sha256:*) [ -z "$img" ] && img=${a[$i]} ;;
        nicolaka/*) img=$NETSHOOT_ID ;;
        -v) v=${a[$((i + 1))]}; src=${v%%:*}; rest=${v#*:}; dst=${rest%%:*}
            # host_mnt: report a bind as Docker Desktop does; host_mnt_other: as another path.
            case "$src" in /*) [ -e "$S/host_mnt" ] && src=/host_mnt$src; [ -e "$S/host_mnt_other" ] && src=/host_mnt$src.x
                m="$m bind:$src:$dst:false" ;; *) m="$m volume:$src:$dst:true" ;; esac ;;
      esac
      i=$((i + 1))
    done
    name="/$(after --name)"; [ -e "$S/bad_inspect" ] && name=/someone-else
    printf '%s|%s|%s|%s|%s \n' "$name" "$(after --label | sed 's/^[^=]*=//')" "$img" "$(after --network)" "${m# }" ;;
  exec)
    shift; while case "$1" in -e | -w) shift 2 ;; -i | -d) shift ;; *) false ;; esac; do :; done
    shift
    case " $* " in
      *" /twin/twin-harness.mjs "*) fx "h.$3"; exit "$(fx "hrc.$3" || echo 0)" ;;
      *" /twin/mcp-probe.mjs "*) echo "probe outcome=ok responses=2 canaries=0" ;;
      *" /twin/net-probe.mjs "*) touch "$S/loopback_done" ;;
      *" find "*) fx find ;;
    esac ;;
  cp)
    case "$2" in *:/twin/out) mkdir -p "$3" ;; esac
    case "$3" in *:/twin/*.mjs) [ -e "$S/cp_fail" ] && exit 1 ;; esac ;;
  diff) fx diff || printf 'A /srv\nA /srv/ruflo\nA /twin\nA /twin/out\nA /twin/out/probe-main.json\n' ;;
  logs)
    echo "listening on any, link-type LINUX_SLL2" >&2
    if [ -e "$S/loopback_done" ]; then fx pk2 || printf 'p1\np2\n'; else fx pk1; fi ;;
  volume)
    case "$2" in
      create) for v in "$@"; do :; done; echo "$v" >>"$S/volumes"; echo "$v" ;;
      inspect)
        runid=$(sed -n 's/^A app\.skillsmith\.ruflo-twin=//p' "$S/log" | head -n 1)
        printf '%s|%s|%s|%s\n' "$(fx vol_driver || echo local)" "$(fx vol_options || echo null)" \
          "$(fx vol_label || echo "$runid")" "$(fx vol_created || date -u +%Y-%m-%dT%H:%M:%SZ)" ;;
      rm) [ -e "$S/rm_keep" ] || drop volumes "$3" ;;
      ls) fx volumes; fx foreign_volumes ;;
    esac ;;
  rm) for id in "$@"; do :; done; [ -e "$S/rm_keep" ] || drop containers "$id" ;;
  ps) fx containers; fx foreign_containers ;;
esac
exit 0
EOF
  chmod +x "$1"
}

# ---- throwaway checkout -------------------------------------------------------------
mk() { # name [mutation-function] -> CO (checkout root holds sh/ = Smith-Horn, sh/repo)
  CO="$TMP/$1"
  local r="$CO/sh/repo" f n
  mkdir -p "$r/scripts/ruflo-acceptance" "$r/scripts/lib" "$r/scripts/tests" "$r/scripts/ruflo-seed" "$CO/state"
  write_stub "$CO/docker" "$CO/state"
  n=$(grep -cx "$LIVE_LINE" "$RUNNER")
  [ "$n" = 1 ] || { echo "generated copy: expected exactly one DOCKER_BIN line, found $n" && exit 1; }
  sed "s#^$LIVE_LINE\$#readonly DOCKER_BIN=$CO/docker#" "$RUNNER" >"$r/scripts/ruflo-twin.sh"
  cp "$REPO/docker-compose.yml" "$REPO/Dockerfile" "$r/"
  printf 'RUFLO_CLI_PIN=3.84.0\n' >"$r/scripts/mcp-ruflo-launcher.sh"
  for f in $COPY_SET; do : >"$r/scripts/ruflo-acceptance/$f"; done
  for f in ruflo-twin-stub-rows.sh ruflo-twin.test.ts ruflo-twin-judges.test.ts; do : >"$r/scripts/tests/$f"; done
  mv "$r/scripts/ruflo-acceptance/ruflo-bridge-verdict.mjs" "$r/scripts/ruflo-acceptance/is-main-module.mjs" "$r/scripts/lib/" && mv "$r/scripts/ruflo-acceptance/ruflo-launch-guard.mjs" "$r/scripts/"
  [ $# -ge 2 ] && "$2" "$r"
  git -C "$r" init -q && git -C "$r" add -A
  git -C "$r" -c user.name=t -c user.email=t@example.invalid -c core.hooksPath=/dev/null \
    -c commit.gpgsign=false commit -qm init || exit 1
  ARCH=$(cd -P "$CO/sh" && pwd -P)/backups/ruflo-data-x.tgz
  mkdir -p "$CO/sh/backups" && echo archive >"$ARCH"
  fresh
}
fresh() { # reset stub state and outputs; default fixtures: every row PASS
  local S="$CO/state"
  rm -rf "$S" "$CO/sh/ruflo-twin-runs" && mkdir "$S"
  echo 3.84.0 >"$S/version.${CAND#sha256:}" && echo 3.56.1 >"$S/version.${CTL#sha256:}"
  printf 'VERDICT V-1 PASS x\nVERDICT V-2 PASS x\nVERDICT V-10-xdg PASS x\nVERDICT V-2b-negative PASS x\n' >"$S/h.compare"
  printf 'VERDICT V-3-census PASS x\nVERDICT V-3-imports PASS x\nCOLLECTED V-3-rvf line\n' >"$S/h.natives"
  printf 'VERDICT V-12 PASS x\nCOLLECTED V-12-modules n\n' >"$S/h.offline"
  printf 'VERDICT V-2b-negative PASS x\nVERDICT V-2b-a PASS x\nVERDICT V-2b-b PASS x\nVERDICT R-6 PASS x\n' >"$S/h.embed"
  local arm mrow
  { printf 'VERDICT V-13 PASS x\nVERDICT V-13-control PASS x\n'
    for arm in sequential simultaneous native-off native-off-present; do printf 'VERDICT V-13-allowed-%s PASS x\nVERDICT V-13-allowed-%s-control PASS x\n' "$arm" "$arm"; done; printf 'VERDICT V-16 PASS x\nCOLLECTED V-16-steps n\nCOLLECTED V-16-counts n\n'
    for mrow in $MROWS; do printf 'COLLECTED %s n\n' "$mrow"; done; } >"$S/h.contend"
  printf 'VERDICT 5c PASS x\nVERDICT V-11-gen PASS x\nVERDICT V-11a PASS x\nVERDICT V-11b PASS x\nCOLLECTED V-11c n\n' >"$S/h.rehearse"
  printf '%s\n' 'drwxr-xr-x root/root 0 2026-11-17 03:29 ./' 'drwxr-xr-x root/root 0 2026-11-17 03:29 ./.swarm/' \
    '-rw-r--r-- root/root 4096 2026-11-17 03:29 ./.swarm/memory.db' >"$S/tarlist"
}
run() { # [noprivileged] runner-args...
  local p=-p
  [ "${1:-}" = noprivileged ] && p="" && shift
  "$BASH" $p "$CO/sh/repo/scripts/ruflo-twin.sh" "$@" >"$CO/out.txt" 2>"$CO/err.txt"
  RC=$?
}
calls() { if [ -e "$CO/state/log" ]; then grep -c '^CALL ' "$CO/state/log"; else echo 0; fi; }
called() { # subcommand [second word] -> count of such stub calls
  [ -e "$CO/state/log" ] || { echo 0 && return; }
  awk -v a="$1" -v b="${2:-}" '/^CALL /{ k = 0; next } /^A /{ k++; if (k == 1) f = substr($0, 3); if (k == 1 && b == "" && f == a) c++; if (k == 2 && b != "" && f == a && substr($0, 3) == b) c++ } END { print c + 0 }' "$CO/state/log"
}
summary() { cat "$CO"/sh/ruflo-twin-runs/run-*/SUMMARY.txt 2>/dev/null; }
runtxt() { cat "$CO"/sh/ruflo-twin-runs/run-*/RUN.txt 2>/dev/null; }
calls_of() { # one line per call: "verb arg arg ..." (first word filtered by $1, a regex)
  awk -v want="$1" 'function f() { if (n && a[1] ~ want) { s = a[1]; for (i = 2; i <= n; i++) s = s " " a[i]; print s } n = 0 }
    /^CALL /{ f(); next } /^A /{ a[++n] = substr($0, 3) } END { f() }' "$CO/state/log"
}

# Every docker run/create: network none (or the netshoot sidecar's container:), --pull never,
# the run label, no host bind except rehearse's read-only archive.
argv_violations() { # mode
  calls_of '^(run|create)$' | awk -v mode="$1" -v arch="$ARCH" '
    { side = ($0 ~ / nicolaka\/netshoot@sha256:/); n = split($0, a, " ")
      if ($0 !~ / --pull never /) print "no --pull never: " $0
      if ($0 !~ / --label app\.skillsmith\.ruflo-twin=[0-9a-f]+ /) print "no run label: " $0
      if (!($0 ~ / --network none / || (side && $0 ~ / --network container:[0-9a-f]+ /))) print "no --network none: " $0
      for (i = 2; i < n; i++) {
        if (a[i] == "-v") { v = a[i + 1]
          if (v ~ /^\//) { if (!(mode == "rehearse" && v == arch ":/twin-archive.tgz:ro")) print "host bind " v }
          else if (v !~ /^ruflo-twin-[0-9a-f]+-[a-z]+:\/srv\/ruflo$/) print "volume " v }
        if (a[i] ~ /^--(mount|privileged|cap-add|pid|ipc|userns|volumes-from|device)/) print "flag " a[i] } }'
}
# The full expected argv of every run/create, per mode, with RUNID -> R and the sidecar's
# container:<id> -> container:CID: pins each twin's flag tuple, the exact environment
# allowlist, the version/list/restore helpers and the restore's tar flags.
X_LABEL='--label app.skillsmith.ruflo-twin=R'
x_ver() { echo "create --pull never --name ruflo-twin-R-version-$1 $X_LABEL --network none --entrypoint cat $2 /opt/ruflo-seed/node_modules/@claude-flow/cli/package.json"; }
x_twin() { # role image extra-env...
  local role=$1 img=$2
  shift 2
  echo "run --pull never --name ruflo-twin-R-$role $X_LABEL --network none -d --cpus $CPUS --memory $MEM -v ruflo-twin-R-$role:/srv/ruflo -w /srv/ruflo -e XDG_CONFIG_HOME=/srv/ruflo/.config -e CLAUDE_FLOW_LOG_LEVEL=info -e CLAUDE_FLOW_MEMORY_BACKEND=sqlite $* --entrypoint sleep $img infinity"
}
TC='-e TRANSFORMERS_CACHE=/opt/ruflo-seed/node_modules/@huggingface/transformers/.cache'
x_list() { echo "create --pull never --name ruflo-twin-R-list $X_LABEL --network none -v $ARCH:/twin-archive.tgz:ro --entrypoint tar $CAND -tvzf /twin-archive.tgz"; }
x_restore() { echo "create --pull never --name ruflo-twin-R-restore-$1 $X_LABEL --network none -v $ARCH:/twin-archive.tgz:ro -v ruflo-twin-R-$1:/srv/ruflo --entrypoint tar $CAND -xzf /twin-archive.tgz --no-same-owner --no-same-permissions -C /srv/ruflo"; }
expected_calls() { # mode-words
  case "$*" in
    version*) x_ver 1 "$CAND" ;;
    probe*) x_ver 1 "$CAND" && x_ver 2 "$CTL" && x_twin cand "$CAND" "$TC" && x_twin ctl "$CTL" "$TC" ;;
    natives*) x_ver 1 "$CAND" && x_twin cand "$CAND" "$TC" ;;
    offline*) x_ver 1 "$CAND" && x_twin cand "$CAND" "$TC" &&
      echo "run --pull never --name ruflo-twin-R-side $X_LABEL --network container:CID -d $NETSHOOT tcpdump -i any -nn -l" ;;
    "embed --bridge on") x_ver 1 "$CAND" && x_twin emb "$CAND" "$TC" ;;
    "embed --bridge off") x_ver 1 "$CAND" && x_twin emb "$CAND" "$TC -e CLAUDE_FLOW_DISABLE_BRIDGE=1" ;;
    "embed --bridge off --profile r6") x_ver 1 "$CAND" &&
      x_twin emb "$CAND" "-e HOME=/twin/out/r6-empty-home -e CLAUDE_FLOW_DISABLE_BRIDGE=1" ;;
    contend*) x_ver 1 "$CAND" && x_twin cont "$CAND" "$TC" ;;
    rehearse*) x_ver 1 "$CAND" && x_ver 2 "$CTL" && x_list && x_restore ctl && x_restore cand &&
      x_twin cand "$CAND" "$TC" && x_twin ctl "$CTL" "$TC" ;;
  esac
}
arm_of() { local p='' w; for w in "$@"; do [ "$p" = --arm ] && echo "$w"; p=$w; done; }
contend_exec() { # mode-words -> the one harness exec a contend variant makes
  local t=/srv/ruflo/.swarm/agentdb-memory.db.ruvector extra='' a
  case " $* " in *" --control "*) t=/srv/ruflo/ruvector.db ;; esac
  a=$(arm_of "$@") && [ -n "$a" ] && extra=" --allowed --arm $a"
  case " $* " in *" --control "*) extra="$extra --control" ;; esac
  echo "exec CID node /twin/twin-harness.mjs contend --target $t$extra"
}
contend_rows() { # mode-words -> the SUMMARY row names, in order
  local s='' a=''
  case " $* " in *" --control "*) s=-control ;; esac
  a=$(arm_of "$@")
  case $a in guard-recovery) echo "V-16 V-16-steps V-16-counts V-13m-seed " ;; '') echo "V-13$s " ;; *) echo "V-13-allowed-$a$s $MROWS " ;; esac
}
actual_calls() {
  local runid
  runid=$(sed -n 's/^A app\.skillsmith\.ruflo-twin=//p' "$CO/state/log" | head -n 1)
  calls_of '^(run|create)$' | sed -e "s/$runid/R/g" -e 's/container:[0-9a-f]\{64\}/container:CID/'
}
# Each fixed output is produced once per twin: harness subcommand (+phase), probe --out, cp dest.
dup_outputs() {
  calls_of '^(exec|cp)$' | awk '{ k = ""; n = split($0, a, " "); if (a[1] == "cp") k = "cp " a[n]
      for (i = 2; i < n; i++) { if (a[i] == "/twin/twin-harness.mjs") { k = a[2] " " a[i + 1]; if (a[i + 2] == "--phase") k = k a[i + 3] }
        if (a[i] == "--out") k = "probe " a[i + 1] }
      if (k != "" && seen[k]++) print "twice: " k }'
}
env_leaks() { grep -l -E '^(DOCKER_HOST|NODE_OPTIONS|DOCKER_API_VERSION|DOCKER_DEFAULT_PLATFORM)=' "$CO"/state/env.* 2>/dev/null || true; }
env_positive() { # every stub call left an env file, and each shows the runner's fixed PATH
  local f c=0
  for f in "$CO"/state/env.*; do [ -e "$f" ] && c=$((c + 1)); done
  [ "$c" = "$(calls)" ] &&
    [ -z "$(grep -L -x 'PATH=/usr/bin:/bin:/usr/sbin:/sbin' "$CO"/state/env.* 2>/dev/null)" ]
}
# The exact /twin copy set (plan § Twin runner, amended for twin-judges.mjs and
# twin-embed-judge.mjs): one line per twin listing the basenames docker cp'd to /twin/<name>.
COPY_SET=$(printf '%s\n' twin-harness.mjs twin-judges.mjs twin-embed-judge.mjs twin-trace-hook.mjs mcp-probe.mjs \
  fd-watch.mjs twin-store-trace.mjs twin-native-off.mjs twin-guard-recovery.mjs ruflo-launch-guard.mjs net-probe.mjs pin-bump-v1-plan.json twin-negative-plan.json twin-rehearse-plan.json \
  twin-contend.mjs twin-contend-lib.mjs twin-allowed-a-plan.json twin-allowed-b-plan.json \
  expected-added-tools-3.84.0.txt ruflo-bridge-verdict.mjs is-main-module.mjs | LC_ALL=C sort | tr '\n' ' ')
copy_sets() {
  calls_of '^cp$' | awk '$3 ~ /:\/twin\/[^\/]+$/ { split($3, p, ":/twin/"); print p[1], p[2] }' | LC_ALL=C sort |
    awk '$1 != id { if (id != "") print s; id = $1; s = "" } { s = s $2 " " } END { if (id != "") print s }'
}

CPUS=$(sed -n "s/^    cpus: '\${SKILLSMITH_RUFLO_DOCKER_CPUS:-\([0-9.]*\)}'\$/\1/p" "$REPO/docker-compose.yml")
MEM=$(sed -n 's/^    mem_limit: \${SKILLSMITH_RUFLO_DOCKER_MEM:-\([0-9a-z]*\)}$/\1/p' "$REPO/docker-compose.yml")
row cpumem-compose-defaults "$([ "$CPUS" = 2 ] && [ "$MEM" = 2g ] && echo 0 || echo 1)" "compose defaults cpus=$CPUS mem=$MEM"

# ---- grammar: exit 2, zero docker calls --------------------------------------------
mk base
G="--image $CAND"
for args in "" "bogus $G" "probe" "version --image sha256:ABC" "version --image ${CAND}0" "version $G --image $CAND" \
  "probe $G" "probe $G --control-image nope" "natives $G --control" "embed $G" "embed $G --bridge maybe" \
  "embed $G --bridge on --profile r6" "embed $G --bridge off --profile r7" "contend $G extra" "rehearse $G --control-image $CTL" \
  "contend $G --arm sequential" "contend $G --allowed" "contend $G --allowed --arm both" "contend $G --allowed --arm" \
  "contend $G --allowed --allowed --arm sequential" "contend $G --allowed --arm sequential --arm simultaneous" \
  "natives $G --allowed" "probe $G --control-image $CTL --arm sequential" "contend $G --allowed --arm guard-recovery --control" \
  "rehearse $G --control-image $CTL --backup $CO/sh/backups/missing.tgz" "rehearse $G --control-image $CTL --backup /etc/hosts" \
  "version $G --bridge on" "version $G skillsmith-ruflo-1" "rehearse $G --control-image $CTL --backup skillsmith-ruflo-data.tgz"; do
  fresh && run $args
  want_rc "grammar [$args]" 2
  row "grammar-zero-calls [$args]" "$([ "$(calls)" = 0 ] && echo 0 || echo 1)" "$(calls) stub calls"
done
# The two contend refusals, each for its own stated reason.
for args in "contend $G --arm sequential" "contend $G --allowed"; do
  fresh && run $args
  row "contend-pair-reason [$args]" "$(yes0 err_has 'contend: --allowed needs --arm sequential|simultaneous|native-off|native-off-present|guard-recovery, and --arm needs --allowed')" "stderr: $(tr '\n' ' ' <"$CO/err.txt" | cut -c1-200)"
done
mkdir -p "$TMP/outside" && echo a >"$TMP/outside/x.tgz" && ln -s "$ARCH" "$CO/sh/backups/link.tgz"
echo a >"$CO/sh/backups/a:b.tgz" && echo a >"$CO/sh/backups/a,b.tgz"
for b in "$TMP/outside/x.tgz" "$CO/sh/backups/link.tgz" "$CO/sh/backups" "$CO/sh/backups/a:b.tgz" "$CO/sh/backups/a,b.tgz"; do
  fresh && run rehearse $G --control-image "$CTL" --backup "$b"
  want_rc "archive-arg [$b]" 2 && row "archive-arg-zero-calls [$b]" "$([ "$(calls)" = 0 ] && echo 0 || echo 1)" "calls"
done
fresh && run noprivileged version $G
want_rc "not-privileged" 2 && row not-privileged-zero-calls "$([ "$(calls)" = 0 ] && echo 0 || echo 1)" "calls"
fresh && run probe $G --control-image "skillsmith-ruflo-1"
want_rc live-name-argv 2

# ---- images and versions: refused before any volume or twin ------------------------
fresh && touch "$CO/state/img_volumes" && run probe $G --control-image "$CTL"
want_rc image-declares-volumes 4
row image-volumes-reason "$(yes0 err_has 'declares volumes')" "stderr lacks 'declares volumes'"
row image-volumes-no-create "$([ "$(called create)$(called run)" = 00 ] && echo 0 || echo 1)" "a container was created"
fresh && echo 3.83.0 >"$CO/state/version.${CAND#sha256:}" && run probe $G --control-image "$CTL"
want_rc version-image-mismatch 2 && row version-no-volume "$(called volume create)" "volume creates"
row version-image-reason "$([ "$(called create)" -ge 1 ] && err_has 'reports @claude-flow/cli 3.83.0' && echo 0 || echo 1)" "no version read or reason"
fresh && echo 3.84.0 >"$CO/state/version.${CTL#sha256:}" && run probe $G --control-image "$CTL"
want_rc version-control-mismatch 2 && row version-control-no-volume "$(called volume create)" "volume creates"
row version-control-reason "$([ "$(called create)" -ge 2 ] && err_has 'reports @claude-flow/cli 3.84.0, expected 3.56.1' && echo 0 || echo 1)" "reason"
fresh && run contend $G --control
want_rc version-contend-control-needs-3.56.1 2
row version-contend-reason "$(yes0 err_has 'expected 3.56.1')" "reason"

# ---- every mode: exit 0, exact argv, confinement, outputs once, env scrubbed, cleanup --
for m in "version" "probe --control-image $CTL" "natives" "offline" "embed --bridge on" "embed --bridge off" \
  "embed --bridge off --profile r6" "contend" "contend --control" "contend --allowed --arm sequential" \
  "contend --allowed --arm simultaneous" "contend --allowed --arm sequential --control" \
  "contend --allowed --arm simultaneous --control" "contend --allowed --arm native-off" \
  "contend --allowed --arm native-off --control" "contend --allowed --arm native-off-present" \
  "contend --allowed --arm native-off-present --control" "contend --allowed --arm guard-recovery" "rehearse --control-image $CTL --backup $ARCH"; do
  fresh
  case "$m" in contend*--control) echo 3.56.1 >"$CO/state/version.${CAND#sha256:}" ;; esac
  run ${m%% *} $G ${m#"${m%% *}"}
  want_rc "mode [$m]" 0
  v=$(argv_violations "${m%% *}")
  row "argv [$m]" "$([ -z "$v" ] && echo 0 || echo 1)" "$v"
  want=$(expected_calls $m) && got=$(actual_calls)
  row "argv-exact [$m]" "$([ -n "$want" ] && [ "$want" = "$got" ] && echo 0 || echo 1)" "$(diff <(echo "$want") <(echo "$got") | tr '\n' ' ' | cut -c1-600)"
  d=$(dup_outputs)
  row "outputs-once [$m]" "$([ -z "$d" ] && echo 0 || echo 1)" "$d"
  cs=$(copy_sets) && bad=$(printf '%s\n' "$cs" | grep -vxF "$COPY_SET" | grep . || true)
  row "copy-set [$m]" "$([ -z "$bad" ] && { [ -n "$cs" ] || [ "$m" = version ]; } && echo 0 || echo 1)" "twin copy set differs: $bad"
  l=$(env_leaks)
  row "env-scrubbed [$m]" "$([ -z "$l" ] && echo 0 || echo 1)" "a scrubbed variable reached docker: $l"
  row "env-positive [$m]" "$(yes0 env_positive)" "an env file is missing or lacks the runner's fixed PATH"
  removed=$(calls_of '^rm$' | awk '$2 == "-f" { print $3 }' | sort)
  issued=$(sort "$CO/state/issued" 2>/dev/null)
  row "cleanup-exact [$m]" "$([ "$removed" = "$issued" ] && echo 0 || echo 1)" "rm -f set differs from issued IDs"
  row "summary [$m]" "$([ -n "$(summary)" ] && [ -z "$(summary | grep -Ev ' PASS |^COLLECTED ')" ] && echo 0 || echo 1)" "$(summary)"
  case "$m" in contend*) # the harness argv per variant, and exactly the rows that variant expects
    want=$(contend_exec $m) && got=$(calls_of '^exec$' | grep ' /twin/twin-harness.mjs ' | sed 's/^exec [0-9a-f]\{64\} /exec CID /')
    row "harness-argv-exact [$m]" "$([ "$want" = "$got" ] && echo 0 || echo 1)" "want [$want] got [$got]"
    want=$(contend_rows $m) && got=$(summary | awk '{ print $2 }' | tr '\n' ' ')
    row "contend-rows [$m]" "$([ "$want" = "$got" ] && echo 0 || echo 1)" "want [$want] got [$got]" ;;
  esac
done
# Each COLLECTED-allowed row, in its own fresh run: accepted as COLLECTED, and the run exits 0.
for c in "V-3-rvf|natives $G" "V-12-modules|offline $G" "V-11c|rehearse $G --control-image $CTL --backup $ARCH"; do
  fresh && run ${c#*|}
  want_rc "collected-allowed [${c%%|*}]" 0
  row "collected-allowed-row [${c%%|*}]" "$(summary | grep -q "^COLLECTED ${c%%|*} " && echo 0 || echo 1)" "$(summary | tr '\n' ';')"
done

# ---- identity: an ID docker returns is verified before any use ----------------------
fresh && touch "$CO/state/bad_inspect" && run natives $G
want_rc unverified-invalid 3
FIRST=$(head -n 1 "$CO/state/issued")
row unverified-used-once "$([ "$(grep -c "^A $FIRST\$" "$CO/state/log")" = 1 ] && echo 0 || echo 1)" "the unverified ID was used beyond its inspect"
row unverified-row "$(summary | grep -q '^VERDICT run INVALID' && echo 0 || echo 1)" "no run INVALID row"
row unverified-no-volume "$(called volume create)" "the run went on past an unverified container"

# ---- cleanup: foreign labelled object untouched -> INVALID; leftover -> 4 -----------
fresh && printf '%064d\n' 0 | tr 0 f >"$CO/state/foreign_containers" && run probe $G --control-image "$CTL"
want_rc cleanup-foreign-invalid 3
FOREIGN=$(printf '%064d' 0 | tr 0 f)
row cleanup-foreign-listed "$(grep -q "^A ps\$" "$CO/state/log" && echo 0 || echo 1)" "cleanup never listed the label"
row cleanup-foreign-untouched "$(grep -q "^A $FOREIGN\$" "$CO/state/log" && echo 1 || echo 0)" "foreign ID was passed to docker"
row cleanup-foreign-row "$(summary | grep -q '^VERDICT cleanup INVALID' && echo 0 || echo 1)" "no cleanup INVALID row in SUMMARY"
fresh && touch "$CO/state/rm_keep" && run natives $G
want_rc cleanup-leftover 4 && row cleanup-leftover-reason "$(yes0 err_has 'still exists after cleanup')" "reason"

# ---- volume verification and the daemon clock: each mismatch exits 4 ------------------
for c in 'vol_options|{"device":"tmpfs","type":"tmpfs"}|has options' 'vol_driver|nfs|driver is' \
  'vol_label|<no value>|label is' 'vol_created|2000-01-01T00:00:00Z|is before the run start' \
  'systemtime|2999-01-01T00:00:00.5Z|is before the run start' 'systemtime|yesterday|SystemTime unparsable'; do
  key=${c%%|*} && rest=${c#*|} && why=${rest#*|}
  fresh && echo "${rest%%|*}" >"$CO/state/$key" && run natives $G
  want_rc "volume [$key ${rest%%|*}]" 4
  row "volume-reason [$key ${rest%%|*}]" "$(yes0 err_has "$why")" "stderr lacks '$why'"
done

# ---- archive members: each refused type and name exits 4 before any volume -----------
R=$G' --control-image '$CTL' --backup '$ARCH
for t in 'lrwxrwxrwx root/root 0 2026-11-17 03:29 ./x -> /etc/passwd' 'hrw-r--r-- root/root 0 2026-11-17 03:29 ./y link to ./z' \
  'crw-r--r-- root/root 1,3 2026-11-17 03:29 ./c' 'brw-r--r-- root/root 8,0 2026-11-17 03:29 ./b' \
  'prw-r--r-- root/root 0 2026-11-17 03:29 ./p' 'srwxr-xr-x root/root 0 2026-11-17 03:29 ./s' \
  '-rw-r--r-- root/root 1 2026-11-17 03:29 /etc/x' '-rw-r--r-- root/root 1 2026-11-17 03:29 ./a/../../x'; do
  fresh && echo "$t" >>"$CO/state/tarlist" && run rehearse $R
  want_rc "tar [${t%% *} ${t##* }]" 4
  row "tar-reason [${t%% *}]" "$(yes0 err_has 'archive refused')" "not refused by the member check"
  row "tar-no-volume [${t%% *}]" "$(called volume create)" "volume created before the refusal"
done
# Docker Desktop reports the archive bind as /host_mnt<path>: accepted there only. Any other source,
# or the same /host_mnt form from a daemon that isn't Docker Desktop: refused.
fresh && touch "$CO/state/host_mnt" "$CO/state/desktop" && run rehearse $R
want_rc host-mnt-bind-accepted 0 && row host-mnt-os-recorded "$(runtxt | grep -qx 'docker_os=Docker Desktop' && echo 0 || echo 1)" "RUN.txt"
fresh && touch "$CO/state/host_mnt_other" "$CO/state/desktop" && run rehearse $R
want_rc host-mnt-other-source-refused 3 && row host-mnt-other-no-volume-use "$(called run)" "a twin ran on an unverified restore"
fresh && touch "$CO/state/host_mnt" && run rehearse $R
want_rc host-mnt-not-desktop-refused 3 && row host-mnt-not-desktop-no-run "$(called run)" "a twin ran off a non-Desktop /host_mnt bind"
fresh && echo /srv/ruflo/odd >"$CO/state/find" && run rehearse $R
want_rc restored-non-regular 4 && row restored-non-regular-reason "$(yes0 err_has 'non-regular entries')" "reason"
# A helper's nonzero exit and a failed copy into a twin each stop the run (exit 4) where they happen.
fresh && echo 2 >"$CO/state/inspect_code" && echo -xzf >"$CO/state/fail_on" && run rehearse $R
want_rc restore-tar-fails 4 && row restore-tar-fails-reason "$(yes0 err_has 'restore into ctl failed')" "reason"
row restore-tar-fails-no-twin "$(called run)" "a twin was started after the failed restore"
# RUN.txt binds each verdict to reviewed blobs: every runner file gets a 40-hex blob in a normal run...
fresh && run natives $G
nb=$(runtxt | grep -c '^blob ') || true
ng=$(runtxt | grep -cE '^blob [0-9a-f]{40} ') || true
wantb=$({ printf '%s\n' $COPY_SET; printf '%s\n' ruflo-twin.sh ruflo-twin-stub-rows.sh ruflo-twin.test.ts ruflo-twin-judges.test.ts; } | LC_ALL=C sort | tr '\n' ' ')
gotb=$(runtxt | awk '/^blob /{n=split($3,p,"/"); print p[n]}' | LC_ALL=C sort | tr '\n' ' ')
row run-txt-blobs "$([ "$ng" = "$nb" ] && [ "$gotb" = "$wantb" ] && echo 0 || echo 1)" "$nb blob lines, $ng well-formed; files differ from the copy set plus runner and tests: got [$gotb] want [$wantb]"
# ...and a file that can't be hashed, or a failed read of any other recorded value, stops the run.
rm -f "$CO/sh/repo/scripts/tests/ruflo-twin.test.ts"
fresh && run natives $G
want_rc hash-object-fails 4 && row hash-object-fails-reason "$(yes0 err_has 'hash-object failed')" "reason"
: >"$CO/sh/repo/scripts/tests/ruflo-twin.test.ts"
fresh && touch "$CO/state/context_fail" && run natives $G
want_rc context-fails 4 && row context-fails-reason "$(yes0 err_has 'docker context show failed')" "reason"
fresh && touch "$CO/state/version_fail" && run natives $G
want_rc version-fails 4 && row version-fails-reason "$(yes0 err_has 'docker version failed')" "reason"
fresh && touch "$CO/state/os_fail" && run natives $G
want_rc os-fails 4 && row os-fails-reason "$(yes0 err_has 'docker info OperatingSystem failed')" "reason"
fresh && touch "$CO/state/cp_fail" && run natives $G
want_rc twin-cp-fails 4 && row twin-cp-fails-reason "$(yes0 err_has 'twin-harness.mjs into cand failed')" "reason"

# ---- verdict -> exit code; the harness exit status binds its rows ---------------------
P="probe $G --control-image $CTL"
setv() { sed -e "$1" "$CO/state/h.compare" >"$CO/state/h.x" && mv "$CO/state/h.x" "$CO/state/h.compare"; }
for c in "1 FAIL 1" "3 INVALID 3" "3 MAYBE 0" "0 PASS 0" "3 PASS 2" "3 PASS 1" "3 FAIL 0" "3 FAIL 3"; do
  set -- $c
  fresh && setv "s/^VERDICT V-1 PASS x\$/VERDICT V-1 $2 x/" && echo "$3" >"$CO/state/hrc.compare" && run $P
  want_rc "verdict [V-1 $2, harness rc $3]" "$1"
done
row harness-rc-row "$(summary | grep -qx 'VERDICT V-1 INVALID harness-rc-3' && echo 0 || echo 1)" "$(summary | tr '\n' ';')"
fresh && echo 2 >"$CO/state/hrc.compare" && run $P
want_rc harness-rc-2 3
row harness-rc-2-rows "$([ "$(summary | grep -c 'INVALID harness-rc-2$')" = 4 ] && echo 0 || echo 1)" "$(summary | tr '\n' ';')"
fresh && setv 's/^VERDICT V-2 PASS x$/VERDICT V-2 FAIL x/; s/^VERDICT V-1 PASS x$/VERDICT V-1 INVALID x/' && echo 1 >"$CO/state/hrc.compare" && run $P
want_rc verdict-fail-and-invalid 1
fresh && setv '/^VERDICT V-2 /d' && run $P
want_rc verdict-not-run 3
row verdict-not-run-row "$(summary | grep -qx 'VERDICT V-2 INVALID not-run' && echo 0 || echo 1)" "$(summary | tr '\n' ';')"
fresh && setv 's/^VERDICT V-1 PASS x$/COLLECTED V-1 x/' && run $P
want_rc collected-not-allowed 3
row collected-not-allowed-row "$(summary | grep -qx 'VERDICT V-1 INVALID collected-not-allowed' && echo 0 || echo 1)" "$(summary | tr '\n' ';')"
fresh && echo 'VERDICT V-1 PASS y' >>"$CO/state/h.compare" && run $P
want_rc duplicate-rows 3 && row duplicate-rows-row "$(summary | grep -qx 'VERDICT V-1 INVALID duplicate-rows' && echo 0 || echo 1)" "row"
fresh && echo 'C /root/.config/ruflo' >"$CO/state/diff" && run $P
want_rc v10-diff-outside 1
row v10-diff-reason "$(summary | grep -q '^VERDICT V-10-diff FAIL .*/root/.config/ruflo' && echo 0 || echo 1)" "reason"
# Twins run without --init (exec'd processes are never its children), so no /usr line is exempt:
# the lines --init would add fail V-10-diff like any other write outside /srv/ruflo.
fresh && printf 'C /usr\nC /usr/sbin\nA /usr/sbin/docker-init\nA /srv\nA /srv/ruflo\nA /twin\n' >"$CO/state/diff" && run $P
want_rc v10-docker-init-fails 1 && row v10-docker-init-reason "$(summary | grep -q '^VERDICT V-10-diff FAIL .*/usr/sbin/docker-init' && echo 0 || echo 1)" "reason"

# ---- checkout parses: commented line, wrong block, outside prefix -> 4 ---------------
sub() { sed "$2" "$R1/$1" >"$R1/$1.new" && mv "$R1/$1.new" "$R1/$1"; } # file sed-expr
m_xdg_comment() { R1=$1 && sub docker-compose.yml 's|^      - XDG_CONFIG_HOME=|      # - XDG_CONFIG_HOME=|'; }
m_xdg_block() { R1=$1 && sub docker-compose.yml 's|^  ruflo:$|  ruflo-renamed:|'; }
m_xdg_prefix() { R1=$1 && sub docker-compose.yml 's|^      - XDG_CONFIG_HOME=.*|      - XDG_CONFIG_HOME=/tmp/ruflo|'; }
m_xdg_dotdot() { R1=$1 && sub docker-compose.yml 's|^      - XDG_CONFIG_HOME=.*|      - XDG_CONFIG_HOME=/srv/ruflo/../etc|'; }
m_tc_prefix() { R1=$1 && sub docker-compose.yml 's|^      - TRANSFORMERS_CACHE=.*|      - TRANSFORMERS_CACHE=/opt/elsewhere|'; }
m_df_comment() { R1=$1 && sub Dockerfile 's|^    && verify "config.json"|#    \&\& verify "config.json"|'; }
m_df_block() { R1=$1 && sub Dockerfile 's|digest verification passed|digest verification done|'; }
m_df_name() { R1=$1 && sub Dockerfile 's|verify "config.json"|verify "../config.json"|'; }
m_pin_twice() { printf 'RUFLO_CLI_PIN=3.84.0\nRUFLO_CLI_PIN=3.84.0\n' >"$1/scripts/mcp-ruflo-launcher.sh"; }
for m in m_xdg_comment m_xdg_block m_xdg_prefix m_xdg_dotdot m_tc_prefix m_df_comment m_df_block m_df_name m_pin_twice; do
  mk "$m" "$m" && run version $G
  want_rc "parse [$m]" 4
  row "parse-reason [$m]" "$(yes0 grep -Eq 'docker-compose.yml: |Dockerfile: |RUFLO_CLI_PIN= line' "$CO/err.txt")" "not refused by a parse rule"
  row "parse-zero-calls [$m]" "$([ "$(calls)" = 0 ] && echo 0 || echo 1)" "docker called before the parse refusal"
done
mk dirty && echo '# edit' >>"$CO/sh/repo/Dockerfile" && run version $G
want_rc binding-path-dirty 4 && row binding-path-reason "$(yes0 err_has 'binding path')" "stderr lacks 'binding path'"

echo "ruflo-twin rows: $PASSED passed, $FAILED failed"
[ "$FAILED" = 0 ]
