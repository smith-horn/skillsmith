#!/bin/bash
# scripts/ruflo-twin.sh -- SMI-7320 twin runner (plan § Twin runner).
#
# Runs the step-5 and step-7.1b V rows against a candidate ruflo image in
# throwaway, network-less "twin" containers on scratch volumes. It builds the
# docker argv itself, so nothing on the host spells the CLI path in a command
# line (the SMI-7338 host guard denies that). It never runs node on the host
# and never names the live service or its volume (argv naming either exits 2).
#   /bin/bash -p <checkout>/scripts/ruflo-twin.sh <mode> --image sha256:<64hex> [options]
#   mode := version | probe --control-image ID | natives | offline
#         | embed --bridge on|off [--profile r6] | contend [--control]
#         | rehearse --control-image ID --backup <ARCHIVE.tgz>
# Exit: 0 every row PASS; 1 any FAIL; 3 any INVALID and no FAIL; 2 usage (no
# docker call made; a version mismatch exits 2 before any volume exists);
# 4 infrastructure (parse, volume verification, leftover after cleanup, dirty
# binding path). A row that did not run is INVALID, never PASS.
# Confinement is hard-coded: there is no environment override and no test
# seam. scripts/tests/ruflo-twin-stub-rows.sh tests a generated copy whose one
# DOCKER_BIN line points at a stub.

case "$-" in *p*) ;; *) echo "ruflo-twin: run as /bin/bash -p (privileged mode not set)" >&2; exit 2 ;; esac
set -euo pipefail
set -f
umask 077
set -o noclobber
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
hash -r
unset DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG DOCKER_CERT_PATH DOCKER_TLS_VERIFY BASH_ENV ENV CDPATH NODE_OPTIONS
readonly DOCKER_BIN=/usr/local/bin/docker

readonly LABEL_KEY=app.skillsmith.ruflo-twin
readonly CONTROL_VERSION=3.56.1
readonly CLI=/opt/ruflo-seed/node_modules/@claude-flow/cli/bin/cli.js
readonly CLI_PKG=/opt/ruflo-seed/node_modules/@claude-flow/cli/package.json
readonly NETSHOOT=nicolaka/netshoot@sha256:7f08c4aff13ff61a35d30e30c5c1ea8396eac6ab4ce19fd02d5a4b3b5d0d09a2
readonly MODEL_NAMES='onnx/model.onnx config.json tokenizer.json tokenizer_config.json'
readonly ID_RE='^sha256:[0-9a-f]{64}$'
readonly CID_RE='^[0-9a-f]{64}$'
readonly TS_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'
# Copied into every twin at /twin/<basename>: the exact set.
readonly TWIN_FILES='scripts/ruflo-acceptance/twin-harness.mjs scripts/ruflo-acceptance/twin-judges.mjs scripts/ruflo-acceptance/twin-trace-hook.mjs
scripts/ruflo-acceptance/mcp-probe.mjs scripts/ruflo-acceptance/fd-watch.mjs scripts/ruflo-acceptance/net-probe.mjs
scripts/ruflo-acceptance/pin-bump-v1-plan.json scripts/ruflo-acceptance/twin-negative-plan.json
scripts/ruflo-acceptance/twin-rehearse-plan.json scripts/ruflo-acceptance/expected-added-tools-3.84.0.txt
scripts/lib/ruflo-bridge-verdict.mjs scripts/lib/is-main-module.mjs'
readonly RUNNER_FILES="scripts/ruflo-twin.sh $TWIN_FILES scripts/tests/ruflo-twin-stub-rows.sh scripts/tests/ruflo-twin.test.ts"
readonly BINDING_PATHS='Dockerfile scripts/ruflo-seed :(exclude)scripts/ruflo-seed/SEED-MANIFEST.sha256
scripts/ruflo-service-entrypoint.sh docker-compose.yml scripts/mcp-ruflo-launcher.sh scripts/ruflo-launch-guard.mjs
scripts/ruflo-service-up.sh scripts/ruflo-service-up.helpers.sh'

FINAL_RC='' DOCKER_USED=0 RUNID=''
CONTAINERS=() && VOLUMES=()
die() { echo "ruflo-twin: $2" >&2; FINAL_RC=$1; exit "$1"; }
dk(){ "$DOCKER_BIN" "$@"; }

