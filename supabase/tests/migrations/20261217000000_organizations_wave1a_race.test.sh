#!/bin/sh
# SMI-7364 / SMI-6636 Wave 1a: two-session race test for trigger_org_has_owner's FOR UPDATE.
#
# What it proves: two sessions each deleting one of an active org's last two owners cannot
# both commit. enforce_org_has_owner() locks the organizations row FOR UPDATE before counting
# owners, so the second delete waits for the first to commit, then recounts and sees zero.
# Without that lock, each session counts 2 under READ COMMITTED, both commit, and the org is
# left with no owner. A single psql script cannot test this; it needs two real backends.
# (dblink is not an option on the local stack: postgres is not a superuser there, and trust
# auth means dblink has no password to present.)
#
# How it avoids inferring the interleaving from timing (cross-family review, 2026-12-16):
#   1. Session A deletes owner A and then sleeps inside its open transaction. The runner waits
#      until pg_stat_activity shows A in that sleep, so A's delete has provably run.
#   2. Session B then deletes owner B. The runner requires Postgres itself to report B waiting
#      on a lock AND A in pg_blocking_pids(B). Elapsed time is reported, never trusted.
#   Without the lock, B never waits on A, both commit, and the run FAILs on 0 owners. With the
#   lock, if the wait cannot be observed, the run says NOT VERIFIED rather than PASS.
#
# Runner (local db-only stack after `supabase db reset --no-seed`):
#   sh supabase/tests/migrations/20261217000000_organizations_wave1a_race.test.sh [container]
# container defaults to supabase_db_app.
#
# Exit 0 = PASS. Exit 1 = FAIL. Exit 2 = NOT VERIFIED (setup failed, or the interleaving this
# test exists to create was not observed).
#
# Fixtures are committed (the sessions must see each other's work). Cleanup runs on EXIT, INT
# and TERM, terminates this run's own backends first, and every run starts by sweeping fixtures
# that an earlier run left behind (tagged race-*, older than 15 minutes).

set -u
C="${1:-supabase_db_app}"
TMP="$(mktemp -d)"
A_PID=""
B_PID=""

psql_as() {  # $1 = application_name; remaining args go to psql
  app="$1"
  shift
  docker exec -i -e PGAPPNAME="$app" "$C" psql -X -q -t -A -U postgres -d postgres "$@"
}

# Tag from the database, not $$: PIDs are reused and the clock has one-second resolution.
TAG="$(psql_as race_setup -c "SELECT substr(replace(gen_random_uuid()::text, '-', ''), 1, 16)")"
case "$TAG" in
  [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) ;;
  *) echo "NOT VERIFIED: could not obtain a fixture tag from the database: $TAG"; exit 2 ;;
esac
SLUG="race-$TAG"
APP_A="race_a_$TAG"
APP_B="race_b_$TAG"

# Exactly this runner's fixture shape, never a prefix match: slug "race-" + 16 hex, the fixed
# name, and users "race-<16 hex>-a|b@example.test". Anything else is not ours to touch.
FIXTURE_ORG="o.name = 'Race Org' AND o.slug ~ '^race-[0-9a-f]{16}$'"
FIXTURE_USER="email ~ '^race-[0-9a-f]{16}-[ab]@example\\.test$'"

sweep_sql() {  # $1 = extra SQL predicate on organizations (o)
  # One transaction, run with ON_ERROR_STOP: if any delete fails, the status change rolls back
  # with it, so a fixture is never left switched to 'ended' and still present. Ending the org
  # first lets the owner trigger admit deleting its last owner on cascade.
  cat <<SQL
BEGIN;
UPDATE public.organizations o SET status = 'ended' WHERE $FIXTURE_ORG AND $1;
DELETE FROM public.organizations o WHERE $FIXTURE_ORG AND $1;
COMMIT;
SQL
}

# shellcheck disable=SC2329 # invoked by the trap below
cleanup() {
  trap - EXIT INT TERM
  [ -n "$A_PID" ] && kill "$A_PID" 2>/dev/null
  [ -n "$B_PID" ] && kill "$B_PID" 2>/dev/null
  psql_as race_cleanup -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE application_name IN ('$APP_A', '$APP_B') AND pid <> pg_backend_pid()" >/dev/null 2>&1
  psql_as race_cleanup -v ON_ERROR_STOP=1 >/dev/null 2>"$TMP/cleanup.err" <<SQL || {
$(sweep_sql "o.slug = '$SLUG'")
DELETE FROM auth.users WHERE $FIXTURE_USER
  AND email IN ('$SLUG-a@example.test', '$SLUG-b@example.test');
SQL
    echo "WARNING: fixture cleanup for $SLUG failed; nothing was half-removed:" >&2
    cat "$TMP/cleanup.err" >&2
  }
  rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Startup sweep of fixtures an interrupted run left behind: this runner's exact shape only,
# older than 15 minutes. A failed sweep changes nothing and does not block the run.
psql_as race_sweep -v ON_ERROR_STOP=1 >/dev/null 2>&1 <<SQL
$(sweep_sql "o.created_at < now() - interval '15 minutes'")
DELETE FROM auth.users
 WHERE $FIXTURE_USER AND created_at < now() - interval '15 minutes';
SQL

# Setup in ONE transaction: trigger_org_requires_owner refuses an organization that has no owner
# at commit, so the org and its owners must commit together.
SETUP_OUT="$(psql_as race_setup -v ON_ERROR_STOP=1 2>&1 <<SQL
BEGIN;
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data)
VALUES (gen_random_uuid(), '$SLUG-a@example.test', 'authenticated', 'authenticated', '{}', '{}'),
       (gen_random_uuid(), '$SLUG-b@example.test', 'authenticated', 'authenticated', '{}', '{}');
