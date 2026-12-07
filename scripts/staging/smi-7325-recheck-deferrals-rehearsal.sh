#!/bin/sh
# SMI-7325: run the recheck-deferrals rehearsal against STAGING only (modelled on
# scripts/staging/smi-5949-approval-gate-rls-boundary.sh). Runs through the SESSION pooler: the script uses
# PREPARE / SET LOCAL plan_cache_mode, which need one session across statements. Refuses unless the staging ref and
# password are set; passes the ref in as :confirm_ref so the SQL's own gate can refuse a prod run.
set -eu
REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
SQL_FILE="$REPO_ROOT/scripts/staging/smi-7325-recheck-deferrals-rehearsal.sql"
if [ ! -f "$SQL_FILE" ]; then
  echo "REFUSING: $SQL_FILE not found." >&2
  exit 1
fi

varlock run -- sh -c '
  set -eu
  if [ "${STAGING_SUPABASE_PROJECT_REF:-}" = "" ]; then
    echo "REFUSING: STAGING_SUPABASE_PROJECT_REF is not set." >&2; exit 1
  fi
  if [ "${STAGING_SUPABASE_DB_PASSWORD:-}" = "" ]; then
    echo "REFUSING: STAGING_SUPABASE_DB_PASSWORD is not set." >&2; exit 1
  fi
  cat "$1" \
    | SUPABASE_PROJECT_REF="$STAGING_SUPABASE_PROJECT_REF" \
      SUPABASE_DB_PASSWORD="$STAGING_SUPABASE_DB_PASSWORD" \
      "$2"/scripts/pooler-psql-session.sh -v ON_ERROR_STOP=1 \
                                  -v confirm_ref="$STAGING_SUPABASE_PROJECT_REF"
' _ "$SQL_FILE" "$REPO_ROOT"