# ---- arguments (exit 2, no docker call) -------------------------------------
[ $# -ge 1 ] || die 2 "usage: ruflo-twin.sh <mode> --image sha256:<64hex> [options]"
for a in "$@"; do
  case "$a" in *skillsmith-ruflo-1* | *skillsmith-ruflo-data*) die 2 "argv names the live service or volume" ;; esac
done
ARGV="$*"
MODE=$1
shift
IMAGE='' CONTROL_IMAGE='' BACKUP='' BRIDGE='' PROFILE='' CONTROL_FLAG=''
unset1() { [ -z "$1" ] || die 2 "$2 given twice"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --control) unset1 "$CONTROL_FLAG" --control && CONTROL_FLAG=1 && shift && continue ;;
    --image | --control-image | --backup | --bridge | --profile) [ $# -ge 2 ] && [ -n "$2" ] || die 2 "$1 needs a value" ;;
    *) die 2 "unknown argument: $1" ;;
  esac
  case "$1" in
    --image) unset1 "$IMAGE" "$1" && IMAGE=$2 ;;
    --control-image) unset1 "$CONTROL_IMAGE" "$1" && CONTROL_IMAGE=$2 ;;
    --backup) unset1 "$BACKUP" "$1" && BACKUP=$2 ;;
    --bridge) unset1 "$BRIDGE" "$1" && BRIDGE=$2 ;;
    --profile) unset1 "$PROFILE" "$1" && PROFILE=$2 ;;
  esac
  shift 2
done
[[ $IMAGE =~ $ID_RE ]] || die 2 "--image must be sha256:<64 lowercase hex>"
allow() { # the options this mode accepts; any other option given is a usage error
  case " $* " in *" ctl "*) ;; *) [ -z "$CONTROL_IMAGE" ] || die 2 "--control-image not valid for $MODE" ;; esac
  case " $* " in *" backup "*) ;; *) [ -z "$BACKUP" ] || die 2 "--backup not valid for $MODE" ;; esac
  case " $* " in *" bridge "*) ;; *) [ -z "$BRIDGE" ] || die 2 "--bridge not valid for $MODE" ;; esac
  case " $* " in *" profile "*) ;; *) [ -z "$PROFILE" ] || die 2 "--profile not valid for $MODE" ;; esac
  case " $* " in *" control "*) ;; *) [ -z "$CONTROL_FLAG" ] || die 2 "--control not valid for $MODE" ;; esac
}
case "$MODE" in
  version | natives | offline) allow ;;
  probe) allow ctl ;;
  embed)
    allow bridge profile
    case "$BRIDGE" in on | off) ;; *) die 2 "embed needs --bridge on|off" ;; esac
    case "$PROFILE" in '') ;; r6) [ "$BRIDGE" = off ] || die 2 "--profile r6 needs --bridge off" ;; *) die 2 "unknown profile" ;; esac
    ;;
  contend) allow control ;;
  rehearse)
    allow ctl backup
    [ -n "$BACKUP" ] || die 2 "rehearse needs --backup"
    ;;
  *) die 2 "unknown mode: $MODE" ;;
esac
case "$MODE" in probe | rehearse) [[ $CONTROL_IMAGE =~ $ID_RE ]] || die 2 "--control-image must be sha256:<64hex>" ;; esac

SELF_DIR=$(cd -P "$(dirname "$0")" && pwd -P)
CHECKOUT=$(cd -P "$SELF_DIR/.." && pwd -P)
GCD=$(git -C "$CHECKOUT" rev-parse --path-format=absolute --git-common-dir) || die 4 "not in a git checkout"
SH=$(cd -P "$GCD/../.." && pwd -P)
ARCHIVE=''
if [ -n "$BACKUP" ]; then
  case "$BACKUP" in *.tgz) ;; *) die 2 "--backup must end .tgz" ;; esac
  case "$BACKUP" in *:* | *,*) die 2 "--backup path must not contain ':' or ','" ;; esac
  [ ! -L "$BACKUP" ] && [ -f "$BACKUP" ] || die 2 "--backup must be a regular file, not a symlink"
  ARCHIVE="$(cd -P "$(dirname "$BACKUP")" && pwd -P)/$(basename "$BACKUP")"
  [ ! -L "$ARCHIVE" ] && [ -f "$ARCHIVE" ] || die 2 "--backup does not resolve to a regular file"
  case "$ARCHIVE" in "$SH/"*) ;; *) die 2 "--backup must lie under $SH/" ;; esac