INSERT INTO public.organizations (name, slug) VALUES ('Race Org', '$SLUG');
INSERT INTO public.organization_members (org_id, user_id, role)
SELECT o.id, u.id, 'org_owner'
  FROM public.organizations o, auth.users u
 WHERE o.slug = '$SLUG' AND u.email IN ('$SLUG-a@example.test', '$SLUG-b@example.test');
COMMIT;
SELECT count(*) FROM public.organization_members m
  JOIN public.organizations o ON o.id = m.org_id WHERE o.slug = '$SLUG';
SQL
)"
if [ "$(printf '%s\n' "$SETUP_OUT" | tail -1)" != "2" ]; then
  echo "NOT VERIFIED: setup did not produce exactly 2 owners:"
  printf '%s\n' "$SETUP_OUT"
  exit 2
fi

del_sql() {  # $1 = email of the owner to delete
  printf "DELETE FROM public.organization_members m USING public.organizations o, auth.users u
 WHERE m.org_id = o.id AND m.user_id = u.id AND o.slug = '%s' AND u.email = '%s';\n" "$SLUG" "$1"
}

backend_pid() {  # $1 = application_name; prints its pid when its current query matches $2
  psql_as race_probe -c "SELECT pid FROM pg_stat_activity
    WHERE application_name = '$1' AND state = 'active' AND query LIKE '%$2%' LIMIT 1"
}

# Session A: delete owner A, then hold the transaction (and its locks) open.
{
  echo "BEGIN;"
  del_sql "$SLUG-a@example.test"
  echo "SELECT pg_sleep(8);"
  echo "COMMIT;"
} | psql_as "$APP_A" -v ON_ERROR_STOP=1 >"$TMP/a.out" 2>&1 &
A_PID=$!

# Handshake 1: A is inside pg_sleep, so its delete (and the trigger's FOR UPDATE) has run.
A_BACKEND=""
i=0
while [ $i -lt 50 ] && [ -z "$A_BACKEND" ]; do
  A_BACKEND="$(backend_pid "$APP_A" pg_sleep)"
  [ -z "$A_BACKEND" ] && sleep 0.1
  i=$((i + 1))
done
if [ -z "$A_BACKEND" ]; then
  echo "NOT VERIFIED: session A never reached its hold within 5s"
  cat "$TMP/a.out"
  exit 2
fi

# Session B: delete owner B while A holds its transaction.
B_START=$(date +%s)
del_sql "$SLUG-b@example.test" | psql_as "$APP_B" -v ON_ERROR_STOP=1 >"$TMP/b.out" 2>&1 &
B_PID=$!

# Handshake 2: Postgres reports B waiting on a lock, blocked by A's backend.
WAIT_PROVEN=0
i=0
while [ $i -lt 50 ] && [ $WAIT_PROVEN -eq 0 ]; do
  r="$(psql_as race_probe -c "SELECT count(*) FROM pg_stat_activity
    WHERE application_name = '$APP_B' AND wait_event_type = 'Lock'
      AND $A_BACKEND = ANY (pg_blocking_pids(pid))")"
  if [ "$r" = "1" ]; then
    WAIT_PROVEN=1
  elif ! kill -0 "$B_PID" 2>/dev/null; then
    break  # B already finished without being seen waiting
  else
    sleep 0.1
  fi
  i=$((i + 1))
done

wait "$B_PID"
B_STATUS=$?
B_PID=""
B_ELAPSED=$(($(date +%s) - B_START))
wait "$A_PID"
A_STATUS=$?
A_PID=""

REMAINING="$(psql_as race_probe -c "SELECT count(*) FROM public.organization_members m
  JOIN public.organizations o ON o.id = m.org_id WHERE o.slug = '$SLUG'" 2>&1)"

echo "session A exit=$A_STATUS; session B exit=$B_STATUS after ~${B_ELAPSED}s;" \
  "B seen blocked by A=$WAIT_PROVEN; owners remaining=$REMAINING"

if [ "$REMAINING" = "0" ]; then
  echo "FAIL: both deletes committed and the org has no owner -- the FOR UPDATE lock in" \
    "enforce_org_has_owner() is not serializing concurrent owner removals"
  exit 1
fi
if [ "$A_STATUS" -ne 0 ]; then
  echo "NOT VERIFIED: session A failed, so the interleaving did not happen:"
  cat "$TMP/a.out"
  exit 2
fi
if [ "$WAIT_PROVEN" -ne 1 ]; then
  echo "NOT VERIFIED: session B was never observed waiting on session A's lock"
  cat "$TMP/b.out"
  exit 2
fi
if [ "$B_STATUS" -eq 0 ] || ! grep -q "would be left with no org_owner" "$TMP/b.out"; then
  echo "FAIL: session B should have been refused with 'would be left with no org_owner'; got:"
  cat "$TMP/b.out"
  exit 1
fi
if [ "$REMAINING" != "1" ]; then
  echo "FAIL: expected exactly 1 owner to remain, got '$REMAINING'"
  exit 1
fi
echo "RACE PASS: B was blocked by A's backend, refused after A committed, 1 owner remains"
exit 0
