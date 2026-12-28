#!/usr/bin/env bash
# SMI-7372 (SMI-6636 Wave 1a, plan D5) -- org credential rejection smoke check.
#
# Checks:
#   check_public_endpoint_rejects_org_credential -- send a junk org credential
#       (sk_org_ prefix, random body) as X-API-Key to the public skills-search
#       endpoint; assert HTTP 401 and a body naming the typed reason
#       org_credential_not_accepted. Before SMI-7372 this request was silently
#       served at trial limits (HTTP 200), so a 200 here means the guard in
#       _shared/auth-middleware.ts is not deployed or not reached. The existing
#       sk_live_ probe (website.sh check_skills_search_usage_counter) covers
#       the personal-key path, so together they tell the two kinds apart.
#
# The credential is generated per run and is not a real key: no org owns it,
# and the server rejects it on prefix alone before any lookup.

# shellcheck shell=bash
# shellcheck source=scripts/smoke-prod/lib.sh
SMOKE_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
. "$SMOKE_LIB_DIR/lib.sh"

SMOKE_ORG_SUPABASE_URL="${SUPABASE_URL:-}"

check_public_endpoint_rejects_org_credential() {
  if [ -z "$SMOKE_ORG_SUPABASE_URL" ]; then
    smoke_warn "SUPABASE_URL not set -- skipping org credential check"
    report_fail "edge-fn-org-credential" "check_public_endpoint_rejects_org_credential" \
      "" "SUPABASE_URL" "unset"
    return 1
  fi

  local url="${SMOKE_ORG_SUPABASE_URL}/functions/v1/skills-search?category=testing&limit=1"
  local junk t0 t1 ms resp status body
  junk="sk_org_smoke$(openssl rand -hex 20)"
  t0=$(now_ms)
  resp=$(with_retry http_body GET "$url" -H "X-API-Key: ${junk}") || true
  t1=$(now_ms)
  ms=$((t1 - t0))
  # Split "STATUS\nBODY" with parameter expansion, not a pipe (SMI-7365).
  status=${resp%%$'\n'*}
  body=${resp#*$'\n'}
  [ "$body" = "$resp" ] && body=""

  if [ "$status" != "401" ]; then
    report_fail "edge-fn-org-credential" "check_public_endpoint_rejects_org_credential" \
      "$url" "401" "$status" "$ms"
    return 1
  fi

  if ! assert_contains "$body" 'org_credential_not_accepted' "org-credential-typed-reason"; then
    report_fail "edge-fn-org-credential" "check_public_endpoint_rejects_org_credential" \
      "$url" 'body contains org_credential_not_accepted' "${body:0:120}" "$ms"
    return 1
  fi

  report_pass "edge-fn-org-credential" "check_public_endpoint_rejects_org_credential" "$url" "$ms"
  return 0
}
