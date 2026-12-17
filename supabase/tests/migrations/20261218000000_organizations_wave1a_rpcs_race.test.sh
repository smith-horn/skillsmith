#!/bin/sh
# SMI-6636 Wave 1a: two-session race tests for the organization RPC layer (20261218000000).
#
# Three pairs, each on its own committed org. In every pair session A runs its call inside an open
# transaction and then sleeps; the runner proves A's call has finished (A is in pg_sleep), starts
# session B, and requires Postgres to report B waiting on a lock with A in pg_blocking_pids(B).
# Elapsed time is reported, never trusted (the method of 20261217000000_organizations_wave1a_race).
#
# "Blocked by A" alone does not say WHICH lock (cross-family review, 2026-12-17): if A and B shared
# a credential and the gate took it FOR UPDATE, B would wait on that row, see A's commit and pass
# P1/P2 with the provisioning lock removed. So in P1 and P2, A and B use DIFFERENT credentials of
# the same org, and B must be seen waiting on an ADVISORY lock in pg_locks. P3 necessarily shares
# one credential: revoking it while A holds it is the property under test.
#
#   P1 same company, twice. Both sessions must SUCCEED and exactly one reports created=true. Without
#      the provisioning lock, B would block on the UNIQUE (org_id, external_company_id) index instead
#      and then fail with 23505 -- one company, but a visible error. So "one company" alone proves
#      nothing; the pass condition is B's successful created=false (design §6.3, H3 test note).
#   P2 two DIFFERENT companies under company_ceiling = 1. Exactly one company; B refused with
#      company_ceiling_reached. This pins implementation decision I-1: with the design's per-company
#      lock key, B takes a different lock, never waits, counts 0 and inserts a second company.
#   P3 credential revoke vs an in-flight call. A's org_assert_access holds the credential row FOR
#      SHARE; B's org_revoke_credential must wait for A, A must complete, and an org_api call made after
#      the revoke commits must be refused org_access_denied (ADR-159 §3, design §4 pairing).
#
# Runner (local db-only stack after `supabase db reset --no-seed`):
#   sh supabase/tests/migrations/20261218000000_organizations_wave1a_rpcs_race.test.sh [container]
# container defaults to supabase_db_app.
#
# Exit 0 = PASS (all three). Exit 1 = FAIL (any pair). Exit 2 = NOT VERIFIED (setup failed, or an
# interleaving a pair exists to create was not observed).
#
# Fixtures are committed. Cleanup runs on EXIT, INT and TERM, terminates this run's own backends
# first, and each run starts by sweeping this runner's exact fixture shape older than 15 minutes.

set -u
C="${1:-supabase_db_app}"
TMP="$(mktemp -d)"
A_PID=""
B_PID=""
B_BEFORE_A=0

psql_as() {  # $1 = application_name; remaining args go to psql
  app="$1"
  shift
  docker exec -i -e PGAPPNAME="$app" "$C" psql -X -q -t -A -U postgres -d postgres "$@"
}

TAG="$(psql_as rrpc_setup -c "SELECT substr(replace(gen_random_uuid()::text, '-', ''), 1, 16)")"
case "$TAG" in
  [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) ;;
  *) echo "NOT VERIFIED: could not obtain a fixture tag from the database: $TAG"; exit 2 ;;
esac
APP_A="rrpc_a_$TAG"
APP_B="rrpc_b_$TAG"

# Exactly this runner's shape: org name 'Race RPC Org', slug rrpc-<16 hex>-p<N>, owner
# rrpc-<16 hex>-owner@example.test. Anything else is not ours to touch.
FIXTURE_ORG="o.name = 'Race RPC Org' AND o.slug ~ '^rrpc-[0-9a-f]{16}-p[1-3]$'"
FIXTURE_USER="email ~ '^rrpc-[0-9a-f]{16}-owner@example\\.test$'"

