#!/bin/sh
# SMI-6636 Wave 1a: two-session race tests for the owner protocol (20261219000000), design §6.5.
#
# The design's four pairs, each in BOTH commit orders, plus H1 and H2:
#   p1a transfer to X, then remove X        -> X is owner; the removal is refused (owner)
#   p1b remove X, then transfer to X        -> X is gone; the transfer is refused (not a member)
#   p2a transfer to X, then transfer to Y   -> Y owner, X and O admins, exactly one owner
#   p2b transfer to Y, then transfer to X   -> X owner
#   p3a accept X (first -> owner), archive  -> X owner, company archived after the promotion
#   p3b archive, then accept X              -> acceptance refused 'company archived'; no member
#   p4a accept X, then accept Y             -> exactly one owner (X); Y has the invitation role
#   p4b accept Y, then accept X             -> exactly one owner (Y)
#   h1  A deletes X under the team lock; B's remove_team_member(X) read X before -> B refused
#       'member not found' (P0002), and no removal audit row or purge row is written for X (H1)
#   h2  A holds the team row 5s; B's remove_team_member -> 55P03 lock timeout after 2s; Y stays (H2)
#   p5a/p5b/p5c  A runs one owner-protocol path (transfer / first acceptance / removal) and holds; B
#       inserts an unrelated invitation for the same team -> B does NOT wait: each path locks the team
#       FOR NO KEY UPDATE (I-14), which does not block the FK's FOR KEY SHARE. One pair per path, so
#       each of the three lock sites is pinned (confirmation round, 2026-12-17). Success here is B
#       finishing while A still holds.
#
# Method (as in 20261218000000_organizations_wave1a_rpcs_race.test.sh): A runs its statement in an
# open transaction and sleeps; the runner waits until A is in pg_sleep, starts B, and requires
# Postgres to show B blocked with A in pg_blocking_pids(B) AND B holding a granted tuple lock on the
# table whose row lock the pair exists to test (teams, or organization_companies for p3). A row-lock
# waiter takes the tuple lock on the contended row's table, then waits on the holder's transaction,
# so the tuple lock names the table. B finishing while A still sleeps means B did not wait: FAIL
# (except h2, whose B is supposed to give up while A holds).
#
# Runner (local db-only stack after `supabase db reset --no-seed`):
#   sh supabase/tests/migrations/20261219000000_organizations_wave1a_owner_protocol_race.test.sh [container]
# Exit 0 = PASS (all). 1 = FAIL. 2 = NOT VERIFIED. Fixtures are committed and swept on exit.

set -u
C="${1:-supabase_db_app}"
TMP="$(mktemp -d)"
A_PID=""
B_PID=""
B_BEFORE_A=0
FAILED=0
UNVERIFIED=0

psql_as() {  # $1 = application_name; remaining args go to psql
  app="$1"
  shift
  docker exec -i -e PGAPPNAME="$app" "$C" psql -X -q -t -A -U postgres -d postgres "$@"
}

TAG="$(psql_as rop_setup -c "SELECT substr(replace(gen_random_uuid()::text, '-', ''), 1, 16)")"
case "$TAG" in
  [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) ;;
  *) echo "NOT VERIFIED: no fixture tag: $TAG"; exit 2 ;;
esac
APP_A="rop_a_$TAG"
APP_B="rop_b_$TAG"
FIXTURE_ORG="o.name = 'Race OP Org' AND o.slug ~ '^rop-[0-9a-f]{16}-[a-z0-9]{2,3}$'"
FIXTURE_USER="email ~ '^rop-[0-9a-f]{16}-[a-z0-9]{2,3}-[oxy]@example\\.test$'"

