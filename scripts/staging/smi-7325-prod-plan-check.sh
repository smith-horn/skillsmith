#!/bin/sh
# SMI-7325: run the READ-ONLY plan gate (smi-7325-prod-plan-check.sql) against PROD (not staging) through the
# session pooler.
# The SQL runs in one BEGIN READ ONLY ... ROLLBACK transaction, so it cannot write. Refuses unless the prod ref is
# the expected one. Run only after the SMI-7325 migration and the out-of-band index are on prod.
set -eu
REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
SQL_FILE="$REPO_ROOT/scripts/staging/smi-7325-prod-plan-check.sql"
[ -f "$SQL_FILE" ] || { echo "REFUSING: $SQL_FILE not found." >&2; exit 1; }

varlock run -- sh -c '
  set -eu
  if [ "${SUPABASE_PROJECT_REF:-}" != "vrcnzpmndtroqxxoqkzy" ]; then
    echo "REFUSING: SUPABASE_PROJECT_REF is not the prod ref." >&2; exit 1
  fi
  "$2"/scripts/pooler-psql-session.sh -v ON_ERROR_STOP=1 < "$1"
' _ "$SQL_FILE" "$REPO_ROOT"