sweep_sql() {  # $1 = extra SQL predicate on organizations (o)
  # One transaction, ON_ERROR_STOP: a failure rolls the whole sweep back, so nothing is half-removed.
  # Every FK into organizations is ON DELETE RESTRICT, so dependants go first, in this order.
  cat <<SQL
BEGIN;
CREATE TEMP TABLE sweep_orgs ON COMMIT DROP AS
  SELECT o.id FROM public.organizations o WHERE $FIXTURE_ORG AND $1;
UPDATE public.organizations SET status = 'ended' WHERE id IN (SELECT id FROM sweep_orgs);
DELETE FROM public.organization_audit_events WHERE org_id IN (SELECT id FROM sweep_orgs);
DELETE FROM public.organization_companies WHERE org_id IN (SELECT id FROM sweep_orgs);
DELETE FROM public.teams WHERE provisioned_by_org_id IN (SELECT id FROM sweep_orgs);
DELETE FROM public.organization_credentials WHERE org_id IN (SELECT id FROM sweep_orgs);
DELETE FROM public.organization_agreements WHERE org_id IN (SELECT id FROM sweep_orgs);
DELETE FROM public.organization_members WHERE org_id IN (SELECT id FROM sweep_orgs);
DELETE FROM public.organizations WHERE id IN (SELECT id FROM sweep_orgs);
COMMIT;
SQL
}

# shellcheck disable=SC2329 # invoked by the trap below
cleanup() {
  trap - EXIT INT TERM
  [ -n "$A_PID" ] && kill "$A_PID" 2>/dev/null
  [ -n "$B_PID" ] && kill "$B_PID" 2>/dev/null
  psql_as rrpc_cleanup -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE application_name IN ('$APP_A', '$APP_B') AND pid <> pg_backend_pid()" >/dev/null 2>&1
  psql_as rrpc_cleanup -v ON_ERROR_STOP=1 >/dev/null 2>"$TMP/cleanup.err" <<SQL || {
$(sweep_sql "o.slug LIKE 'rrpc-$TAG-p_'")
DELETE FROM auth.users WHERE $FIXTURE_USER AND email = 'rrpc-$TAG-owner@example.test';
SQL
    echo "WARNING: fixture cleanup for rrpc-$TAG failed; nothing was half-removed:" >&2
    cat "$TMP/cleanup.err" >&2
  }
  rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

psql_as rrpc_sweep -v ON_ERROR_STOP=1 >/dev/null 2>&1 <<SQL
$(sweep_sql "o.created_at < now() - interval '15 minutes'")
DELETE FROM auth.users WHERE $FIXTURE_USER AND created_at < now() - interval '15 minutes';
SQL

# Setup in ONE transaction (trigger_org_requires_owner refuses an ownerless org at commit).
# P2's agreement carries company_ceiling = 1; P1 and P3 have none. Each org gets two credentials
# (a, b): P1 and P2 give one to each session, P3 uses only the first. Tokens go to files in $TMP
# and are never printed.
SETUP_OUT="$(psql_as rrpc_setup -v ON_ERROR_STOP=1 2>&1 <<SQL
BEGIN;
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data)
VALUES (gen_random_uuid(), 'rrpc-$TAG-owner@example.test', 'authenticated', 'authenticated', '{}', '{}');
INSERT INTO public.organizations (name, slug)
SELECT 'Race RPC Org', 'rrpc-$TAG-p' || n FROM generate_series(1, 3) AS n;
INSERT INTO public.organization_members (org_id, user_id, role)
SELECT o.id, u.id, 'org_owner' FROM public.organizations o, auth.users u
 WHERE o.slug LIKE 'rrpc-$TAG-p_' AND u.email = 'rrpc-$TAG-owner@example.test';
INSERT INTO public.organization_agreements (org_id, tier, company_ceiling)
SELECT o.id, 'enterprise', CASE WHEN o.slug = 'rrpc-$TAG-p2' THEN 1 END
  FROM public.organizations o WHERE o.slug LIKE 'rrpc-$TAG-p_';