sweep_sql() {  # $1 = extra predicate on organizations (o); $2 = predicate on auth.users
  cat <<SQL
BEGIN;
CREATE TEMP TABLE sweep_orgs ON COMMIT DROP AS
  SELECT o.id FROM public.organizations o WHERE $FIXTURE_ORG AND $1;
CREATE TEMP TABLE sweep_users ON COMMIT DROP AS
  SELECT id FROM auth.users WHERE $FIXTURE_USER AND $2;
UPDATE public.organizations SET status = 'ended' WHERE id IN (SELECT id FROM sweep_orgs);
DELETE FROM public.team_member_inventory_purge_schedule WHERE user_id IN (SELECT id FROM sweep_users);
DELETE FROM public.organization_audit_events WHERE org_id IN (SELECT id FROM sweep_orgs);
DELETE FROM public.organization_companies WHERE org_id IN (SELECT id FROM sweep_orgs);
DELETE FROM public.teams WHERE provisioned_by_org_id IN (SELECT id FROM sweep_orgs);
DELETE FROM public.organization_agreements WHERE org_id IN (SELECT id FROM sweep_orgs);
DELETE FROM public.organization_members WHERE org_id IN (SELECT id FROM sweep_orgs);
DELETE FROM public.organizations WHERE id IN (SELECT id FROM sweep_orgs);
DELETE FROM auth.users WHERE id IN (SELECT id FROM sweep_users);
COMMIT;
SQL
}

# shellcheck disable=SC2329 # invoked by the trap below
cleanup() {
  trap - EXIT INT TERM
  [ -n "$A_PID" ] && kill "$A_PID" 2>/dev/null
  [ -n "$B_PID" ] && kill "$B_PID" 2>/dev/null
  psql_as rop_cleanup -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE application_name IN ('$APP_A', '$APP_B') AND pid <> pg_backend_pid()" >/dev/null 2>&1
  psql_as rop_cleanup -v ON_ERROR_STOP=1 >/dev/null 2>"$TMP/cleanup.err" <<SQL || {
$(sweep_sql "o.slug LIKE 'rop-$TAG-%'" "email LIKE 'rop-$TAG-%'")
SQL
    echo "WARNING: fixture cleanup for rop-$TAG failed; nothing was half-removed:" >&2
    cat "$TMP/cleanup.err" >&2
  }
  rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

psql_as rop_sweep -v ON_ERROR_STOP=1 >/dev/null 2>&1 <<SQL
$(sweep_sql "o.created_at < now() - interval '15 minutes'" "created_at < now() - interval '15 minutes'")
SQL

# setup SCEN KIND: an org with owner O, an agreement, one company (team T, no owner). KIND 'members'
# adds O as team owner and X, Y as members; KIND 'invites' adds pending invitations for X and Y.
# Writes "TEAM O X Y XMEM YMEM XTOK YTOK" to $TMP/SCEN.fx.
setup() {
  s="rop-$TAG-$1"
  out="$(psql_as rop_setup -v ON_ERROR_STOP=1 2>&1 <<SQL
BEGIN;
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data)
SELECT gen_random_uuid(), '$s-' || r || '@example.test', 'authenticated', 'authenticated', '{}', '{}'
  FROM unnest(ARRAY['o', 'x', 'y']) AS r;
INSERT INTO public.organizations (name, slug) VALUES ('Race OP Org', '$s');
INSERT INTO public.organization_members (org_id, user_id, role)
SELECT o.id, u.id, 'org_owner' FROM public.organizations o, auth.users u
 WHERE o.slug = '$s' AND u.email = '$s-o@example.test';
INSERT INTO public.organization_agreements (org_id, tier) SELECT id, 'enterprise' FROM public.organizations WHERE slug = '$s';
INSERT INTO public.teams (name, provisioned_by_org_id) SELECT 'Race OP Co $1', id FROM public.organizations WHERE slug = '$s';
INSERT INTO public.organization_companies (org_id, team_id, external_company_id)
SELECT t.provisioned_by_org_id, t.id, '$s' FROM public.teams t
  JOIN public.organizations o ON o.id = t.provisioned_by_org_id WHERE o.slug = '$s';
COMMIT;
SQL
)" || { echo "NOT VERIFIED: setup $1 failed: $out"; return 1; }
  if [ "$2" = members ]; then
    psql_as rop_setup -v ON_ERROR_STOP=1 >/dev/null 2>&1 <<SQL || return 1
