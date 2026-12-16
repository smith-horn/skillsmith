#!/bin/sh
# SMI-7364 / SMI-6636 Wave 1a: two-session race test for trigger_org_has_owner's FOR UPDATE.
#
# What it proves: two sessions each deleting one of an active org's last two owners cannot
# both commit. enforce_org_has_owner() locks the organizations row FOR UPDATE before counting
# owners, so the second delete blocks until the first commits, then recounts and sees zero.
# Without that lock, each session counts 2 under READ COMMITTED, both commit, and the org is
# left with no owner. A single psql script cannot test this; it needs two real backends.
# (dblink is not an option on the local stack: postgres is not a superuser there, and trust
# auth means dblink has no password to present.)
#
# Runner (local db-only stack after `supabase db reset --no-seed`):
#   sh supabase/tests/migrations/20261217000000_organizations_wave1a_race.test.sh [container]
# container defaults to supabase_db_app.
#
# Exit 0 = PASS. Exit 1 = FAIL (the race let both deletes commit, or the outcome was not the
# expected one). Exit 2 = NOT VERIFIED (setup failed, or session B never blocked, so the
# interleaving this test exists to create did not happen).
#
# Fixtures are committed (the sessions must see each other's work), so cleanup runs on every
# exit path.

set -u
C="${1:-supabase_db_app}"
SLUG="race-$$-$(date +%s)"
TMP="$(mktemp -d)"
PSQL="docker exec -i $C psql -X -q -t -A -U postgres -d postgres"

# shellcheck disable=SC2329 # invoked by the EXIT trap below
cleanup() {
  $PSQL >/dev/null 2>&1 <<SQL
UPDATE public.organizations SET status = 'ended' WHERE slug = '$SLUG';
DELETE FROM public.organizations WHERE slug = '$SLUG';
DELETE FROM auth.users WHERE email IN ('$SLUG-a@example.test', '$SLUG-b@example.test');
SQL
  rm -rf "$TMP"
}
trap cleanup EXIT

# Setup: one active org, two owners (profiles rows come from the auth.users trigger).
SETUP_OUT="$($PSQL -v ON_ERROR_STOP=1 2>&1 <<SQL
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data)
VALUES (gen_random_uuid(), '$SLUG-a@example.test', 'authenticated', 'authenticated', '{}', '{}'),
       (gen_random_uuid(), '$SLUG-b@example.test', 'authenticated', 'authenticated', '{}', '{}');
INSERT INTO public.organizations (name, slug) VALUES ('Race Org', '$SLUG');
INSERT INTO public.organization_members (org_id, user_id, role)
SELECT o.id, u.id, 'org_owner'
  FROM public.organizations o, auth.users u
 WHERE o.slug = '$SLUG' AND u.email IN ('$SLUG-a@example.test', '$SLUG-b@example.test');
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

# Session A: delete owner A, hold the transaction (and the org row lock) open for 4s.
{
  echo "BEGIN;"
  del_sql "$SLUG-a@example.test"
  echo "SELECT pg_sleep(4);"
  echo "COMMIT;"
} | $PSQL -v ON_ERROR_STOP=1 >"$TMP/a.out" 2>&1 &
A_PID=$!

sleep 1

# Session B: delete owner B while A is still open. Time it: it must block until A commits.
B_START=$(date +%s)
del_sql "$SLUG-b@example.test" | $PSQL -v ON_ERROR_STOP=1 >"$TMP/b.out" 2>&1
B_STATUS=$?
B_ELAPSED=$(( $(date +%s) - B_START ))

wait "$A_PID"
A_STATUS=$?

REMAINING="$($PSQL -c "SELECT count(*) FROM public.organization_members m JOIN public.organizations o ON o.id = m.org_id WHERE o.slug = '$SLUG'" 2>&1)"

echo "session A exit=$A_STATUS; session B exit=$B_STATUS after ${B_ELAPSED}s; owners remaining=$REMAINING"

if [ "$REMAINING" = "0" ]; then
  echo "FAIL: both deletes committed and the org has no owner -- the FOR UPDATE lock in enforce_org_has_owner() is not serializing concurrent owner removals"
  exit 1
fi
if [ "$A_STATUS" -ne 0 ]; then
  echo "NOT VERIFIED: session A failed, so the interleaving did not happen:"
  cat "$TMP/a.out"
  exit 2
fi
if [ "$B_ELAPSED" -lt 2 ]; then
  echo "NOT VERIFIED: session B finished in ${B_ELAPSED}s, so it never waited on session A"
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
echo "RACE PASS: B blocked ${B_ELAPSED}s on A's lock, was refused after A committed, 1 owner remains"
exit 0