COMMIT;
SELECT count(*) FROM public.organizations o
  JOIN public.organization_agreements a ON a.org_id = o.id
 WHERE o.slug LIKE 'rrpc-$TAG-p_';
SQL
)"
if [ "$(printf '%s\n' "$SETUP_OUT" | tail -1)" != "3" ]; then
  echo "NOT VERIFIED: setup did not produce 3 orgs with agreements:"
  printf '%s\n' "$SETUP_OUT"
  exit 2
fi

for n in 1 2 3; do
  for who in a b; do
    psql_as rrpc_setup -v ON_ERROR_STOP=1 -c "SELECT o.id || ' ' || c.token
        FROM public.organizations o,
             LATERAL public.org_issue_credential(o.id, ARRAY['org:read','org:provision'], NULL, NULL) c
       WHERE o.slug = 'rrpc-$TAG-p$n'" >"$TMP/p$n$who.cred" 2>"$TMP/p$n$who.err"
    if ! grep -Eq '^[^ ]+ sk_org_[A-Za-z0-9_-]{43}$' "$TMP/p$n$who.cred"; then
      echo "NOT VERIFIED: credential issue for p$n$who failed:"
      cat "$TMP/p$n$who.err"
      exit 2
    fi
  done
done

api_sql() {  # $1 = pair number + credential (e.g. 1a), $2 = action, $3 = JSON payload
  read -r org tok <"$TMP/p$1.cred"
  printf "SELECT public.org_api(public.org_resolve_credential('%s'), '%s', NULL, '%s', '%s'::jsonb);\n" \
    "$tok" "$org" "$2" "$3"
}

FAILED=0
UNVERIFIED=0

# Run A (statement $2, then hold 15s) and B (statement $3) with the two-step handshake.
# Sets A_STATUS, B_STATUS, WAIT_PROVEN; outputs land in $TMP/$1.a and $TMP/$1.b.
# $4 = the lock B must be seen waiting on: "advisory" (then $5 = the org id whose provisioning
# lock it must be) or "any".
run_pair() {
  { echo "BEGIN;"; printf '%s' "$2"; echo "SELECT pg_sleep(15);"; echo "COMMIT;"; } |
    psql_as "$APP_A" -v ON_ERROR_STOP=1 >"$TMP/$1.a" 2>&1 &
  A_PID=$!

  A_BACKEND=""
  i=0
  while [ $i -lt 200 ] && [ -z "$A_BACKEND" ]; do
    A_BACKEND="$(psql_as rrpc_probe -c "SELECT pid FROM pg_stat_activity
      WHERE application_name = '$APP_A' AND state = 'active' AND query LIKE '%pg_sleep%' LIMIT 1")"
    [ -z "$A_BACKEND" ] && sleep 0.1
    i=$((i + 1))
  done
  if [ -z "$A_BACKEND" ]; then
    echo "$1 NOT VERIFIED: session A never reached its hold within 20s"
    cat "$TMP/$1.a"
    wait "$A_PID"; A_PID=""
    A_STATUS=99; B_STATUS=99; WAIT_PROVEN=0
    return
  fi

  printf '%s' "$3" | psql_as "$APP_B" -v ON_ERROR_STOP=1 >"$TMP/$1.b" 2>&1 &
  B_PID=$!

  if [ "$4" = advisory ]; then
    # The exact provisioning key, not any advisory lock: a bigint advisory lock shows in pg_locks
    # as classid = its high 32 bits, objid = its low 32 bits, objsubid = 1. So an unrelated (say,
    # global) advisory lock cannot stand in for the per-org one (confirmation round, 2026-12-17).
    LOCK_PRED="AND EXISTS (SELECT 1 FROM pg_locks l,
                 (SELECT hashtextextended('provision:' || '$5', 0) AS k) x
               WHERE l.pid = a.pid AND NOT l.granted AND l.locktype = 'advisory'
                 AND l.objsubid = 1
                 AND l.classid = ((x.k >> 32) & 4294967295)::oid
                 AND l.objid = (x.k & 4294967295)::oid)"
  else
    LOCK_PRED=""
  fi
  # Watch for as long as A still holds (it is in pg_sleep), not for a fixed count: a fixed window
  # shorter than the hold could end before a slow-starting B reaches the lock. The cap is a backstop.
  WAIT_PROVEN=0
  i=0
  while [ $i -lt 400 ] && [ $WAIT_PROVEN -eq 0 ]; do
    a_holds="$(psql_as rrpc_probe -c "SELECT count(*) FROM pg_stat_activity
      WHERE pid = $A_BACKEND AND state = 'active' AND query LIKE '%pg_sleep%'")"
    [ "$a_holds" = "1" ] || break
    r="$(psql_as rrpc_probe -c "SELECT count(*) FROM pg_stat_activity a
      WHERE a.application_name = '$APP_B' AND a.wait_event_type = 'Lock'
        AND $A_BACKEND = ANY (pg_blocking_pids(a.pid)) $LOCK_PRED")"
    if [ "$r" = "1" ]; then
      WAIT_PROVEN=1
    elif ! kill -0 "$B_PID" 2>/dev/null; then
      break
    else
      sleep 0.1
    fi
    i=$((i + 1))
  done

  wait "$B_PID"; B_STATUS=$?; B_PID=""
  # Every pair's property needs B to wait for A. If A's backend is still inside pg_sleep when B is
  # already done, B finished before A could commit: B did NOT wait, which is a FAIL, not merely an
  # unobserved interleaving. Asked of the database, not of A's client process: that client lingers
  # for a moment after COMMIT, so `kill -0` on it reported a waiting B as an early one.
  B_BEFORE_A="$(psql_as rrpc_probe -c "SELECT count(*) FROM pg_stat_activity
    WHERE pid = $A_BACKEND AND state = 'active' AND query LIKE '%pg_sleep%'")"
  wait "$A_PID"; A_STATUS=$?; A_PID=""
}