INSERT INTO public.team_members (team_id, user_id, role, joined_at)
SELECT t.id, u.id, CASE WHEN u.email LIKE '%-o@example.test' THEN 'owner' ELSE 'member' END, now()
  FROM public.teams t JOIN public.organizations o ON o.id = t.provisioned_by_org_id, auth.users u
 WHERE o.slug = '$s' AND u.email LIKE '$s-%@example.test';
SQL
  else
    psql_as rop_setup -v ON_ERROR_STOP=1 >/dev/null 2>&1 <<SQL || return 1
INSERT INTO public.team_invitations (team_id, invited_email, role, token, invited_by, status, expires_at)
SELECT t.id, u.email, 'member', replace(gen_random_uuid()::text, '-', '') || 'rop',
       (SELECT id FROM auth.users WHERE email = '$s-o@example.test'), 'pending', now() + interval '1 day'
  FROM public.teams t JOIN public.organizations o ON o.id = t.provisioned_by_org_id, auth.users u
 WHERE o.slug = '$s' AND u.email IN ('$s-x@example.test', '$s-y@example.test');
SQL
  fi
  psql_as rop_setup -F ' ' -c "SELECT t.id,
      (SELECT id FROM auth.users WHERE email = '$s-o@example.test'),
      (SELECT id FROM auth.users WHERE email = '$s-x@example.test'),
      (SELECT id FROM auth.users WHERE email = '$s-y@example.test'),
      coalesce((SELECT m.id FROM public.team_members m JOIN auth.users u ON u.id = m.user_id
                 WHERE m.team_id = t.id AND u.email = '$s-x@example.test'), '-'),
      coalesce((SELECT m.id FROM public.team_members m JOIN auth.users u ON u.id = m.user_id
                 WHERE m.team_id = t.id AND u.email = '$s-y@example.test'), '-'),
      coalesce((SELECT i.token FROM public.team_invitations i WHERE i.team_id = t.id
                 AND i.invited_email = '$s-x@example.test'), '-'),
      coalesce((SELECT i.token FROM public.team_invitations i WHERE i.team_id = t.id
                 AND i.invited_email = '$s-y@example.test'), '-')
    FROM public.teams t JOIN public.organizations o ON o.id = t.provisioned_by_org_id WHERE o.slug = '$s'" \
    >"$TMP/$1.fx" || return 1
}

as_user() {  # $1 = uid, $2 = statement
  printf "SELECT set_config('request.jwt.claim.sub', '%s', false);\n%s\n" "$1" "$2"
}

