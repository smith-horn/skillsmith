# Deployment Guide

Supabase Edge Function deployment, CORS configuration, and website deployment.

## Edge Function Deployment

```bash
npx supabase functions deploy <function-name> --no-verify-jwt  # Anonymous/internal auth
npx supabase functions deploy <function-name>                   # Gateway JWT validation
```

**Run those `npx` lines only where `node_modules` holds the pinned CLI** (the main checkout after its dependency refresh). Anywhere else, `npx` downloads the latest Supabase CLI instead of the `package.json` pin. On 2026-11-16 that pulled in 3.x and broke every deploy (SMI-7223). For a manual deploy, prefer the script CI uses. It refuses to run unless the CLI matches the pin, and it never downloads one:

```bash
./scripts/deploy-edge-functions.sh --project-ref <ref> --functions <name1,name2>
```

### Functions Requiring `--no-verify-jwt`

These functions bypass Supabase gateway JWT validation and handle auth internally:

```bash
# Anonymous functions (no auth required)
npx supabase functions deploy early-access-signup --no-verify-jwt
npx supabase functions deploy contact-submit --no-verify-jwt
npx supabase functions deploy stats --no-verify-jwt
npx supabase functions deploy skills-search --no-verify-jwt
npx supabase functions deploy skills-get --no-verify-jwt
npx supabase functions deploy skills-recommend --no-verify-jwt
npx supabase functions deploy stripe-webhook --no-verify-jwt
npx supabase functions deploy checkout --no-verify-jwt
npx supabase functions deploy events --no-verify-jwt

# Authenticated functions with internal JWT validation
npx supabase functions deploy generate-license --no-verify-jwt
npx supabase functions deploy regenerate-license --no-verify-jwt
npx supabase functions deploy create-portal-session --no-verify-jwt
npx supabase functions deploy list-invoices --no-verify-jwt
```

**Why `--no-verify-jwt`**: The Supabase gateway rejects user JWTs from the frontend auth flow. These functions validate tokens internally using `supabase.auth.getUser()`. See SMI-1906.

**Note**: `verify_jwt` is also configured in `supabase/config.toml` for local development. Production deployments require the `--no-verify-jwt` flag explicitly.

### Adding New Edge Functions

When creating a new edge function:

1. Add `[functions.<name>]` with `verify_jwt = false` to `supabase/config.toml` (anonymous functions only)
2. Add deploy command to the CLAUDE.md deploy list and the list above
3. Add function name to `NO_VERIFY_JWT_FUNCTIONS` in `scripts/audit-standards.mjs` (anonymous only)
4. **Add to `.surfaces-allowlist.txt` or `surfaces.json`** — `audit:standards` Check 36 will warn if you skip this. Cron-only/internal functions belong in `.surfaces-allowlist.txt` with a rationale comment; user-facing functions belong in `surfaces.json`. Omitting this step requires a follow-up PR to fix the warning.

CI will fail if any anonymous function is missing from `config.toml` or CLAUDE.md.

### Supabase Admin API (GoTrue v2)

Gotchas when using `POST/PUT /auth/v1/admin/users` (e.g., provisioning smoke test accounts):

| Operation | Method | Path | Notes |
|-----------|--------|------|-------|
| Create user | POST | `/auth/v1/admin/users` | Use `email_confirm: true` to skip email verification |
| Update user (set password, metadata) | **PUT** | `/auth/v1/admin/users/{id}` | **PATCH returns 405** — GoTrue v2 uses PUT |
| Sign in (get JWT) | POST | `/auth/v1/token?grant_type=password` | Use `email` + `password` in JSON body |

**OTP magic links are browser-only**: `POST /auth/v1/admin/generate_link` returns a redirect URL that terminates at the app's `/auth/confirm` page (302 → browser flow). The `hashed_token` is at the top level of the response, not inside `properties`. This flow cannot be used for server-side JWT exchange — use email+password credentials instead.

**Smoke test credential pattern**: Generate passwords with Python `secrets.token_urlsafe(24)` and write directly to `.env` — never `echo $PASSWORD` or print in curl output. Set via `PUT /auth/v1/admin/users/{id}` with `{ "password": "..." }` in the JSON body.

### Auto-Deploy on Merge (SMI-4256)

Edge functions are automatically deployed when changes to `supabase/functions/**` merge to main via `deploy-edge-functions.yml`.

**How it works**:

1. Path filter triggers on `supabase/functions/**` changes to `main`
2. `git diff HEAD~1 HEAD` detects which function directories changed
3. Only changed functions deploy (not all 25)
4. `_shared/` changes trigger a full deploy of all functions
5. Post-deploy verification via `validate-edge-functions.sh --check-deployment`
6. Failure alerts sent to `alert-notify` edge function

**Manual triggers**:

```bash
# Deploy a specific function
gh workflow run deploy-edge-functions.yml -f function_name=health

# Deploy all 31 functions
gh workflow run deploy-edge-functions.yml -f deploy_all=true
```

**Troubleshooting**:

- **Workflow not triggering**: Verify `supabase/functions/**` path filter matches the changed files. Git-crypt encryption does not affect path matching.
- **git-crypt unlock failure**: `GIT_CRYPT_KEY` secret must be set. Without it, the workflow hard-fails (encrypted blobs cannot be deployed).
- **Secret rotation**: `SUPABASE_ACCESS_TOKEN` is a Supabase Management API personal access token. Rotate via Supabase dashboard > Account > Access Tokens. Update GitHub secret: `varlock run -- sh -c 'echo "$SUPABASE_ACCESS_TOKEN" | gh secret set SUPABASE_ACCESS_TOKEN'`.

**Rollback**: `git revert <merge-sha> && git push origin main` triggers a re-deploy of the previous function version. For immediate recovery, use `gh workflow run deploy-edge-functions.yml -f deploy_all=true` after the revert lands on main.

## CORS Configuration (SMI-1904)

Configured in `supabase/functions/_shared/cors.ts`:

| Origin Type | Handling |
|-------------|----------|
| Production domains | Always allowed (`skillsmith.app`, `skillsmith.dev`) |
| Vercel preview URLs | Auto-allowed via pattern (`*-smithhorngroup.vercel.app`) |
| Localhost | Always allowed for development |
| Custom domains | Add via `CORS_ALLOWED_ORIGINS` env var |