companies() {  # $1 = pair number
  psql_as rrpc_probe -c "SELECT count(*) FROM public.organization_companies oc
    JOIN public.organizations o ON o.id = oc.org_id WHERE o.slug = 'rrpc-$TAG-p$1'"
}

# ---------------------------------------------------------------- P1: same company, twice
P1_PAYLOAD='{"external_company_id":"same-co","name":"Same Co"}'
read -r P1_ORG _ <"$TMP/p1a.cred"
run_pair p1 "$(api_sql 1a provision_company "$P1_PAYLOAD")" "$(api_sql 1b provision_company "$P1_PAYLOAD")" \
  advisory "$P1_ORG"
N="$(companies 1)"
echo "P1: A exit=$A_STATUS, B exit=$B_STATUS, B seen blocked by A (required lock)=$WAIT_PROVEN, companies=$N"
if [ "$A_STATUS" -eq 99 ]; then
  UNVERIFIED=1
elif [ "$B_BEFORE_A" -eq 1 ]; then
  echo "P1 FAIL: B finished while A still held its transaction, so B did not wait for A"
  cat "$TMP/p1.b"
  FAILED=1
elif [ "$N" != "1" ] || [ "$A_STATUS" -ne 0 ] || [ "$B_STATUS" -ne 0 ] ||
     ! grep -q '"created": true' "$TMP/p1.a" || ! grep -q '"created": false' "$TMP/p1.b"; then
  echo "P1 FAIL: expected 1 company, A created=true and B created=false, both succeeding. A then B:"
  cat "$TMP/p1.a" "$TMP/p1.b"
  FAILED=1
elif [ "$WAIT_PROVEN" -ne 1 ]; then
  echo "P1 NOT VERIFIED: B was never observed waiting on A"
  UNVERIFIED=1
else
  echo "P1 PASS"
fi

# ---------------------------------------------------------------- P2: two companies, ceiling 1
read -r P2_ORG _ <"$TMP/p2a.cred"
run_pair p2 "$(api_sql 2a provision_company '{"external_company_id":"co-a","name":"Co A"}')" \
  "$(api_sql 2b provision_company '{"external_company_id":"co-b","name":"Co B"}')" advisory "$P2_ORG"