# run_pair LABEL A_SQL B_SQL LOCK_TABLE [HOLD] [PROBE_SQL]: the two-step handshake; sets A_STATUS B_STATUS
# WAIT_PROVEN B_BEFORE_A. LOCK_TABLE is the table B must hold a granted tuple lock on while it waits.
# HOLD is how long A sleeps holding its locks (default 15s). When B is remove_team_member it must be
# under 2s: that function carries SET lock_timeout = '2s' (design H2), so a longer hold makes B give
# up with a lock timeout instead of reaching the outcome the pair tests (measured: p1a and h1 did).
# PROBE_SQL, if given, runs once from a third session as soon as B is proven waiting; its output is
# left in $TMP/LABEL.probe for the pair's own check.
run_pair() {
  { echo "BEGIN;"; printf '%s\n' "$2"; echo "SELECT pg_sleep(${5:-15});"; echo "COMMIT;"; } |
    psql_as "$APP_A" -v ON_ERROR_STOP=1 >"$TMP/$1.a" 2>&1 &
  A_PID=$!
  A_BACKEND=""
  i=0
  while [ $i -lt 200 ] && [ -z "$A_BACKEND" ]; do
    A_BACKEND="$(psql_as rop_probe -c "SELECT pid FROM pg_stat_activity
      WHERE application_name = '$APP_A' AND state = 'active' AND query LIKE '%pg_sleep%' LIMIT 1")"
    [ -z "$A_BACKEND" ] && sleep 0.1
    i=$((i + 1))
  done
  if [ -z "$A_BACKEND" ]; then
    wait "$A_PID"; st=$?; A_PID=""; B_STATUS=99; WAIT_PROVEN=0; B_BEFORE_A=0
    # Every pair expects A to succeed, so an A that already exited non-zero is a FAIL, not an
    # unobserved interleaving (measured: a promote-before-demote transfer errored here).
    if [ "$st" -ne 0 ]; then A_STATUS=98; else A_STATUS=99; echo "$1 NOT VERIFIED: A never reached its hold in 20s"; fi
    return
  fi
  printf '%s\n' "$3" | psql_as "$APP_B" -v ON_ERROR_STOP=1 >"$TMP/$1.b" 2>&1 &
  B_PID=$!
  WAIT_PROVEN=0
  i=0
  while [ $i -lt 400 ] && [ $WAIT_PROVEN -eq 0 ]; do
    [ "$(psql_as rop_probe -c "SELECT count(*) FROM pg_stat_activity WHERE pid = $A_BACKEND
          AND state = 'active' AND query LIKE '%pg_sleep%'")" = "1" ] || break
    r="$(psql_as rop_probe -c "SELECT count(*) FROM pg_stat_activity a
      WHERE a.application_name = '$APP_B' AND a.wait_event_type = 'Lock'
        AND $A_BACKEND = ANY (pg_blocking_pids(a.pid))
        AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.granted
                      AND l.locktype = 'tuple' AND l.relation = 'public.$4'::regclass)")"
    if [ "$r" = "1" ]; then
      WAIT_PROVEN=1
      [ -n "${6:-}" ] && printf '%s\n' "$6" | psql_as rop_probe >"$TMP/$1.probe" 2>&1
    elif ! kill -0 "$B_PID" 2>/dev/null; then break
    else sleep 0.1
    fi
    i=$((i + 1))
  done
  wait "$B_PID"; B_STATUS=$?; B_PID=""
  B_BEFORE_A="$(psql_as rop_probe -c "SELECT count(*) FROM pg_stat_activity
    WHERE pid = $A_BACKEND AND state = 'active' AND query LIKE '%pg_sleep%'")"
  wait "$A_PID"; A_STATUS=$?; A_PID=""
}