fi

# ---- checkout parses (exit 4, still no docker call) ---------------------------
HEAD_SHA=$(git -C "$CHECKOUT" rev-parse HEAD) || die 4 "cannot read HEAD"
pins=$(grep -c '^RUFLO_CLI_PIN=' "$CHECKOUT/scripts/mcp-ruflo-launcher.sh") || true
[ "$pins" = 1 ] || die 4 "expected exactly one RUFLO_CLI_PIN= line, found ${pins:-0}"
PIN=$(sed -n 's/^RUFLO_CLI_PIN=//p' "$CHECKOUT/scripts/mcp-ruflo-launcher.sh")
[[ $PIN =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die 4 "RUFLO_CLI_PIN is not a version: $PIN"
# shellcheck disable=SC2086 # BINDING_PATHS is a fixed whitespace-separated pathspec list
dirty=$(git -C "$CHECKOUT" status --porcelain --untracked-files=all -- $BINDING_PATHS) || die 4 "git status failed"
[ -z "$dirty" ] || die 4 "binding path modified or untracked: $dirty"

compose_env() { # print the KEY=value items of services.ruflo.environment (plan § Twin runner)
  awk '
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    { match($0, /^ */); ind = RLENGTH }
    ind == 0 { top = $0; svc = ""; inenv = 0; next }
    ind <= 2 { svc = (ind == 2 && top ~ /^services:[[:space:]]*$/) ? $0 : ""; inenv = 0; next }
    ind <= 4 { inenv = (ind == 4 && svc ~ /^  ruflo:[[:space:]]*$/ && $0 ~ /^    environment:[[:space:]]*$/); next }
    inenv && /^      - [A-Za-z_][A-Za-z0-9_]*=/ { print substr($0, 9) }
  ' "$CHECKOUT/docker-compose.yml"
}
compose_value() { # key prefix-regex -> sets CV
  local vals n
  vals=$(compose_env | sed -n "s/^$1=//p")
  n=$(printf '%s' "$vals" | grep -c '' || true)
  [ "$n" = 1 ] || die 4 "docker-compose.yml: expected one $1 in services.ruflo.environment, found $n"
  case "$vals" in *'$'* | *..*) die 4 "docker-compose.yml: $1 contains \$ or .." ;; esac
  [[ $vals =~ ^[A-Za-z0-9/._@-]+$ ]] || die 4 "docker-compose.yml: $1 has unexpected characters"
  [[ $vals =~ $2 ]] || die 4 "docker-compose.yml: $1=$vals is outside its prefix"
  CV=$vals
}
compose_value XDG_CONFIG_HOME '^/srv/ruflo(/|$)'
XDG=$CV
compose_value TRANSFORMERS_CACHE '^/opt/ruflo-seed(/|$)'
TCACHE=$CV

dockerfile_digests() { # print "name hex" for each verify segment of the one marker RUN
  awk '
    function done_inst() { if (isrun && inst ~ /digest verification passed/) { n++; found = inst } inst = ""; isrun = 0 }
    {
      line = $0; comment = (line ~ /^[[:space:]]*#/)
      if (!cont) { if (comment || line ~ /^[[:space:]]*$/) next; isrun = (line ~ /^[[:space:]]*RUN([[:space:]]|$)/) }
      if (comment) next
      inst = inst line "\n"; cont = (line ~ /\\[[:space:]]*$/)
      if (!cont) done_inst()
    }
    END {
      if (cont) done_inst()
      if (n != 1) { print "ERR marker-count " n; exit }
      m = split(found, ls, "\n")
      for (i = 1; i <= m; i++) {
        s = ls[i]
        while ((p = index(s, "&& verify \"")) > 0) {
          s = substr(s, p + 11); q = index(s, "\""); name = substr(s, 1, q - 1)
          rest = substr(s, q + 1); sub(/^ +/, "", rest); hex = rest; sub(/[^0-9a-f].*$/, "", hex)
          print name, hex; s = rest
        }
      }
    }
  ' "$CHECKOUT/Dockerfile"
}
DIGESTS=$(dockerfile_digests)
DIGEST_ARGS=()
[ "$(printf '%s\n' "$DIGESTS" | grep -c '')" = 4 ] || die 4 "Dockerfile: need exactly four verify segments in the marker RUN: $DIGESTS"
for nm in $MODEL_NAMES; do
  hex=$(printf '%s\n' "$DIGESTS" | awk -v n="$nm" '$1 == n { print $2 }')
  [ "$(printf '%s\n' "$DIGESTS" | awk -v n="$nm" '$1 == n' | grep -c '')" = 1 ] || die 4 "Dockerfile: $nm must appear once"
  [[ $hex =~ ^[0-9a-f]{64}$ ]] || die 4 "Dockerfile: bad digest for $nm"
  DIGEST_ARGS+=(--digest "$nm=$hex")
done

# ---- run directory, record, cleanup ------------------------------------------
RUNID=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
[[ $RUNID =~ ^[0-9a-f]{16}$ ]] || die 4 "cannot make RUNID"
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
mkdir -p "$SH/ruflo-twin-runs"
chmod 0700 "$SH/ruflo-twin-runs"
OUT="$SH/ruflo-twin-runs/run-$(date -u +%Y%m%dT%H%M%SZ)-$RUNID"
mkdir -m 0700 "$OUT"
VERDICTS="$OUT/verdicts.txt"
: >"$VERDICTS"

in_list() { # needle items...
  local n=$1 x
  shift
  for x in "$@"; do [ "$x" = "$n" ] && return 0; done
  return 1
}
cleanup() {
  local final=${FINAL_RC:-4} leftover=0 foreign=0 id list
  trap - EXIT
  set +e
  for id in ${CONTAINERS[@]+"${CONTAINERS[@]}"}; do dk rm -f "$id" >/dev/null 2>&1; done
  for id in ${VOLUMES[@]+"${VOLUMES[@]}"}; do dk volume rm "$id" >/dev/null 2>&1; done
  if [ "$DOCKER_USED" = 1 ]; then
    if list=$(dk ps -a --no-trunc --filter "label=$LABEL_KEY=$RUNID" --format '{{.ID}}'); then
      for id in $list; do
        if in_list "$id" ${CONTAINERS[@]+"${CONTAINERS[@]}"}; then leftover=1; else foreign=1; fi
      done
    else leftover=1; fi
    if list=$(dk volume ls --filter "label=$LABEL_KEY=$RUNID" --format '{{.Name}}'); then
      for id in $list; do
        if in_list "$id" ${VOLUMES[@]+"${VOLUMES[@]}"}; then leftover=1; else foreign=1; fi
      done
    else leftover=1; fi
  fi
  if [ "$foreign" = 1 ]; then
    echo "VERDICT cleanup INVALID a labelled object this run did not create was left untouched"
    [ "$final" = 0 ] && final=3
  fi
  [ "$leftover" = 1 ] && echo "ruflo-twin: an object this run created still exists after cleanup" >&2 && final=4
  echo "exit=$final" >>"$OUT/RUN.txt"
  exit "$final"
}
trap cleanup EXIT
trap 'FINAL_RC=4; exit 4' INT TERM HUP
DOCKER_USED=1 # from here on cleanup lists the label, even when a docker call itself failed

{
  echo "runid=$RUNID"
  echo "started=$START"
  echo "argv=$ARGV"
  echo "head=$HEAD_SHA"
  echo "pin=$PIN"
  echo "xdg=$XDG"
  echo "transformers_cache=$TCACHE"
  for f in $RUNNER_FILES; do echo "blob $(git -C "$CHECKOUT" hash-object "$f") $f"; done
} >"$OUT/RUN.txt"
echo "docker_context=$(dk context show)" >>"$OUT/RUN.txt"
echo "docker_server=$(dk version --format '{{.Server.Version}}')" >>"$OUT/RUN.txt"

track_cid() { # id
  [[ $1 =~ $CID_RE ]] || die 4 "docker did not print a container ID: $1"
  CONTAINERS+=("$1")
}
exited_ok() { # id: a create+start -a helper container must have exited 0
  local code
  code=$(dk inspect --format '{{.State.ExitCode}}' "$1")
  [ "$code" = 0 ] || die 4 "helper container $1 exited $code"
}
read_version() { # image expected -> exit 2 on mismatch
  local id out v
  id=$(dk create --pull never --network none --label "$LABEL_KEY=$RUNID" --entrypoint cat "$1" "$CLI_PKG")
  track_cid "$id"
  out=$(dk start -a "$id")
  exited_ok "$id"
  v=$(printf '%s\n' "$out" | sed -n 's/^  "version": "\([^"]*\)",\{0,1\}$/\1/p')
  [ "$(printf '%s' "$v" | grep -c '')" = 1 ] || die 4 "cannot read the CLI version of $1"
  echo "version $1 $v" >>"$OUT/RUN.txt"
  [ "$v" = "$2" ] || die 2 "$1 reports @claude-flow/cli $v, expected $2"
}
make_volume() { # role
  local v="ruflo-twin-$RUNID-$1" got insp drv opts lbl created
  got=$(dk volume create --driver local --label "$LABEL_KEY=$RUNID" "$v")
  VOLUMES+=("$v")
  [ "$got" = "$v" ] || die 4 "volume create printed $got"
  insp=$(dk volume inspect --format "{{.Driver}}|{{json .Options}}|{{index .Labels \"$LABEL_KEY\"}}|{{.CreatedAt}}" "$v")
  IFS='|' read -r drv opts lbl created <<EOF
$insp
EOF
  [ "$drv" = local ] || die 4 "volume $v driver is $drv"
  [ "$opts" = null ] || die 4 "volume $v has options $opts"
  [ "$lbl" = "$RUNID" ] || die 4 "volume $v label is $lbl"
  [[ $created =~ $TS_RE ]] || die 4 "volume $v CreatedAt unparsable: $created"
  [[ $created < $START ]] && die 4 "volume $v CreatedAt $created is before the run start $START"
  return 0
}
start_twin() { # role image (volume must exist) -> TWIN
  local f env=(-e "XDG_CONFIG_HOME=$XDG" -e CLAUDE_FLOW_LOG_LEVEL=info -e CLAUDE_FLOW_MEMORY_BACKEND=sqlite)
  if [ "$PROFILE" = r6 ]; then env+=(-e HOME=/twin/out/r6-empty-home); else env+=(-e "TRANSFORMERS_CACHE=$TCACHE"); fi
  [ "$MODE" = embed ] && [ "$BRIDGE" = off ] && env+=(-e CLAUDE_FLOW_DISABLE_BRIDGE=1)
  TWIN=$(dk run -d --pull never --name "ruflo-twin-$RUNID-$1" --label "$LABEL_KEY=$RUNID" \
    --network none --init --cpus 2 --memory 2g \
    -v "ruflo-twin-$RUNID-$1:/srv/ruflo" -w /srv/ruflo "${env[@]}" \
    --entrypoint sleep "$2" infinity)
  track_cid "$TWIN"
  dk exec "$TWIN" mkdir -p /twin/out
  for f in $TWIN_FILES; do dk cp "$CHECKOUT/$f" "$TWIN:/twin/$(basename "$f")"; done
}
once() { # host output path: every fixed name is written exactly once
  [ ! -e "$1" ] || die 4 "output $1 would be written twice"
}
hx() { # stem harness-args... (runs in $TWIN)
  local stem=$1 rc=0
  shift
  once "$OUT/$stem.txt"
  dk exec "$TWIN" node /twin/twin-harness.mjs "$@" >"$OUT/$stem.txt" 2>"$OUT/$stem.err" || rc=$?
  echo "harness $stem rc=$rc" >>"$OUT/RUN.txt"
  grep -E '^(VERDICT|COLLECTED) ' "$OUT/$stem.txt" >>"$VERDICTS" || true
}
run_probe() { # stem plan [trace]  (runs the CLI under mcp-probe in $TWIN)
  local rc=0 pre=()
  [ "${3:-}" = trace ] && pre=(-e NODE_OPTIONS=--import=/twin/twin-trace-hook.mjs)
  once "$OUT/$1.txt"
  dk exec ${pre[@]+"${pre[@]}"} "$TWIN" node /twin/mcp-probe.mjs --out "/twin/out/$1.json" \
    --plan "/twin/$2" -- node "$CLI" mcp start >"$OUT/$1.txt" 2>&1 || rc=$?
  echo "probe $1 rc=$rc" >>"$OUT/RUN.txt"
}
collect() { # role
  once "$OUT/$1-out"
  dk cp "$TWIN:/twin/out" "$OUT/$1-out"
}
restore() { # role: extract the archive into that role's volume
  local id
  id=$(dk create --pull never --network none --label "$LABEL_KEY=$RUNID" \
    -v "$ARCHIVE:/twin-archive.tgz:ro" -v "ruflo-twin-$RUNID-$1:/srv/ruflo" --entrypoint tar "$IMAGE" \
    -xzf /twin-archive.tgz --no-same-owner --no-same-permissions -C /srv/ruflo)
  track_cid "$id"
  dk start -a "$id" >/dev/null
  exited_ok "$id"
}
check_tree() { # in $TWIN: the restored store holds only regular files and directories
  local odd
  odd=$(dk exec "$TWIN" find /srv/ruflo -xdev ! -type f ! -type d)
  [ -z "$odd" ] || die 4 "restored store holds non-regular entries: $odd"
}
check_archive_list() { # file: tar -tvzf output
  local bad
  bad=$(awk '
    { t = substr($1, 1, 1); name = $0; sub(/^[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ +[^ ]+ /, "", name) }
    t != "-" && t != "d" { print "type " t ": " $0; next }
    name ~ /^\// || name ~ /(^|\/)\.\.(\/|$)/ { print "name: " name }
  ' "$1")
  [ -s "$1" ] || die 4 "archive member list is empty"
  [ -z "$bad" ] || die 4 "archive refused: $bad"
}

# ---- modes -------------------------------------------------------------------
EXPECTED=''
if [ -n "$CONTROL_FLAG" ]; then read_version "$IMAGE" "$CONTROL_VERSION"; else read_version "$IMAGE" "$PIN"; fi
[ -z "$CONTROL_IMAGE" ] || read_version "$CONTROL_IMAGE" "$CONTROL_VERSION"

case "$MODE" in
  version)
    EXPECTED='version'
    echo "VERDICT version PASS $IMAGE reports $PIN" >>"$VERDICTS"
    ;;
  probe)
    EXPECTED='V-1 V-2 V-10-xdg V-10-diff V-2b-negative'
    make_volume cand
    start_twin cand "$IMAGE"
    CAND=$TWIN
    hx probe-xdg-before xdg --phase before
    run_probe probe-main pin-bump-v1-plan.json
    hx probe-xdg-after xdg --phase after
    once "$OUT/docker-diff.txt"
    dk diff "$CAND" >"$OUT/docker-diff.txt"
    run_probe probe-negative twin-negative-plan.json trace
    make_volume ctl
    start_twin ctl "$CONTROL_IMAGE"
    run_probe probe-control pin-bump-v1-plan.json
    collect ctl
    TWIN=$CAND
    dk cp "$OUT/ctl-out/probe-control.json" "$CAND:/twin/out/control-probe.json"
    hx probe-compare compare
    outside=$(awk '{ p = $2 } p != "/srv" && p != "/srv/ruflo" && p !~ /^\/srv\/ruflo\// && p != "/twin" && p !~ /^\/twin\// { print }' "$OUT/docker-diff.txt")
    if [ -n "$outside" ]; then
      echo "VERDICT V-10-diff FAIL writes outside /srv/ruflo: $(printf '%s' "$outside" | tr '\n' ';')" >>"$VERDICTS"
    else echo "VERDICT V-10-diff PASS no write outside /srv/ruflo and /twin" >>"$VERDICTS"; fi
    collect cand
    ;;
  natives)
    EXPECTED='V-3-census V-3-imports V-3-rvf'
    make_volume cand
    start_twin cand "$IMAGE"
    hx natives natives
    collect cand
    ;;
  offline)
    EXPECTED='V-12 V-12-modules'
    make_volume cand
    start_twin cand "$IMAGE"
    SIDE=$(dk run -d --pull never --label "$LABEL_KEY=$RUNID" --network "container:$TWIN" "$NETSHOOT" tcpdump -i any -nn -l)
    track_cid "$SIDE"
    ready=0
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      log=$(dk logs "$SIDE" 2>&1 >/dev/null) || true
      case "$log" in *"listening on"*) ready=1 && break ;; esac
      sleep 0.5
    done
    [ "$ready" = 1 ] || die 4 "tcpdump sidecar never reported listening"
    run_probe offline-probe pin-bump-v1-plan.json trace
    sleep 1
    log=$(dk logs "$SIDE" 2>/dev/null) # a failed read exits 4; it never reads as zero packets
    n1=$(printf '%s\n' "$log" | grep -c . || true)
    once "$OUT/loopback.txt"
    dk exec "$TWIN" node /twin/net-probe.mjs --host localhost --ip 127.0.0.1 --port 9 >"$OUT/loopback.txt" || true
    sleep 1
    log=$(dk logs "$SIDE" 2>/dev/null)
    n2=$(printf '%s\n' "$log" | grep -c . || true)
    printf '%s\n' "$log" >"$OUT/tcpdump.txt"
    hx offline offline --session-packets "$n1" --control-packets "$((n2 - n1))"
    collect cand
    ;;
  embed)
    if [ "$PROFILE" = r6 ]; then EXPECTED='V-2b-negative R-6'; elif [ "$BRIDGE" = on ]; then
      EXPECTED='V-2b-negative V-2b-a'
    else EXPECTED='V-2b-negative V-2b-b'; fi
    make_volume emb
    start_twin emb "$IMAGE"
    [ "$PROFILE" = r6 ] && dk exec "$TWIN" mkdir -p /twin/out/r6-empty-home
    run_probe embed-negative twin-negative-plan.json trace
    run_probe embed-run twin-rehearse-plan.json trace
    prof=()
    [ "$PROFILE" = r6 ] && prof=(--profile r6)
    hx embed embed --bridge "$BRIDGE" ${prof[@]+"${prof[@]}"} --root "$TCACHE" "${DIGEST_ARGS[@]}"
    collect emb
    ;;
  contend)
    if [ -n "$CONTROL_FLAG" ]; then
      EXPECTED='V-13-control'
      cargs=(--target /srv/ruflo/ruvector.db --control)
    else
      EXPECTED='V-13'
      cargs=(--target /srv/ruflo/.swarm/agentdb-memory.db.ruvector)
    fi
    make_volume cont
    start_twin cont "$IMAGE"
    hx contend contend "${cargs[@]}"
    collect cont
    ;;
  rehearse)
    EXPECTED='5c V-11-gen V-11a V-11b V-11c'
    lid=$(dk create --pull never --network none --label "$LABEL_KEY=$RUNID" \
      -v "$ARCHIVE:/twin-archive.tgz:ro" --entrypoint tar "$IMAGE" -tvzf /twin-archive.tgz)
    track_cid "$lid"
    once "$OUT/archive-list.txt"
    dk start -a "$lid" >"$OUT/archive-list.txt"
    exited_ok "$lid"
    check_archive_list "$OUT/archive-list.txt"
    make_volume ctl
    make_volume cand
    restore ctl
    restore cand
    start_twin cand "$IMAGE"
    CAND=$TWIN
    check_tree
    hx rehearse-store-before store --phase before
    start_twin ctl "$CONTROL_IMAGE"
    check_tree
    run_probe rehearse-control twin-rehearse-plan.json
    collect ctl
    TWIN=$CAND
    dk cp "$OUT/ctl-out/rehearse-control.json" "$CAND:/twin/out/control-rehearse.json"
    run_probe rehearse-cand twin-rehearse-plan.json
    hx rehearse-store-after store --phase after
    hx rehearse rehearse
    collect cand
    ;;