N="$(companies 2)"
echo "P2: A exit=$A_STATUS, B exit=$B_STATUS, B seen blocked by A (required lock)=$WAIT_PROVEN, companies=$N"
if [ "$A_STATUS" -eq 99 ]; then
  UNVERIFIED=1
elif [ "$B_BEFORE_A" -eq 1 ]; then
  echo "P2 FAIL: B finished while A still held its transaction, so B did not wait for A"
  cat "$TMP/p2.b"
  FAILED=1
elif [ "$N" != "1" ] || [ "$A_STATUS" -ne 0 ] || [ "$B_STATUS" -eq 0 ] ||
     ! grep -q 'company_ceiling_reached' "$TMP/p2.b"; then
  echo "P2 FAIL: expected exactly 1 company and B refused company_ceiling_reached. A then B:"
  cat "$TMP/p2.a" "$TMP/p2.b"
  FAILED=1
elif [ "$WAIT_PROVEN" -ne 1 ]; then
  echo "P2 NOT VERIFIED: B was never observed waiting on A"
  UNVERIFIED=1
else
  echo "P2 PASS"
fi

# ---------------------------------------------------------------- P3: revoke vs in-flight call
read -r P3_ORG P3_TOK <"$TMP/p3a.cred"
P3_CRED="$(psql_as rrpc_probe -c "SELECT public.org_resolve_credential('$P3_TOK')")"
# A holds the GATE itself, not a full org_api call. org_api's audit insert has an FK to the credential,
# and that FK check takes FOR KEY SHARE on the credential row, which also blocks a revoke's FOR UPDATE.
# Through org_api, a revoke would wait even with the gate's own FOR SHARE removed, so the pair could
# not see the lock it exists to test (measured: that mutation passed P3 when A called org_api).
run_pair p3 "SELECT public.org_assert_access('$P3_CRED', '$P3_ORG', NULL, 'org:read', 'list_companies');
" "SELECT public.org_revoke_credential('$P3_CRED');
" any
psql_as rrpc_probe -v ON_ERROR_STOP=1 >"$TMP/p3.after" 2>&1 <<SQL
$(api_sql 3a list_companies '{}')
SQL
AFTER_STATUS=$?
echo "P3: A exit=$A_STATUS, B exit=$B_STATUS, B seen blocked by A (required lock)=$WAIT_PROVEN, after-revoke exit=$AFTER_STATUS"
if [ "$A_STATUS" -eq 99 ]; then
  UNVERIFIED=1
elif [ "$B_BEFORE_A" -eq 1 ]; then
  echo "P3 FAIL: B finished while A still held its transaction, so B did not wait for A"
  cat "$TMP/p3.b"
  FAILED=1
elif [ "$A_STATUS" -ne 0 ]; then
  echo "P3 FAIL: the in-flight access check did not complete:"
  cat "$TMP/p3.a"
  FAILED=1
elif [ "$B_STATUS" -ne 0 ] || ! grep -qx 't' "$TMP/p3.b"; then
  echo "P3 FAIL: the revoke did not succeed (expected t):"
  cat "$TMP/p3.b"
  FAILED=1
elif [ "$AFTER_STATUS" -eq 0 ] || ! grep -q 'org_access_denied' "$TMP/p3.after"; then
  echo "P3 FAIL: a call after the revoke committed was not refused org_access_denied:"
  cat "$TMP/p3.after"
  FAILED=1
elif [ "$WAIT_PROVEN" -ne 1 ]; then
  echo "P3 NOT VERIFIED: the revoke was never observed waiting on the in-flight call"
  UNVERIFIED=1
else
  echo "P3 PASS"
fi

if [ "$FAILED" -ne 0 ]; then
  exit 1
fi
if [ "$UNVERIFIED" -ne 0 ]; then
  exit 2
fi
echo "RACE PASS: P1, P2 and P3"
exit 0
