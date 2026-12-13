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
LIVE_LINE='readonly DOCKER_BIN=/usr/local/bin/docker'
export DOCKER_HOST=tcp://127.0.0.1:9 NODE_OPTIONS=--require=/nonexistent-preload.js

row() { # name ok(0|1) detail
  if [ "$2" = 0 ]; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1))
    echo "ROW FAIL $1: $3"
  fi
}
want_rc() { # name want
  local r=1
  [ "$RC" = "$2" ] && r=0
  row "$1" "$r" "exit $RC, want $2; stderr: $(tr '\n' ' ' <"$CO/err.txt" | cut -c1-300)"
}

# ---- stub docker ------------------------------------------------------------------
write_stub() { # dir state-dir
  cat >"$1" <<EOF
#!/bin/bash
S='$2'
EOF
  cat >>"$1" <<'EOF'
n=$(( $(cat "$S/n" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$S/n"
{ echo "CALL $n"; for a in "$@"; do printf 'A %s\n' "$a"; done; } >>"$S/log"
env >"$S/env.$n"
fx() { cat "$S/$1" 2>/dev/null; }
drop() { grep -vxF "$2" "$S/$1" >"$S/$1.tmp" 2>/dev/null; mv "$S/$1.tmp" "$S/$1"; }
case "$1" in
  context) echo default ;;
  version) echo 99.0.0-stub ;;
  create | run)
    id=$(printf '%064x' "$n"); echo "$id" >>"$S/issued"; echo "$id" >>"$S/containers"
    printf '%s\n' "$@" >"$S/c.$id"; echo "$id" ;;
  start)
    for id in "$@"; do :; done
    a=(); while IFS= read -r l; do a+=("$l"); done <"$S/c.$id"
    i=0; while [ "$i" -lt "${#a[@]}" ] && [ "${a[$i]}" != --entrypoint ]; do i=$((i + 1)); done
    case "${a[$((i + 1))]}" in
      cat) printf '{\n  "name": "@claude-flow/cli",\n  "version": "%s",\n  "type": "module"\n}\n' "$(fx "version.${a[$((i + 2))]#sha256:}")" ;;
      tar) case " ${a[*]} " in *" -tvzf "*) fx tarlist ;; esac ;;
    esac ;;
  inspect) echo "$(fx inspect_code || echo 0)" ;;
  exec)
    shift; while case "$1" in -e | -w) shift 2 ;; -i | -d) shift ;; *) false ;; esac; do :; done
    shift
    case " $* " in
      *" /twin/twin-harness.mjs "*) fx "h.$3"; exit "$(fx "hrc.$3" || echo 0)" ;;
      *" /twin/mcp-probe.mjs "*) echo "probe outcome=ok responses=2 canaries=0" ;;
      *" /twin/net-probe.mjs "*) touch "$S/loopback_done" ;;
      *" find "*) fx find ;;
    esac ;;
  cp) case "$2" in *:/twin/out) mkdir -p "$3" ;; esac ;;
  diff) fx diff || printf 'A /srv\nA /srv/ruflo\nA /twin\nA /twin/out\nA /twin/out/probe-main.json\n' ;;
  logs)
    echo "listening on any, link-type LINUX_SLL2" >&2
    if [ -e "$S/loopback_done" ]; then fx pk2 || printf 'p1\np2\n'; else fx pk1; fi ;;
  volume)
    case "$2" in
      create)
        for v in "$@"; do :; done; echo "$v" >>"$S/volumes"; echo "$v" ;;
      inspect)
        for v in "$@"; do :; done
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
  for f in twin-harness.mjs twin-judges.mjs twin-trace-hook.mjs mcp-probe.mjs fd-watch.mjs net-probe.mjs pin-bump-v1-plan.json \
    twin-negative-plan.json twin-rehearse-plan.json expected-added-tools-3.84.0.txt; do
    : >"$r/scripts/ruflo-acceptance/$f"
  done
  : >"$r/scripts/lib/ruflo-bridge-verdict.mjs" && : >"$r/scripts/lib/is-main-module.mjs"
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
  printf 'VERDICT V-13 PASS x\nVERDICT V-13-control PASS x\n' >"$S/h.contend"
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