### Adding Custom Origins

Set in Supabase Dashboard (Edge Functions > Secrets):

```text
CORS_ALLOWED_ORIGINS=https://custom.example.com,https://staging.skillsmith.app
```

Or via CLI:

```bash
npx supabase secrets set CORS_ALLOWED_ORIGINS="https://custom.example.com"
```

## Website Deployment

```bash
cd packages/website && vercel --prod
```

### `vercel.json` ownership (SMI-4641)

Two `vercel.json` files coexist by design — they target different cwd contexts:

| File | Read by | `buildCommand` shape | `outputDirectory` |
|------|---------|----------------------|-------------------|
| `vercel.json` (repo root) | Vercel's git-integrated deploy (project `rootDirectory=null`); `<projectRoot>` resolves to repo root | `npm run build && rm -rf .vercel/output && mkdir -p .vercel && cp -r packages/website/.vercel/output .vercel/output` — postbuild copy required because the @astrojs/vercel adapter writes to `packages/website/.vercel/output/` but `vercel build` reads from `<projectRoot>/.vercel/output/` | unset (preferred — buildCommand materializes BOA) |
| `packages/website/vercel.json` | Manual `cd packages/website && vercel --prod`; `<projectRoot>` resolves to `packages/website/` | `npm run build` — local CLI's `vercel build` runs with cwd=packages/website/, BOA path matches | unset (CLI auto-detects) |

**Invariants** (enforced by `audit-standards.mjs` §38, see `scripts/audit-vercel-sync-helpers.mjs`):

- `framework`, `installCommand`, `redirects`, `headers` MUST be byte-identical across the two files (else preview/staging and prod ship divergent CSP/redirects).
- `buildCommand` and `outputDirectory` are ALLOWED to differ (different cwd contexts).
- If set, `outputDirectory` must be a non-empty relative POSIX path with no `..` segments and no backslashes.

**Why the postbuild copy?** Vercel's git-integrated path wraps `buildCommand` inside its own `vercel build`, which always reads BOA from `<projectRoot>/.vercel/output/`. The `outputDirectory` field is silently ignored when `vercel build` produces its own BOA artifact. Pre-SMI-4641, this manifested as 0-byte deployments going green (`builds: []`, `routes: []`) and Vercel's auto-promote replacing a working deployment with an empty one. See `docs/internal/retros/2026-05-01-smi-4641-www-404-fallout.md`.

**Always-on smoke canary** (SMI-4641): `scripts/smoke-prod/surfaces.json#website-homepage-canary` fires on every push to main with `always_run: true` and `trigger_globs: []`. The trigger-glob-gated `website-homepage` surface is retained for richer assertions when website source paths actually change.

