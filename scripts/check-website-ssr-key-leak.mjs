#!/usr/bin/env node
/**
 * SMI-6190 / SMI-7372 build-artifact scan: confirms neither the dedicated SSR
 * API key's env var name, nor a live key (`sk_live_` + 20 or more key characters),
 * nor an org credential (`sk_org_` + 32 or more), reaches the client-shipped bundle.
 *
 * `packages/website/src/lib/supabase-config.server.ts` reads
 * `SKILLSMITH_WEBSITE_SSR_API_KEY` and is only ever imported from
 * server-side frontmatter (`.astro` files), never from client-side code —
 * but that's a convention enforced by file-naming discipline and code
 * review, not by the bundler. This script backs the convention with a
 * concrete assertion: neither the env var name, a recognizable `sk_live_`
 * personal key, nor a recognizable `sk_org_` organization credential ever
 * appears anywhere under the scanned directory. (The SSR function bundles
 * legitimately name the env var, so only client-shipped static output may be
 * scanned.)
 *
 * Usage:
 *   node scripts/check-website-ssr-key-leak.mjs
 *     scans packages/website/dist/client (the astro build output).
 *   node scripts/check-website-ssr-key-leak.mjs <dir>
 *     scans <dir>, which must end in `output/static` (the `vercel build`
 *     static output, e.g. packages/website/.vercel/output/static). Any other
 *     path is refused (exit 2), because `.vercel/` also holds `vercel pull`'s
 *     `.env.*.local` files.
 *
 * It prints the directory and the number of files scanned, and fails when:
 *   - a forbidden pattern is found (exit 1; file and pattern only, never a value);
 *   - zero files were scanned (exit 1);
 *   - the known marker (a bare `sk_live_`, which the site's own docs show) was
 *     never seen, which means the wrong or an empty directory was read (exit 1). The marker
 *     is satisfied by files copied verbatim from public/ (llms-full.txt, openapi.yaml), so it
 *     proves public/ reached the static output, not that bundled `_astro/*.js` was scanned.
 * Exit 2: the directory is missing or refused. Exit 0: clean scan.
 */
import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(fileURLToPath(import.meta.url), '..', '..')
const DEFAULT_SCAN_DIR = join(REPO_ROOT, 'packages', 'website', 'dist', 'client')
const REQUIRED_SUFFIX = ['output', 'static'].join(sep)

const FORBIDDEN_PATTERNS = [
  { label: 'env var name', re: /SKILLSMITH_WEBSITE_SSR_API_KEY/ },
  // A REAL key (see generateLicenseKey(), supabase/functions/_shared/license.ts)
  // is `sk_live_` followed by a 43-char base64url body (32 random bytes,
  // charset [A-Za-z0-9_-]) — 20+ such characters is specific enough to catch
  // any real leaked key while not false-positiving on this site's own docs
  // pages, which legitimately show the placeholder shapes `sk_live_...` and
  // bare `sk_live_` (an OpenAPI pattern example) when documenting the format
  // for users setting up their own personal API keys.
  { label: 'sk_live_ key-shape (real, not a doc placeholder)', re: /sk_live_[A-Za-z0-9_-]{20,}/ },
  // SMI-7372 D1: organization credential, same shape and 32 floor as .gitleaks.toml.
  { label: 'sk_org_ key-shape (organization credential)', re: /sk_org_[A-Za-z0-9_-]{32,}/ },
]

/**
 * The marker proving `public/` was copied into the static output (docs show a bare `sk_live_`).
 * Files copied verbatim from packages/website/public/ (llms-full.txt, openapi.yaml) satisfy it, so
 * it does not prove the bundled `_astro/*.js` assets were scanned.
 */
const MARKER_RE = /sk_live_/

const MARKER_FAILURE =
  'marker not seen: confirm the directory, or update the marker if the docs no longer show `sk_live_`'

/** Recursively yields every regular file under `dir`. */
function* walkFiles(dir) {
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry)
    const st = statSync(fullPath)
    if (st.isDirectory()) {
      yield* walkFiles(fullPath)
    } else if (st.isFile()) {
      yield fullPath
    }
  }
}

/** Resolves the directory to scan, or exits 2 when an argument is refused. */
function resolveScanDir(arg) {
  if (arg === undefined) return DEFAULT_SCAN_DIR
  const dir = resolve(arg)
  if (!dir.endsWith(sep + REQUIRED_SUFFIX)) {
    console.error(
      `[check-website-ssr-key-leak] refusing ${relative(REPO_ROOT, dir)}: the directory ` +
        'argument must end in `output/static` (the `vercel build` static output).'
    )
    process.exit(2)
  }
  return dir
}

function main() {
  const scanDir = resolveScanDir(process.argv[2])
  const shown = relative(REPO_ROOT, scanDir) || scanDir

  if (!existsSync(scanDir)) {
    console.error(
      `[check-website-ssr-key-leak] ${shown} does not exist — ` +
        'run the website build first (default: `cd packages/website && npx astro build`; ' +
        'with a directory argument: `vercel build` in packages/website).'
    )
    process.exit(2)
  }

  /** @type {Array<{file: string, label: string}>} */
  const findings = []
  let filesScanned = 0
  let markerSeen = false

  for (const file of walkFiles(scanDir)) {
    let contents
    try {
      contents = readFileSync(file, 'utf-8')
    } catch {
      // Binary/unreadable-as-utf8 file (e.g. an image or font) — cannot
      // contain a matching text pattern in any way that matters here, skip.
      continue
    }
    filesScanned += 1
    if (MARKER_RE.test(contents)) markerSeen = true
    for (const { label, re } of FORBIDDEN_PATTERNS) {
      if (re.test(contents)) {
        findings.push({ file: relative(REPO_ROOT, file), label })
      }
    }
  }

  console.log(`[check-website-ssr-key-leak] scanned ${filesScanned} file(s) in ${shown}`)

  const problems = []
  if (findings.length > 0) {
    problems.push(`found ${findings.length} leak(s):`)
    for (const { file, label } of findings) {
      problems.push(`  - ${file}: contains ${label}`)
    }
  }
  if (filesScanned === 0) {
    problems.push(`scanned 0 files in ${shown}: confirm the directory`)
  } else if (!markerSeen) {
    problems.push(MARKER_FAILURE)
  }

  if (problems.length > 0) {
    console.error(`[check-website-ssr-key-leak] FAILED in ${shown}`)
    for (const line of problems) console.error(line.startsWith('  ') ? line : `  ${line}`)
    process.exit(1)
  }

  console.log(`[check-website-ssr-key-leak] OK — no SSR key or credential leak found in ${shown}`)
  process.exit(0)
}

main()