# Every docker run/create: network none (or the netshoot sidecar's container:), --pull never,
# the run label, no host bind except rehearse's read-only archive, compose's cpus/memory on twins.
argv_violations() { # mode
  awk -v mode="$1" -v arch="$ARCH" -v cpus="$CPUS" -v mem="$MEM" '
    function check(  i, pull, lab, net, twin, c, m, side) {
      if (n == 0 || (a[1] != "run" && a[1] != "create")) return
      pull = lab = net = twin = c = m = side = 0
      for (i = 2; i <= n; i++) if (a[i] ~ /^nicolaka\/netshoot@sha256:/) side = 1
      for (i = 2; i < n; i++) {
        if (a[i] == "--pull" && a[i + 1] == "never") pull = 1
        if (a[i] == "--label" && a[i + 1] ~ /^app\.skillsmith\.ruflo-twin=[0-9a-f]+$/ && length(a[i + 1]) == 42) lab = 1
        if (a[i] == "--network" && (a[i + 1] == "none" || (side && a[i + 1] ~ /^container:[0-9a-f]+$/))) net = 1
        if (a[i] == "--entrypoint" && a[i + 1] == "sleep") twin = 1
        if (a[i] == "--cpus" && a[i + 1] == cpus) c = 1
        if (a[i] == "--memory" && a[i + 1] == mem) m = 1
        if (a[i] == "-v") {
          v = a[i + 1]
          if (v ~ /^\//) { if (!(mode == "rehearse" && v == arch ":/twin-archive.tgz:ro")) print "host bind " v }
          else if (v !~ /^ruflo-twin-[0-9a-f]+-[a-z]+:\/srv\/ruflo$/ || length(v) < 39) print "volume " v
        }
        if (a[i] ~ /^--(mount|privileged|cap-add|pid|ipc|userns|volumes-from|device)/) print "flag " a[i]
      }
      if (!pull) print "call " cn ": no --pull never"
      if (!lab) print "call " cn ": no run label"
      if (!net) print "call " cn ": no --network none"
      if (twin && !(c && m)) print "call " cn ": twin cpus/memory differ from compose"
    }
    /^CALL / { check(); n = 0; cn = $2; next }
    /^A / { a[++n] = substr($0, 3) }
    END { check() }
  ' "$CO/state/log"
}
# Each fixed output is produced once per twin: harness subcommand (+phase), probe --out, cp dest.
dup_outputs() {
  awk '
    function check(  i, k) {
      if (n == 0) return
      if (a[1] == "cp") k = "cp " a[n]
      for (i = 2; i < n; i++) {
        if (a[i] == "/twin/twin-harness.mjs") { k = a[1] " " a[i + 1]; if (a[i + 2] == "--phase") k = k a[i + 3] }
        if (a[i] == "--out") k = "probe " a[i + 1]
      }
      if (k != "" && seen[k]++) print "twice: " k
    }
    /^CALL / { check(); n = 0; next }
    /^A / { a[++n] = substr($0, 3) }
    END { check() }
  ' "$CO/state/log"
}
env_leaks() { grep -l -E '^(DOCKER_HOST|NODE_OPTIONS)=' "$CO"/state/env.* 2>/dev/null || true; }
# The exact /twin copy set (plan § Twin runner, amended to add twin-judges.mjs): one line per
# twin listing the basenames docker cp'd to /twin/<name>; every twin must get exactly this set.
COPY_SET=$(printf '%s\n' twin-harness.mjs twin-judges.mjs twin-trace-hook.mjs mcp-probe.mjs fd-watch.mjs \
  net-probe.mjs pin-bump-v1-plan.json twin-negative-plan.json twin-rehearse-plan.json \
  expected-added-tools-3.84.0.txt ruflo-bridge-verdict.mjs is-main-module.mjs | LC_ALL=C sort | tr '\n' ' ')
copy_sets() {
  awk 'function f() { if (c == "cp" && d ~ /:\/twin\/[^\/]+$/) { split(d, p, ":/twin/"); print p[1], p[2] } c = ""; k = 0 }
    /^CALL /{ f(); next } /^A /{ k++; if (k == 1) c = substr($0, 3); if (k == 3) d = substr($0, 3) } END { f() }' \
    "$CO/state/log" | LC_ALL=C sort | awk '$1 != id { if (id != "") print s; id = $1; s = "" } { s = s $2 " " } END { if (id != "") print s }'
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
  "rehearse $G --control-image $CTL --backup $CO/sh/backups/missing.tgz" "rehearse $G --control-image $CTL --backup /etc/hosts" \
  "version $G --bridge on" "version $G skillsmith-ruflo-1" "rehearse $G --control-image $CTL --backup skillsmith-ruflo-data.tgz"; do
  fresh
  run $args
  want_rc "grammar [$args]" 2
  row "grammar-zero-calls [$args]" "$([ "$(calls)" = 0 ] && echo 0 || echo 1)" "$(calls) stub calls"
done
fresh
mkdir -p "$TMP/outside" && echo a >"$TMP/outside/x.tgz" && ln -s "$ARCH" "$CO/sh/backups/link.tgz"
for b in "$TMP/outside/x.tgz" "$CO/sh/backups/link.tgz" "$CO/sh/backups"; do
  fresh && run rehearse $G --control-image "$CTL" --backup "$b"
  want_rc "archive-arg [$b]" 2 && row "archive-arg-zero-calls [$b]" "$([ "$(calls)" = 0 ] && echo 0 || echo 1)" "calls"
done
fresh && run noprivileged version $G
want_rc "not-privileged" 2 && row not-privileged-zero-calls "$([ "$(calls)" = 0 ] && echo 0 || echo 1)" "calls"
fresh && run probe $G --control-image "skillsmith-ruflo-1"
want_rc live-name-argv 2

# ---- versions: exit 2 before any volume exists ------------------------------------
fresh && echo 3.83.0 >"$CO/state/version.${CAND#sha256:}" && run probe $G --control-image "$CTL"
want_rc version-image-mismatch 2 && row version-no-volume "$(called volume create)" "volume creates"
fresh && echo 3.84.0 >"$CO/state/version.${CTL#sha256:}" && run probe $G --control-image "$CTL"
want_rc version-control-mismatch 2 && row version-control-no-volume "$(called volume create)" "volume creates"
fresh && run contend $G --control
want_rc version-contend-control-needs-3.56.1 2

# ---- every mode: exit 0, argv confinement, outputs once, env scrubbed, cleanup ------
for m in "version" "probe --control-image $CTL" "natives" "offline" "embed --bridge on" "embed --bridge off" \
  "embed --bridge off --profile r6" "contend" "contend --control" "rehearse --control-image $CTL --backup $ARCH"; do
  fresh
  [ "$m" = "contend --control" ] && echo 3.56.1 >"$CO/state/version.${CAND#sha256:}"
  run ${m%% *} $G ${m#"${m%% *}"}
  want_rc "mode [$m]" 0
  v=$(argv_violations "${m%% *}")
  row "argv [$m]" "$([ -z "$v" ] && echo 0 || echo 1)" "$v"
  row "runs-checked [$m]" "$([ "$(called run)$(called create)" != 00 ] && echo 0 || echo 1)" "no run/create call seen"
  d=$(dup_outputs)
  row "outputs-once [$m]" "$([ -z "$d" ] && echo 0 || echo 1)" "$d"
  cs=$(copy_sets)
  bad=$(printf '%s\n' "$cs" | grep -vxF "$COPY_SET" | grep . || true)
  row "copy-set [$m]" "$([ -z "$bad" ] && { [ -n "$cs" ] || [ "$m" = version ]; } && echo 0 || echo 1)" "twin copy set differs: $bad"
  l=$(env_leaks)
  row "env-scrubbed [$m]" "$([ -z "$l" ] && echo 0 || echo 1)" "DOCKER_HOST/NODE_OPTIONS reached: $l"
  removed=$(awk '/^CALL /{ k = 0; next } /^A /{ k++; v[k] = substr($0, 3); if (k == 3 && v[1] == "rm" && v[2] == "-f") print v[3] }' "$CO/state/log" | sort)
  issued=$(sort "$CO/state/issued" 2>/dev/null)
  row "cleanup-exact [$m]" "$([ "$removed" = "$issued" ] && echo 0 || echo 1)" "rm -f set differs from issued IDs"
  row "summary [$m]" "$([ -n "$(summary)" ] && [ -z "$(summary | grep -Ev ' PASS |^COLLECTED ')" ] && echo 0 || echo 1)" "$(summary)"
done

# ---- cleanup: foreign labelled object untouched -> INVALID; leftover -> 4 -----------
fresh && printf '%064d\n' 0 | tr 0 f >"$CO/state/foreign_containers" && run probe $G --control-image "$CTL"
want_rc cleanup-foreign-invalid 3
FOREIGN=$(printf '%064d' 0 | tr 0 f)
row cleanup-foreign-listed "$(grep -q "^A ps\$" "$CO/state/log" && echo 0 || echo 1)" "cleanup never listed the label"
row cleanup-foreign-untouched "$(grep -q "^A $FOREIGN\$" "$CO/state/log" && echo 1 || echo 0)" "foreign ID was passed to docker"
row cleanup-foreign-row "$(grep -q '^VERDICT cleanup INVALID' "$CO/out.txt" && echo 0 || echo 1)" "no cleanup INVALID row"
fresh && touch "$CO/state/rm_keep" && run natives $G
want_rc cleanup-leftover 4

# ---- volume verification: each mismatch exits 4 ------------------------------------
for c in 'vol_options|{"device":"tmpfs","type":"tmpfs"}|has options' 'vol_driver|nfs|driver is' \
  'vol_label|<no value>|label is' 'vol_created|2000-01-01T00:00:00Z|is before the run start'; do
  key=${c%%|*} && rest=${c#*|} && why=${rest#*|}
  fresh && echo "${rest%%|*}" >"$CO/state/$key" && run natives $G
  want_rc "volume [$key]" 4
  row "volume-reason [$key]" "$(grep -q "$why" "$CO/err.txt" && echo 0 || echo 1)" "stderr lacks '$why'"
  row "volume-removed [$key]" "$([ "$(called volume rm)" -ge 1 ] && echo 0 || echo 1)" "volume not removed"
done

# ---- archive members: each refused type and name exits 4 before any volume -----------
R=$G' --control-image '$CTL' --backup '$ARCH
for t in 'lrwxrwxrwx root/root 0 2026-11-17 03:29 ./x -> /etc/passwd' 'hrw-r--r-- root/root 0 2026-11-17 03:29 ./y link to ./z' \
  'crw-r--r-- root/root 1,3 2026-11-17 03:29 ./c' 'brw-r--r-- root/root 8,0 2026-11-17 03:29 ./b' \
  'prw-r--r-- root/root 0 2026-11-17 03:29 ./p' 'srwxr-xr-x root/root 0 2026-11-17 03:29 ./s' \
  '-rw-r--r-- root/root 1 2026-11-17 03:29 /etc/x' '-rw-r--r-- root/root 1 2026-11-17 03:29 ./a/../../x'; do
  fresh && echo "$t" >>"$CO/state/tarlist" && run rehearse $R
  want_rc "tar [${t%% *} ${t##* }]" 4
  row "tar-reason [${t%% *}]" "$(grep -q 'archive refused' "$CO/err.txt" && echo 0 || echo 1)" "not refused by the member check"
  row "tar-no-volume [${t%% *}]" "$(called volume create)" "volume created before the refusal"
done
fresh && echo /srv/ruflo/odd >"$CO/state/find" && run rehearse $R
want_rc restored-non-regular 4

# ---- verdict -> exit code; a not-run row is INVALID ----------------------------------
P="probe $G --control-image $CTL"
for c in "1 V-1 FAIL" "3 V-1 INVALID" "3 V-1 MAYBE" "0 V-1 PASS"; do
  set -- $c
  fresh && sed -i.bak "s/^VERDICT V-1 PASS x\$/VERDICT V-1 $3 x/" "$CO/state/h.compare" && run $P
  want_rc "verdict [$3]" "$1"
done
fresh && sed -i.bak 's/^VERDICT V-2 PASS x$/VERDICT V-2 FAIL x/; s/^VERDICT V-1 PASS x$/VERDICT V-1 INVALID x/' "$CO/state/h.compare" && run $P
want_rc verdict-fail-and-invalid 1
fresh && sed -i.bak '/^VERDICT V-2 /d' "$CO/state/h.compare" && run $P
want_rc verdict-not-run 3
row verdict-not-run-row "$(summary | grep -qx 'VERDICT V-2 INVALID not-run' && echo 0 || echo 1)" "$(summary | tr '\n' ';')"
fresh && echo 'C /root/.config/ruflo' >"$CO/state/diff" && run $P
want_rc v10-diff-outside 1

# ---- checkout parses: commented line, wrong block, outside prefix -> 4 ---------------
sub() { # file sed-expr: edit a checkout file in place
  sed "$2" "$R1/$1" >"$R1/$1.new" && mv "$R1/$1.new" "$R1/$1"
}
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
  mk "$m" "$m"
  run version $G
  want_rc "parse [$m]" 4
  row "parse-reason [$m]" "$(grep -Eq 'docker-compose.yml: |Dockerfile: |RUFLO_CLI_PIN= line' "$CO/err.txt" && echo 0 || echo 1)" "not refused by a parse rule"
  row "parse-zero-calls [$m]" "$([ "$(calls)" = 0 ] && echo 0 || echo 1)" "docker called before the parse refusal"
done
mk dirty && echo '# edit' >>"$CO/sh/repo/Dockerfile"
run version $G
want_rc binding-path-dirty 4
row binding-path-reason "$(grep -q 'binding path' "$CO/err.txt" && echo 0 || echo 1)" "stderr lacks 'binding path'"

echo "ruflo-twin rows: $PASSED passed, $FAILED failed"
[ "$FAILED" = 0 ]