esac

# ---- verdicts ------------------------------------------------------------------
fail=0
invalid=0
vre='^VERDICT [A-Za-z0-9-]+ (PASS|FAIL|INVALID) [^ ]'
cre='^COLLECTED [A-Za-z0-9-]+'
for row in $EXPECTED; do
  lines=$(grep -E "^(VERDICT|COLLECTED) $row( |\$)" "$VERDICTS" || true)
  n=$(printf '%s' "$lines" | grep -c '' || true)
  status=INVALID
  if [ "$n" = 0 ]; then
    lines="VERDICT $row INVALID not-run"
  elif [ "$n" != 1 ]; then
    lines="VERDICT $row INVALID duplicate-rows"
  elif [[ $lines =~ $vre ]]; then
    status=${BASH_REMATCH[1]}
  elif [[ $lines =~ $cre ]]; then
    status=COLLECTED
  else
    lines="VERDICT $row INVALID malformed-row"
  fi
  echo "$lines"
  echo "$lines" >>"$OUT/SUMMARY.txt"
  case "$status" in FAIL) fail=1 ;; INVALID) invalid=1 ;; esac
done
if [ "$fail" = 1 ]; then FINAL_RC=1; elif [ "$invalid" = 1 ]; then FINAL_RC=3; else FINAL_RC=0; fi
echo "ruflo-twin: outputs in $OUT"
exit "$FINAL_RC"