Public docs at [skillsmith.app/docs](https://skillsmith.app/docs):

| Page | Path |
|------|------|
| Overview | `/docs` |
| Getting Started | `/docs/getting-started` |
| Quickstart | `/docs/quickstart` |
| CLI Reference | `/docs/cli` |
| MCP Server | `/docs/mcp-server` |
| VS Code Extension | `/docs/vscode-extension` |
| API Reference | `/docs/api` |
| Security | `/docs/security` |
| Quarantine | `/docs/quarantine` |
| Trust Tiers | `/docs/trust-tiers` |
| Dependencies | `/docs/dependencies` |
| Cross-machine Inventory | `/docs/inventory` |
| FAQ | `/docs/faq` |
| Tutorials (index + discover, evaluate, install-and-use, maintain, author, govern, retire) | `/docs/tutorials`, `/docs/tutorials/<name>` |

Contact form at `/contact` supports `?topic=` param. `/verify` redirects to `/contact?topic=verification`.

## MCP Registry

See [mcp-registry.md](mcp-registry.md) for publishing workflow, version bumping, and CI setup.

## Google Cloud Platform (SMI-2454, SMI-2509)

### Organization Structure

```text
smithhorn.ca (GCP Organization)
└── skillsmith (GCP Project)
    └── skillsmith-analytics (Service Account)
```

**All values stored in `.env`** via Varlock. Reference env var names — never hardcode values.

### Environment Variables

| Env Var | Description | Sensitive | Source |
|---------|-------------|-----------|--------|
| `GCP_PROJECT_ID` | GCP project identifier | No | GCP Console → Project Settings |
| `GCP_PROJECT_NUMBER` | GCP project number (used in WIF path) | No | GCP Console → Project Settings |
| `GCP_SERVICE_ACCOUNT` | Service account email | No | IAM & Admin → Service Accounts |
| `GCP_WIF_PROVIDER` | Full WIF provider resource name | No | IAM → Workload Identity Federation |
| `GA4_PROPERTY_ID` | GA4 property (format: `properties/NNNNN`) | No | GA4 Admin → Property Settings |
| `GA4_MEASUREMENT_ID` | GA4 web stream (format: `G-XXXXXXXXXX`) | No | GA4 Admin → Data Streams |
| `GA4_API_SECRET` | Measurement Protocol secret | **Yes** | GA4 Admin → Data Streams → API Secrets |

### Workload Identity Federation (WIF)

GitHub Actions authenticates to GCP without stored secrets. OIDC tokens are exchanged for short-lived credentials.

**Auth flow**: GitHub OIDC → WIF Pool (`github-actions`) → Provider (`github`) → Service Account impersonation → API access

**Security constraints**:

- WIF provider attribute condition: `assertion.repository == "smith-horn/skillsmith"`
- Only GitHub Actions from `smith-horn/skillsmith` can impersonate the service account

### Enabled APIs

| API | Purpose |
|-----|---------|
| Google Analytics Data API (`analyticsdata.googleapis.com`) | GA4 reporting queries |
| Google Search Console API (`searchconsole.googleapis.com`) | Index coverage, search performance |

### Service Account Permissions

| Service | Role | Granted Where |
|---------|------|---------------|
| GA4 | Viewer | GA4 Admin → Property Access Management |
| Google Search Console | Full / Restricted | GSC → Settings → Users and permissions |

### GitHub Repository Variables

Set via Settings → Secrets and variables → Actions → Variables:

| Variable | Maps to `.env` |
|----------|----------------|
| `GCP_PROJECT_ID` | `GCP_PROJECT_ID` |
| `GCP_WIF_PROVIDER` | `GCP_WIF_PROVIDER` |
| `GCP_SERVICE_ACCOUNT` | `GCP_SERVICE_ACCOUNT` |
| `GA4_PROPERTY_ID` | `GA4_PROPERTY_ID` |

### Google Search Console (SMI-2509)

**Property**: `skillsmith.app` (Domain property preferred) or `https://www.skillsmith.app/` (URL-prefix)

**Sitemap**: `https://www.skillsmith.app/sitemap-index.xml` (34 URLs, auto-generated by Astro)

- Referenced in `robots.txt` line 57
- Submitted via GSC → Sitemaps → Add

**Verification checklist**:

- [ ] Property verified (DNS or meta tag)
- [ ] Service account added as user in GSC
- [ ] Sitemap submitted and crawled
- [ ] Coverage report reviewed (check excluded/errored pages)
- [ ] Rich Results report reviewed (FAQ, Product, SoftwareApplication)

### Local Testing

**Prerequisite (one-time, per human user)**: local impersonation needs your own Google account granted `roles/iam.serviceAccountTokenCreator` directly on the service account — this is separate from the WIF pool→SA binding CI uses, and isn't covered by that binding. Grant it (needs project IAM-admin rights):

```bash
gcloud auth login <you>@smithhorn.ca   # if your normal gcloud session has expired
gcloud iam service-accounts add-iam-policy-binding "$GCP_SERVICE_ACCOUNT" \
  --project="$GCP_PROJECT_ID" \
  --member="user:<you>@smithhorn.ca" \
  --role="roles/iam.serviceAccountTokenCreator"
```

```bash
# Install gcloud CLI (required for local API access)
brew install google-cloud-sdk

# Authenticate with service account impersonation (ADC file — used by client libraries)
varlock run -- sh -c 'gcloud auth application-default login \
  --impersonate-service-account="$GCP_SERVICE_ACCOUNT" \
  --scopes="https://www.googleapis.com/auth/analytics.readonly,https://www.googleapis.com/auth/webmasters.readonly"'

# Verify the ADC file is impersonation-based before trusting it (never cat the whole file — it holds a live refresh token):
jq -r .type ~/.config/gcloud/application_default_credentials.json   # must print: impersonated_service_account
```

**Do not use `gcloud auth application-default print-access-token` for the curl calls below** — for impersonated
credentials it silently ignores the ADC file's recorded scopes and returns a bare `cloud-platform`-scoped token,
which `analyticsdata.googleapis.com` rejects with a 403 `ACCESS_TOKEN_SCOPE_INSUFFICIENT` ("insufficient
authentication scopes"). Use the non-ADC `gcloud auth print-access-token --impersonate-service-account=... --scopes=...`
instead, which mints a correctly-scoped token per call:

```bash
# Test GA4 API query
varlock run -- sh -c 'curl -s -X POST \
  -H "Authorization: Bearer $(gcloud auth print-access-token --impersonate-service-account="$GCP_SERVICE_ACCOUNT" --scopes="https://www.googleapis.com/auth/analytics.readonly")" \
  -H "Content-Type: application/json" \
  -d "{\"dateRanges\":[{\"startDate\":\"7daysAgo\",\"endDate\":\"today\"}],\"metrics\":[{\"name\":\"sessions\"}]}" \
  "https://analyticsdata.googleapis.com/v1beta/$GA4_PROPERTY_ID:runReport"'

# Test GSC API — list sitemaps
varlock run -- sh -c 'curl -s \
  -H "Authorization: Bearer $(gcloud auth print-access-token --impersonate-service-account="$GCP_SERVICE_ACCOUNT" --scopes="https://www.googleapis.com/auth/webmasters.readonly")" \
  "https://searchconsole.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fwww.skillsmith.app/sitemaps"'
```

### GCP Requirements Summary

- GCP project under `smithhorn.ca` organization
- Google Analytics Data API enabled
- Google Search Console API enabled
- Service account with GA4 Viewer role and GSC access
- WIF pool with GitHub OIDC provider (restricted to `smith-horn/skillsmith`)
- `roles/iam.workloadIdentityUser` granted to the WIF pool principal on the service account

## Structured Data Validation (SMI-2525)

### Pre-Deploy (every code PR that touches JSON-LD or schema)

1. Deploy to Vercel preview: `cd packages/website && vercel`
2. Test each changed page with [Google Rich Results Test](https://search.google.com/test/rich-results) using the preview URL
3. Verify schemas render correctly: BlogPosting, BreadcrumbList, SoftwareApplication, Product, FAQPage, HowTo (when applicable)
4. Fix any errors before merging — do not merge PRs with invalid structured data

### Post-Deploy

1. After `vercel --prod`, re-test production URLs with Rich Results Test
2. Check GSC > Enhancements within 24 hours for new errors
3. If errors appear, hotfix immediately — invalid structured data degrades search appearance

### Weekly Review

1. **GSC Enhancements tab**: Check for warnings/errors on all rich result types (FAQ, Product, etc.)
2. **GSC Coverage report**: Verify crawled page count matches sitemap count (currently 34 URLs)
3. **Rich Results status**: Ensure valid items count is stable or increasing

### Notes

- Google deprecated the sitemap ping API (`/ping?sitemap=...`) in 2023 — use GSC for index management
- JSON-LD `<script>` tags in `.astro` files must use the `is:inline` directive
- Blog post pages use `@graph` arrays to combine BlogPosting + BreadcrumbList (+ HowTo when applicable)

## Cloudflare Worker Deploy (SMI-3019)

```bash
npx wrangler deploy --env preview   # Preview environment
npx wrangler deploy                 # Production
```

Worker: `skillsmith-homepage-ab` — stateless edge A/B traffic split for `skillsmith.app/` and `www.skillsmith.app/`.

Adjust weights without redeploy: Cloudflare dashboard → Workers → skillsmith-homepage-ab → Settings → Variables → `AB_HOME_WEIGHTS` (format: `"80,10,10"`).

### Post-Deploy Verification (SMI-3034)

Run all four curl scenarios after every Worker or website deploy. All four must pass.

```bash
# 1. Fresh visit — must receive exactly one Set-Cookie
curl -sv https://www.skillsmith.app/ 2>&1 | grep -i 'set-cookie\|x-ab-variant'

# 2. Return visit variant-a — must receive NO Set-Cookie
curl -sv -H 'Cookie: sk_ab_variant=variant-a' https://www.skillsmith.app/ 2>&1 | grep -i 'set-cookie\|x-ab-variant'

# 3. Return visit variant-b — must receive NO Set-Cookie
curl -sv -H 'Cookie: sk_ab_variant=variant-b' https://www.skillsmith.app/ 2>&1 | grep -i 'set-cookie\|x-ab-variant'

# 4. Return visit control — must receive NO Set-Cookie
curl -sv -H 'Cookie: sk_ab_variant=control' https://www.skillsmith.app/ 2>&1 | grep -i 'set-cookie\|x-ab-variant'
```

Expected output per scenario:

| Scenario | `set-cookie` in response | `x-ab-variant` in response |
|---|---|---|
| Fresh visit | Yes — `sk_ab_variant=<variant>; Max-Age=604800; Domain=.skillsmith.app` | Yes |
| Return variant-a | **None** | `variant-a` |
| Return variant-b | **None** | `variant-b` |
| Return control | **None** | `control` |

A `set-cookie` on a return visit means the middleware freshly assigned a variant — indicates the Astro rewrite is not forwarding the Cookie header. See ADR-111 and SMI-3032.

---

## Staging Verification (ADR-108)

Preview deployments are protected by Vercel's deployment protection. To test staging programmatically:

1. **Generate bypass secret**: Vercel Dashboard > Project > Settings > Deployment Protection > Protection Bypass for Automation
2. **Store in `.env`**: `VERCEL_AUTOMATION_BYPASS_SECRET=<secret>` (already in `.env.schema`)
3. **First request includes bypass**: `?x-vercel-protection-bypass=SECRET&x-vercel-set-bypass-cookie=samesitenone`
4. **Subsequent requests**: Cookie auto-sent, no query param needed

### Dev-Browser Testing Pattern

```bash
cd ~/.claude/skills/dev-browser && \
  VERCEL_AUTOMATION_BYPASS_SECRET="$(grep '^VERCEL_AUTOMATION_BYPASS_SECRET=' /path/to/.env | cut -d= -f2-)" \
  bun x tsx <<'SCRIPT'
import { connect } from './src/client.ts';
const client = await connect('http://localhost:9222');
const page = await client.page('default');
await page.goto(`https://PREVIEW_URL/?x-vercel-protection-bypass=${process.env.VERCEL_AUTOMATION_BYPASS_SECRET}&x-vercel-set-bypass-cookie=samesitenone`, { waitUntil: 'networkidle0' });
// ... test assertions
SCRIPT
```

### Deploy + Verify Workflow

```bash
cd packages/website && npx vercel          # Deploy staging preview
# Test with dev-browser (bypass auth wall)
cd packages/website && vercel --prod       # Deploy to production after verification
```

## Monitoring & Alerts

### Scheduled Jobs

Authoritative table (extracted from CLAUDE.md per SMI-4828; the inline CLAUDE.md table is a 4-row high-cadence subset):

| Job | Schedule | Function |
|-----|----------|----------|
| Skill Indexer | Maintenance 00:00 UTC, recheck 03:00 UTC (SMI-5166), discovery in three hourly phase slots per 6h cycle at 06/07/08, 12/13/14 and 18/19/20 UTC (SMI-4870); `.github/workflows/indexer.yml` `schedule:` is the source of truth | `indexer` |
| Metadata Refresh | Supabase pg_cron `32 2-22/4 * * *` (SMI-7114; `invoke_skills_refresh_metadata()`, explicit 300000 ms pg_net timeout, one `refresh:dispatch` audit row per successful dispatcher run; a run that raises, for example on a missing vault secret, writes none and shows as `failed` in `cron.job_run_details`). GitHub `refresh-metadata.yml` no longer triggers it on a schedule; its `workflow_dispatch` still POSTs the function for manual or dry runs | `skills-refresh-metadata` |
| Refresh Observer (SMI-7114) | GitHub `refresh-metadata.yml` schedule, every 4h :30 (never retired: a different scheduler from the pg_cron trigger it watches) | `scripts/ci/refresh-observer.sh` reads `refresh_metadata_health()` and alerts `refresh_unhealthy` on `stale` / `dispatch_stale` (9h) or `failures`; writes a `refresh:observer` heartbeat only after a fully successful run |
| Refresh Response Harvester (SMI-7114) | Hourly at :43 (`43 * * * *`) | Supabase pg_cron (`harvest_refresh_dispatch_results()`): copies pg_net responses for refresh dispatches and dead-man alerts into durable `refresh:dispatch_result` / `refresh:observer_dead_alert_result` rows inside pg_net's 6h TTL |
| Refresh Observer Dead-man (SMI-7114) | Hourly at :17 (`17 * * * *`) | Supabase pg_cron (`check_refresh_observer_heartbeat()`): alerts `refresh_observer_dead` via vault credentials when the latest `refresh:observer` heartbeat is older than 16h; silent until the first heartbeat exists (owner step M7) |
| Backfill Autochain resume, fallback tick (SMI-7121, SMI-7142) | `3,23,43 1,4,9,10,15,16,21,22 * * *` (three ticks in each hour that has open busy-window minutes) | GitHub Actions `schedule` trigger of `indexer-backfill-autochain.yml`, now the **fallback** resumer (GitHub delivers a fraction of its scheduled runs; the primary is the pg_cron row below). A resume, however triggered, reconciles consumed markers, then inside a window resumes the single live deferral marker (claim, then dispatch, then a post-dispatch reconcile of its own claim). Stops quietly under either kill switch (`BACKFILL_AUTOCHAIN_DISABLE=1` or `BACKFILL_KILL_SWITCH=1`) and yields quietly to a live link. Its independent monitor is the pg_cron watcher `check_backfill_autochain_markers()` (rows below). Runbook: [backfill-autochain-handover.md](../../docs/internal/runbooks/backfill-autochain-handover.md) section 8 |
| Backfill Autochain Resume Dispatcher (SMI-7142) | `3,23,43 1,4,9,10,15,16,21,22 * * *` (the same literal as the fallback row above; a test pins the two) | Supabase pg_cron job `backfill-autochain-resume` (`invoke_backfill_autochain_resume()`): when this project holds a due deferral marker (an `open` one whose `next_window_utc` has passed, or a `consumed` one with no dispatched run that is over 5 minutes old) it POSTs a `workflow_dispatch` (`mode=resume`, `verify_only=false`, `resume_source=pg_cron-<env>`) to `indexer-backfill-autochain.yml` through pg_net with the Vault PAT `backfill_autochain_dispatch_pat`; otherwise it sends and writes nothing. One shared PAT in the prod and staging Vault, Actions: Read and write on this repo only. Vault kill switch `SKILLSMITH_BACKFILL_AUTOCHAIN_RESUME_DISABLE` silences only the dispatcher (registered in [guards-and-opt-outs.md](../../docs/internal/process/guards-and-opt-outs.md)). Failures alert as `indexer_backfill_autochain_resume_dispatch_failed` (runbook section 8.7) |
| Backfill Autochain Marker Watcher (SMI-7121) | Hourly at :29 (`29 * * * *`) | Supabase pg_cron (`check_backfill_autochain_markers()`): alerts `indexer_backfill_autochain_stalled` for an open deferral marker older than 12h, `indexer_backfill_autochain_unreconciled` for a consumed, undispatched marker older than 1h, and `indexer_backfill_autochain_resume_dispatch_failed` for a failing or unsendable resume dispatch, or one with no pg_net response after 1h, in the last 3h (SMI-7142). Deduped per marker and kind on delivery; a marker row held by another session alerts only past threshold + 12h (`row_locked`). Inert until the autochain is enabled at the M3 handover (`BACKFILL_AUTOCHAIN_DISABLE=1` stops every tick and link from writing markers). Vault kill switch `SKILLSMITH_BACKFILL_AUTOCHAIN_WATCH_DISABLE` (registered in [guards-and-opt-outs.md](../../docs/internal/process/guards-and-opt-outs.md)) |
| Backfill Autochain Silent-stop Detector (SMI-7167, ADR-183) | Hourly at :38 (`38 * * * *`) | Supabase pg_cron (`check_backfill_autochain_silent_stop()`): alerts `indexer_backfill_autochain_silent_stop` when a backfill run the autochain dispatched has no link that finished green by its deadline (30 min after its latest checkpoint, else 12 h), and `indexer_backfill_autochain_dispatch_ambiguous` when a prepared dispatch never resolved (30 min); re-pages daily until a green link for that run or an ack (runbook 8.8). Inert in driver mode and in the staging DB. Vault kill switch `SKILLSMITH_BACKFILL_AUTOCHAIN_SILENT_STOP_DISABLE` |
| Ops Report | Monday 9 AM UTC | `ops-report` |
| Weekly Coverage Report (SMI-4963) | Monday 10 AM UTC (`coverage-report.yml`; `schedule:` enabled via follow-up commit). Deploy: `npx supabase functions deploy coverage-report` (no `--no-verify-jwt`) | `coverage-report` |
| Quality Outreach | Manual (beta) | `skills-outreach` |
| Expire Complimentary | Daily 3 AM UTC | GitHub Actions (`expire-complimentary.yml`) |
| Quota Monitor | Hourly | Supabase pg_cron (`invoke_quota_monitor()`) |
| Weekly Analytics | Monday 9 AM UTC | GitHub Actions (`analytics-report.yml`) |
| Billing Monitor | Monday 9 AM UTC | GitHub Actions |
| Edge Function Deploy | On merge to main | GitHub Actions (`deploy-edge-functions.yml`) |
| Device-login round-trip e2e | Nightly 06:00 UTC + paths-filtered PR (SMI-4460) | GitHub Actions (`device-login-roundtrip.yml`) |
| Device-login audit_logs cleanup | Sundays 04:00 UTC (SMI-4460) | GitHub Actions (`device-login-roundtrip-cleanup.yml`) |
| Skillsmith Scheduled Audit (Enterprise governance pass) | On-demand via `runScheduledScan` (SMI-4590); deep + un-filtered findings | `@skillsmith/enterprise/audit` (`runScheduledScan`); idempotent within `SKILLSMITH_SCHEDULED_AUDIT_CACHE_MIN` (default 5 min) |
| Session-start audit hook (Team/Enterprise) | Per session start, debounced 24h (SMI-4590) | `scripts/session-start-audit.sh` → `scripts/lib/session-start-audit-helper.ts`; tier-gated render (Free/Individual silent) |
| Chronic-red monitor | Daily 14:00 UTC | `chronic-red-monitor.yml` — detect non-required workflows that have failed N consecutive main-branch runs; post `alert-notify` per regression (SMI-4974) |
| Status Page Check (SMI-5752) | Every 5 min (`*/5 * * * *`) | Supabase pg_cron (`invoke_status_check()`) → `status-check` |
| Status Page Daily Rollup (SMI-5752) | Daily 00:15 UTC | Supabase pg_cron (`compute_status_daily_rollups()`) |
| Status Page Checks Purge (SMI-5752) | Daily 00:20 UTC | Supabase pg_cron (`purge_status_checks()`) — drops `status_checks` rows older than 100 days |
| Release Cadence Heartbeat (SMI-6052) | Daily 12:50 UTC | Supabase pg_cron (`invoke_release_cadence_heartbeat_monitor()`) → `release-cadence-heartbeat-monitor` — checks GitHub Actions run history for the most recent qualifying successful `release-cadence.yml` run, alerts via `alert-notify` when none in the last 8 days; deliberately outside GitHub Actions' own scheduler |
| `prod-deploy-cancel-monitor` (SMI-6208) | Every 30 min (`*/30 * * * *`) | GitHub Actions (`prod-deploy-cancel-monitor.yml`) — detects a cancelled `Approve Production Deploy` job in `website-deploy-staging.yml` (the job that actually sits `waiting` for required-reviewer approval, under the two-job `approve-gate` + `deploy-production` split confirmed necessary by a live test on 2026-08-27; approval-gate or mid-deploy cancellation, upstream-verified) and files a deduped GitHub Issue; shadow-default until the Open Question 2 soak criterion is met |
| Registry Audit Volume Monitor (SMI-7050) | Hourly at :12 (`12 * * * *`) | Supabase pg_cron (`invoke_registry_audit_volume_monitor()`) → `registry-audit-volume-monitor` — flags any actor above 200 client-reported `private_registry:*` audit rows in a closed UTC hour (ADR-178 property 5); per-actor claim-before-delivery dedup (at-most-once, 24h), shadow-default (`SKILLSMITH_REGISTRY_AUDIT_VOLUME_ALERT_SHADOW`), writes one `registry_audit:volume.checked` row per run, self-monitors its own cadence |
| Vacuum Overdue Monitor (SMI-7348) | Hourly at :37 (`37 * * * *`) | Supabase pg_cron (`invoke_vacuum_overdue_monitor()`) → `vacuum-overdue-monitor` — reads `vacuum_overdue_stats()` for five watched tables and alerts (`vacuum_overdue`) on a table whose autovacuum is `disabled`, `overdue` (dead rows at least 1.5x the effective trigger) or, for `skills`, past the 60,000 dead-row `ceiling`; per-table claim, deliver, settle dedup (at-most-once, 24h; a definite delivery failure retries next hour), shadow-default (`SKILLSMITH_VACUUM_OVERDUE_ALERT_SHADOW`, only `0` lifts), kill switch `SKILLSMITH_VACUUM_OVERDUE_ALERT_DISABLE`, writes one `db_health:vacuum_overdue.checked` row per run. No dead-man: monitor silence is SMI-7351, with a weekly manual freshness check until then |
| Private Submodule Token Canary (SMI-7345) | Daily 13:41 UTC (`private-submodule-token-canary.yml`, GitHub Actions; also runs on a PR that changes the workflow or `scripts/ci/fetch-private-submodules.sh`) | Runs `fetch-private-submodules.sh canary`: the fetch action's `ls-remote` auth probe against every private remote in `.gitmodules` (only a credential rejection blames the token), then GitHub's `github-authentication-token-expiration` header from `api.github.com/rate_limit`, failing 14 days before expiry (an absent header is reported, not failed). On schedule and dispatch it keeps one `private-submodule-token` issue open while failing and closes it on the next clean run. Does not write to `audit_logs`. |
| Dependency Registry Expiry (SMI-6949) | Daily 09:17 UTC (`dependency-registry-expiry.yml`, GitHub Actions) | Runs `node scripts/check-dependency-registry.mjs` (Check 76), then `npm audit --json --package-lock-only` (pinned flags) and `check-dependency-registry.mjs --reconcile-audit` against its output (acceptances vs the live advisory report; an advisory with no acceptance fails unless an install npm reports as affected by it, per the report's `nodes` looked up in `package-lock.json`, is a production install (not `dev: true`; a `devOptional` install without `dev` is production, because the gate's `--omit=dev` audits it), in which case it is printed as informational and left to the production audit gate, which fails only at high or above, so below-high production advisories appear in the open daily issue's "Informational" section and are enforced by no gate; affected installs that cannot be determined fail closed). Either step can open or update the one deduped `dependency-registry-expiry` issue, for a failure, a crashed check or reconcile, an acceptance inside its 14-day warning window, or an informational production-scope advisory (which does not fail the job); the job closes it only when all of those are absent and exits with the expiry check's status, else the reconcile's. The standing R4 "unpinned" warnings are deliberately not listed. Does not write to `audit_logs` (pure `gh`, no Supabase credentials). |

### Alert Notifications

Alerts sent to `support@smithhorn.ca` via Resend when:

- Indexer workflow fails
- The refresh observer finds refresh stale, its pg_cron dispatch stale, or a failed dispatch or run (`refresh_unhealthy`, SMI-7114)
- The refresh observer's heartbeat is older than 16h (`refresh_observer_dead`, SMI-7114)
- Weekly ops report detects anomalies (static thresholds + week-over-week trends)
- 404/archived repos quarantined immediately during metadata refresh (SMI-2560)

### Monitor details (SMI-7219)

Moved verbatim from CLAUDE.md § Monitoring & Alerts (SMI-7219).

High-cadence: Skill Indexer (maintenance 00:00 UTC + recheck 03:00 UTC + discovery in 3 hourly phase-slots per 6h cycle at 06/07/08, 12/13/14, 18/19/20 UTC per SMI-4870, `indexer`) — beyond the existing `if: failure()`/cancelled coverage, `indexer.yml`'s `Evaluate Result Thresholds` step (SMI-6220) alerts on a *successful* run that's silently degraded (rate-limit bucket exhaustion, a discovery failure-ratio breach, secondary rate-limit pressure, or a recheck prevention-outage signal), the exact "success but degraded" gap SMI-6209 exposed; stateless, shadow-default (`SKILLSMITH_INDEXER_DEGRADED_ALERT_SHADOW`), see [guards-and-opt-outs.md](../../docs/internal/process/guards-and-opt-outs.md). Separately, the `Alert on upstream upsert block` step in `indexer.yml` and `indexer-backfill.yml` (SMI-7113) sends `indexer_upsert_blocked` when Supabase's Cloudflare firewall refuses a skill row it has not refused in the last 48h, whatever the failure ratio and with no shadow mode; see the `indexer_upsert_blocked` Troubleshooting row. Metadata Refresh (`skills-refresh-metadata`: Supabase pg_cron `32 2-22/4 * * *` triggers it, SMI-7114; GitHub `refresh-metadata.yml` every 4h :30 no longer triggers it but runs its independent observer, and an hourly pg_cron dead-man watches that observer; `workflow_dispatch` still triggers a manual run), Quota Monitor (hourly, Supabase pg_cron — SMI-4798; max quota-warning delay is 60 min), Edge Function Deploy (on merge to main, GHA). Public Status Page (SMI-5752): `status-check` every 5 min (`*/5 * * * *`, writes `status_checks`), `status-daily-rollup` daily 00:15 UTC (aggregates the previous UTC day into `status_daily_rollups`), `status-checks-purge` daily 00:20 UTC (drops `status_checks` rows older than 100 days — `status_daily_rollups` is the durable record). Liveness-alert: weekly retrieval-eval cron also runs a telemetry-feed stale-detection backstop that opens a deduped GitHub issue (`telemetry-liveness` label) when the local `retrieval_events` feed hasn't produced a row in >N days (shadow-default). `status-external-prober` (Wave 7, SMI-5756) runs every 10 min (`*/10 * * * *`, GitHub Actions — outside both Supabase and Vercel) probing `status-public` via both the raw prod Supabase ref and `api.skillsmith.app`; opens a deduped `status-external-outage`-labeled GitHub Issue only on a confirmed dual-URL failure, auto-closes on recovery (shadow-default). `scan-coverage-monitor` (SMI-5866) runs daily 21:45 UTC (Supabase pg_cron) measuring a birth-cohort NULL-rate of `skills.security_score` among recently-created rows (not a whole-table ratio — see the plan doc for why), catching the class of write-path silent-discard bug SMI-5849 was; alerts via the existing Resend/`audit_logs` channel, shadow-default (`SCAN_COVERAGE_ALERT_SHADOW`), self-monitors its own cron cadence. `release-cadence-heartbeat-monitor` (SMI-6052) runs daily 12:50 UTC (Supabase pg_cron) checking GitHub Actions run history for the most recent qualifying successful `release-cadence.yml` run (a `schedule` success, or a `workflow_dispatch` success corroborated by an actual same-day PR — excludes dry-runs); alerts via the existing Resend/`audit_logs` channel when none exists in the last 8 days, shadow-default (`SKILLSMITH_RELEASE_CADENCE_HEARTBEAT_SHADOW`); deliberately Supabase pg_cron rather than another GitHub Actions cron, since checking GitHub Actions' own scheduling reliability from a GitHub Actions cron would share the failure class it exists to catch. `sso-domain-reverify` (SMI-6204) runs daily 04:07 UTC (Supabase pg_cron) re-resolving each claimed team's `_skillsmith-verify.<domain>` DNS TXT record; on 3 consecutive failures it clears `team_sso_domains.verified_at` and disables the corresponding GoTrue SAML provider (clearing our own tracking column alone would leave GoTrue still routing logins to that domain), and separately sweeps domain claims still unverified after 7 days. Kill switch: `SKILLSMITH_SSO_DOMAIN_REVERIFY_DISABLE` (edge-function secret) skips the entire run, not just alerting. `indexer-lock-starvation-monitor` (SMI-6209) runs every 30 min (Supabase pg_cron, `5,35 * * * *` — chosen independently of `scan-coverage-monitor`'s own once-daily cadence, frequent enough to catch a starvation streak well inside Arm B's shortest per-run-type ceiling) evaluating two independent arms against recent `audit_logs` `indexer:run` rows: Arm A (the most recent 3 rows, any `run_type`, all `meta.status='skipped_lock'`) and Arm B (per-run-type staleness of the last row where `meta.status != 'skipped_lock'` — 12h for discovery, ~30h for maintenance/recheck); catches a runner that is alive but perpetually lock-skipped (e.g. `indexer-backfill.yml` holding the singleton `indexer_lock` past its 5-min heartbeat) or silently unscheduled by GitHub, a gap the SMI-6220 threshold-eval step and the SMI-6224 liveness check can't see; alerts via the existing Resend/`audit_logs` channel, shadow-default (`SKILLSMITH_INDEXER_LOCK_STARVATION_ALERT_SHADOW`), self-monitors its own cron cadence. `prod-deploy-cancel-monitor` (SMI-6208) runs every 30 min (`*/30 * * * *`, GitHub Actions) detecting a cancelled `Approve Production Deploy` job in `website-deploy-staging.yml` — the job that actually sits `waiting` for required-reviewer approval under the two-job split confirmed necessary by a live test on 2026-08-27, the silent-cancellation class SMI-6208 was filed for — and filing a deduped GitHub Issue (`prod-deploy-approval-cancelled` label) once past its shadow-default; shadow-default (`SKILLSMITH_PROD_DEPLOY_CANCEL_MONITOR_SHADOW`). Unlike most other monitors in this table, this one does **not** write to `audit_logs` (it's pure `gh` CLI with no Supabase credentials in its GitHub Actions context by design, kept lightweight and dependency-free) — a deliberate, stated exception to the section's closing "All jobs log to `audit_logs` table" line, not an oversight. `pointer-autorepair` (SMI-6260) runs on every `push` to `main` touching `docs/internal`, `.claude/skills`, `.claude/plans`, `.claude/hive-mind`, or `.gitmodules` (GitHub Actions, `.github/workflows/submodule-pointer-check.yml`) — the post-merge half of the docs/internal gitlink ancestry gate, closing the TOCTOU gap the PR-time `pointer-check` required status check alone cannot (bypassable via `--admin`, a direct-to-main push, or the residual PR-CI-to-merge window). On a detected staleness (R3: the registered pointer is behind `docs/internal`'s own upstream tip) it auto-repairs by fast-forwarding and pushing a `[auto-repair SMI-6260]`-marked commit, gated on `SKILLSMITH_MAIN_PUSH_PAT` actually being provisioned (**it is not, as of this writing** — confirmed via `gh secret list --repo smith-horn/skillsmith` — so the job ships alert-only from day one per the plan's explicit degrade-cleanly requirement) and not suppressed by shadow mode (`SKILLSMITH_SUBMODULE_POINTER_AUTOREPAIR_SHADOW`, default on — suppresses only the repair *push*, never the alert). On any other FAIL verdict (R1, R5, R6, R7, R8, R11 — orphaned tip, diverged, backward regression, external-contributor block, unresolvable already-registered pointer) it never auto-repairs — it opens a deduped `submodule-pointer-regression`-labeled GitHub Issue with the exact remediation command instead. Like `prod-deploy-cancel-monitor`, this job does **not** write to `audit_logs` either (pure git/gh CLI, no Supabase credentials in its GitHub Actions context). Full design: [smi-6260-docs-internal-pointer-regression-gate.md](../../docs/internal/implementation/smi-6260-docs-internal-pointer-regression-gate.md), [ADR-143](../../docs/internal/adr/143-docs-internal-gitlink-ancestry-invariant.md). Full table: [deployment-guide.md § Scheduled Jobs](deployment-guide.md#scheduled-jobs). Alerts to `support@smithhorn.ca` via Resend on failures. All jobs log to `audit_logs` table.

### Manual Indexer Triggers

**Env var required for subdirectory search (SMI-2660):**

```bash
# Enable cross-ecosystem subdirectory search (.gemini/skills, .github/skills, skills/)
varlock run -- npx supabase secrets set SKILLSMITH_ENABLE_SUBDIRECTORY_SEARCH=true

# Disable (e.g. during rate-limit incidents)
varlock run -- npx supabase secrets set SKILLSMITH_ENABLE_SUBDIRECTORY_SEARCH=false
```

**Dry run (safe — no DB writes):**

```bash
varlock run -- sh -c 'curl -s -X POST \
  "$SUPABASE_URL/functions/v1/indexer" \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"dryRun\": true, \"maxPages\": 1}" | jq .'
```

**Discovery run (with 7-day freshness filter — safe for synchronous HTTP trigger):**

```bash
varlock run -- sh -c 'curl -s -X POST \
  "$SUPABASE_URL/functions/v1/indexer" \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"runType\": \"discovery\", \"maxPages\": 3, \"codeSearchMaxPages\": 2, \"maxRepos\": 50}" | jq .'
```

**⚠️ Maintenance run limitation:** Full maintenance runs (`runType: "maintenance"`, no freshness filter) exceed the Edge Function 150s timeout when `SKILLSMITH_ENABLE_SUBDIRECTORY_SEARCH=true`. Use the nightly 2 AM UTC scheduler for full-corpus scans — it runs asynchronously without the HTTP timeout constraint. Attempting a synchronous maintenance run will hit `WORKER_LIMIT`.

**Stale lock recovery** (if a run crashes before releasing its lock):

```bash
# 1. Find the stale run_id
varlock run -- sh -c 'curl -s \
  "$SUPABASE_URL/rest/v1/indexer_lock?select=locked_by,locked_at&id=eq.1" \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  -H "apikey: $SUPABASE_SERVICE_ROLE_KEY"'

# 2. Release it (replace <run_id> with locked_by value from above)
varlock run -- sh -c 'curl -s -X POST \
  "$SUPABASE_URL/rest/v1/rpc/release_indexer_lock" \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"run_id\": \"<run_id>\"}"'
```

The lock also auto-expires after 30 minutes if not manually released.

### Manual Ops Report

```bash
varlock run -- bash -c 'curl -X POST \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"days\": 7, \"dryRun\": false}" \
  "$SUPABASE_URL/functions/v1/ops-report"'
```

### Webhook Lifecycle Runbook (SMI-3344)

Steps for webhook maintenance (disable, enable, migrate endpoint):

**1. Pre-Maintenance**

- Announce maintenance window: email `support@smithhorn.ca` with subject `[Skillsmith] Stripe Webhook Maintenance — <date> <time> UTC`
- Include: expected downtime, affected events, recovery ETA
- Stripe queues undelivered events for up to 72 hours and retries with exponential backoff

**2. During Downtime**

- No action needed — Stripe automatically queues events
- Monitor the Stripe Dashboard > Developers > Webhooks > Event deliveries for pending events
- Do NOT create a new webhook endpoint while the existing one is disabled (causes duplicate deliveries)

**3. Post-Enable Verification**

```bash
# 1. Verify webhook status is 'enabled' (not 'disabled')
#    Check Stripe Dashboard > Developers > Webhooks > endpoint status
#    Endpoint ID: we_1Su2xWE9ISBFQw5JH0bWXtNi

# 2. Run dry-run ops report to check billing health
varlock run -- bash -c 'curl -X POST \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"days\": 1, \"dryRun\": true}" \
  "$SUPABASE_URL/functions/v1/ops-report"' | jq '.data.report.billing'

# 3. Verify: webhook.enabled === true, missingEvents === [], failedDeliveries === 0
```

**4. Reconciliation**

- After re-enabling, wait 15 minutes for Stripe to deliver queued events
- Run ops report again (non-dry-run) to confirm subscription counts match
- If `subscriptions.mismatch === true`, check `audit_logs` for failed webhook processing
- Manual reconciliation: compare Stripe Dashboard active subscriptions against Supabase `subscriptions` table

**5. Confirm Zero Drift**

- Subscription counts must match: `billing.subscriptions.stripeActive === billing.subscriptions.supabaseActive` (tolerance: delta <= 2 for in-flight propagation)
- No failed deliveries in the past 24 hours
- Close the maintenance window announcement

**Ref**: SMI-3158 (Mar 9 2026 webhook disable incident)

---

### Audit Logs

All scheduled jobs log to the `audit_logs` table:

- `indexer:run` - Skill indexing results
- `refresh:run` - Metadata refresh results
- `refresh:dispatch`, `refresh:dispatch_result` - pg_cron refresh dispatches and their harvested pg_net responses (SMI-7114)
- `refresh:observer` - Refresh observer heartbeat; `refresh:observer_dead_alert[_result]`, `refresh:observer_deadman_error` - dead-man alerts, their delivery, and missing-secret errors (SMI-7114)
- `indexer_backfill_autochain_deferred` - Backfill autochain deferral markers (state `open` / `consumed` / `dispatched` / `needs_intervention`); `indexer_backfill_autochain_marker_alert` - marker-watcher alerts and their harvested delivery result; `indexer_backfill_autochain_watch_error` - watcher could not alert (missing vault secret) (SMI-7121); `indexer_backfill_autochain_resume_dispatch` - one row per pg_cron resume dispatch (`net_request_id`, `marker_id`, `marker_state`, `resume_source`, `gate`, plus the harvested `status_code`, `body`, `error_msg`, `timed_out`, `workflow_run_id`); `indexer_backfill_autochain_resume_error` - the dispatcher could not send (missing PAT secret, or `net.http_post` raised) (SMI-7142)
- `indexer_backfill_autochain_dispatch_prepared`, `indexer_backfill_autochain_dispatch_resolved` - the autochain ledger before and after each dispatch (token, attempt, the dispatched run id or `not_dispatched`); `indexer_backfill_autochain_link_started`, `indexer_backfill_autochain_link_finished` - first and last step of every link (completed run id; the finish carries `job.status`); `indexer_backfill_autochain_silent_stop_ack` - an operator closes an incident; `indexer_backfill_autochain_silent_stop_alert` - detector alerts and their harvested delivery; `indexer_backfill_autochain_silent_stop_error` - the detector could not alert (missing vault secret) (SMI-7167, ADR-183)
- `ops-report:sent` - Weekly report sent
- `alert:sent` - Alert notification sent