q() { psql_as rop_probe -c "$1"; }
owners() { q "SELECT coalesce(string_agg(u.email, ',' ORDER BY u.email), '-') FROM public.team_members m
  JOIN auth.users u ON u.id = m.user_id WHERE m.team_id = '$1' AND m.role = 'owner'"; }
role_of() { q "SELECT coalesce((SELECT role FROM public.team_members WHERE team_id = '$1' AND user_id = '$2'), '-')"; }

# verdict LABEL OK_EXPR_STATUS MESSAGE: common FAIL/NOT VERIFIED handling around a pair's own check.
verdict() {  # $1 label, $2 = 0 if the pair's own outcome check passed, $3 = what was expected
  if [ "$A_STATUS" -eq 99 ]; then UNVERIFIED=1; return; fi
  if [ "$A_STATUS" -eq 98 ]; then echo "$1 FAIL: A failed before reaching its hold. A said:"; cat "$TMP/$1.a"; FAILED=1; return; fi
  if [ "$1" != h2 ] && [ "$B_BEFORE_A" = "1" ]; then
    echo "$1 FAIL: B finished while A still held its transaction, so B did not wait. B said:"
    cat "$TMP/$1.b"; FAILED=1; return
  fi
  if [ "$2" -ne 0 ]; then
    echo "$1 FAIL: expected $3. A then B:"; cat "$TMP/$1.a" "$TMP/$1.b"; FAILED=1; return
  fi
  if [ "$WAIT_PROVEN" -ne 1 ]; then echo "$1 NOT VERIFIED: B never seen waiting on A's lock"; UNVERIFIED=1; return; fi
  echo "$1 PASS"
}

transfer_pair() {  # $1 scen, $2 first target (x|y), $3 second target
  setup "$1" members || { UNVERIFIED=1; return; }
  read -r T O X Y XM YM _ _ <"$TMP/$1.fx"
  [ "$2" = x ] && U1="$X" || U1="$Y"
  [ "$3" = x ] && U2="$X" || U2="$Y"
  run_pair "$1" "SELECT public.org_owner__transfer('$T', '$U1');" "SELECT public.org_owner__transfer('$T', '$U2');" teams
  ok=1
  [ "$A_STATUS" -eq 0 ] && [ "$B_STATUS" -eq 0 ] && [ "$(owners "$T")" = "rop-$TAG-$1-$3@example.test" ] &&
    [ "$(role_of "$T" "$U1")" = admin ] && [ "$(role_of "$T" "$O")" = admin ] && ok=0
  echo "$1: A=$A_STATUS B=$B_STATUS waited=$WAIT_PROVEN owners=$(owners "$T")"
  verdict "$1" $ok "both succeed; the second target is the one owner; O and the first target are admins"
}

transfer_pair p2a x y
transfer_pair p2b y x

# p1a: transfer to X, then O removes X -> refused (X is the owner now)
setup p1a members || UNVERIFIED=1
read -r T O X Y XM YM _ _ <"$TMP/p1a.fx"
run_pair p1a "SELECT public.org_owner__transfer('$T', '$X');" "$(as_user "$O" "SELECT public.remove_team_member('$XM');")" teams 1.5
ok=1
[ "$A_STATUS" -eq 0 ] && [ "$B_STATUS" -ne 0 ] && grep -q 'cannot remove the team owner' "$TMP/p1a.b" &&
  [ "$(owners "$T")" = "rop-$TAG-p1a-x@example.test" ] && ok=0
echo "p1a: A=$A_STATUS B=$B_STATUS waited=$WAIT_PROVEN owners=$(owners "$T")"
verdict p1a $ok "the transfer succeeds and the removal is refused 'cannot remove the team owner'; X sole owner"

# p1b: O removes X, then transfer to X -> refused (X is gone)
setup p1b members || UNVERIFIED=1
read -r T O X Y XM YM _ _ <"$TMP/p1b.fx"
run_pair p1b "$(as_user "$O" "SELECT public.remove_team_member('$XM');")" "SELECT public.org_owner__transfer('$T', '$X');" teams
ok=1
[ "$A_STATUS" -eq 0 ] && [ "$B_STATUS" -ne 0 ] && grep -q 'is not a member of the company' "$TMP/p1b.b" &&
  [ "$(owners "$T")" = "rop-$TAG-p1b-o@example.test" ] && [ "$(role_of "$T" "$X")" = "-" ] && ok=0
echo "p1b: A=$A_STATUS B=$B_STATUS waited=$WAIT_PROVEN owners=$(owners "$T")"
verdict p1b $ok "the removal succeeds and the transfer is refused 'not a member'; O still sole owner"

# p3a: X accepts (first -> owner), then the company is archived
setup p3a invites || UNVERIFIED=1
read -r T O X Y XM YM XT YT <"$TMP/p3a.fx"
run_pair p3a "$(as_user "$X" "SELECT public.accept_team_invitation('$XT');")" \
  "UPDATE public.organization_companies SET status = 'archived', archived_at = now() WHERE team_id = '$T';" organization_companies
ok=1
[ "$A_STATUS" -eq 0 ] && [ "$B_STATUS" -eq 0 ] && [ "$(owners "$T")" = "rop-$TAG-p3a-x@example.test" ] &&
  [ "$(q "SELECT status FROM public.organization_companies WHERE team_id = '$T'")" = archived ] && ok=0
echo "p3a: A=$A_STATUS B=$B_STATUS waited=$WAIT_PROVEN owners=$(owners "$T")"
verdict p3a $ok "X promoted while active, then the archive applies"

# p3b: the company is archived, then X accepts -> refused
setup p3b invites || UNVERIFIED=1
read -r T O X Y XM YM XT YT <"$TMP/p3b.fx"
run_pair p3b "UPDATE public.organization_companies SET status = 'archived', archived_at = now() WHERE team_id = '$T';" \
  "$(as_user "$X" "SELECT public.accept_team_invitation('$XT');")" organization_companies
ok=1
[ "$A_STATUS" -eq 0 ] && [ "$B_STATUS" -ne 0 ] && grep -q 'company archived' "$TMP/p3b.b" &&
  [ "$(owners "$T")" = "-" ] && [ "$(role_of "$T" "$X")" = "-" ] && ok=0
echo "p3b: A=$A_STATUS B=$B_STATUS waited=$WAIT_PROVEN owners=$(owners "$T")"
verdict p3b $ok "the acceptance is refused 'company archived'; no owner, no member"

accept_pair() {  # $1 scen, $2 first acceptor (x|y), $3 second
  setup "$1" invites || { UNVERIFIED=1; return; }
  read -r T O X Y XM YM XT YT <"$TMP/$1.fx"
  if [ "$2" = x ]; then U1=$X; K1=$XT; U2=$Y; K2=$YT; else U1=$Y; K1=$YT; U2=$X; K2=$XT; fi
  run_pair "$1" "$(as_user "$U1" "SELECT public.accept_team_invitation('$K1');")" \
    "$(as_user "$U2" "SELECT public.accept_team_invitation('$K2');")" teams
  ok=1
  [ "$A_STATUS" -eq 0 ] && [ "$B_STATUS" -eq 0 ] && [ "$(owners "$T")" = "rop-$TAG-$1-$2@example.test" ] &&
    [ "$(role_of "$T" "$U2")" = member ] && ok=0
  echo "$1: A=$A_STATUS B=$B_STATUS waited=$WAIT_PROVEN owners=$(owners "$T")"
  verdict "$1" $ok "both succeed; the first acceptor is the one owner; the second is a member"
}
accept_pair p4a x y
accept_pair p4b y x

# h1: A deletes X's membership under the team lock; B (O) had not yet re-read X -> member not found
setup h1 members || UNVERIFIED=1
read -r T O X Y XM YM _ _ <"$TMP/h1.fx"
run_pair h1 "SELECT 1 FROM public.teams WHERE id = '$T' FOR UPDATE; DELETE FROM public.team_members WHERE id = '$XM';" \
  "$(as_user "$O" "SELECT public.remove_team_member('$XM');")" teams 1.5
ok=1
[ "$A_STATUS" -eq 0 ] && [ "$B_STATUS" -ne 0 ] && grep -q 'member not found' "$TMP/h1.b" &&
  [ "$(q "SELECT count(*) FROM public.audit_logs WHERE resource = 'team_members/$XM'")" = 0 ] &&
  [ "$(q "SELECT count(*) FROM public.team_member_inventory_purge_schedule WHERE user_id = '$X'")" = 0 ] && ok=0
echo "h1: A=$A_STATUS B=$B_STATUS waited=$WAIT_PROVEN"
verdict h1 $ok "B refused 'member not found', with no removal audit row and no purge row for X"

# h2: A holds the team row 15s (deliberately past B's 2s lock_timeout); B (O) removing Y gives up.
# The probe pins the design §4 order (team before target): while B waits, Y's membership must be
# unlocked, i.e. B is waiting at the explicit team lock and has not yet re-read or deleted Y.
# (Without the explicit lock B still times out on the team row, later, at the purge-schedule
# insert, whose departed_team_id FK takes FOR KEY SHARE on teams -- after deleting Y. Measured.)
setup h2 members || UNVERIFIED=1
read -r T O X Y XM YM _ _ <"$TMP/h2.fx"
run_pair h2 "SELECT 1 FROM public.teams WHERE id = '$T' FOR UPDATE;" \
  "$(as_user "$O" "SELECT public.remove_team_member('$YM');")" teams 15 \
  "BEGIN; SELECT 'probe-locked-ok' FROM public.team_members WHERE id = '$YM' FOR UPDATE NOWAIT; ROLLBACK;"
ok=1
[ "$A_STATUS" -eq 0 ] && [ "$B_STATUS" -ne 0 ] && grep -q 'lock timeout' "$TMP/h2.b" && [ "$B_BEFORE_A" = "1" ] &&
  grep -q 'probe-locked-ok' "$TMP/h2.probe" 2>/dev/null && [ "$(role_of "$T" "$Y")" = member ] && ok=0
echo "h2 probe: $(tr '\n' ' ' < "$TMP/h2.probe" 2>/dev/null)"
echo "h2: A=$A_STATUS B=$B_STATUS waited=$WAIT_PROVEN B_done_while_A_held=$B_BEFORE_A"
verdict h2 $ok "B fails with a lock timeout while A still holds, having not yet locked Y; Y is still a member"

# p5a/p5b/p5c: no owner-protocol path may block unrelated FK inserts on the team (I-14)
p5_pair() {  # $1 scen, $2 transfer|accept|remove
  if [ "$2" = accept ]; then setup "$1" invites || { UNVERIFIED=1; return; }
  else setup "$1" members || { UNVERIFIED=1; return; }; fi
  read -r T O X Y XM YM XT YT <"$TMP/$1.fx"
  case "$2" in
    transfer) A_SQL="SELECT public.org_owner__transfer('$T', '$X');" ;;
    accept)   A_SQL="$(as_user "$X" "SELECT public.accept_team_invitation('$XT');")" ;;
    remove)   A_SQL="$(as_user "$O" "SELECT public.remove_team_member('$YM');")" ;;
  esac
  run_pair "$1" "$A_SQL" \
    "INSERT INTO public.team_invitations (team_id, invited_email, role, token, invited_by, status, expires_at)
     VALUES ('$T', 'rop-$TAG-$1-new@example.test', 'member', replace(gen_random_uuid()::text, '-', '') || 'p5',
             '$O', 'pending', now() + interval '1 day');" teams
  echo "$1 ($2): A=$A_STATUS B=$B_STATUS B_done_while_A_held=$B_BEFORE_A"
  if [ "$A_STATUS" -eq 99 ]; then
    UNVERIFIED=1
  elif [ "$A_STATUS" -eq 98 ]; then
    echo "$1 FAIL: A failed before reaching its hold. A said:"; cat "$TMP/$1.a"; FAILED=1
  elif [ "$A_STATUS" -eq 0 ] && [ "$B_STATUS" -eq 0 ] && [ "$B_BEFORE_A" = "1" ]; then
    echo "$1 PASS"
  else
    echo "$1 FAIL: expected the invitation insert to finish while the $2 still held its team lock. B said:"
    cat "$TMP/$1.b"; FAILED=1
  fi
}
p5_pair p5a transfer
p5_pair p5b accept
p5_pair p5c remove

[ "$FAILED" -ne 0 ] && exit 1
[ "$UNVERIFIED" -ne 0 ] && exit 2
echo "RACE PASS: p1a p1b p2a p2b p3a p3b p4a p4b h1 h2 p5a p5b p5c"
exit 0
