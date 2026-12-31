// SMI-4402: RFC 8628 device-code OAuth flow replacing paste-key model.
// --paste-legacy retained as deliberate opt-out (L1 deprecation window).
// SMI-4454: client_meta on auth-device-code; paste-flow ground-truth echo.

import { hostname } from 'node:os'
import { Command } from 'commander'
import { password } from '@inquirer/prompts'
import chalk from 'chalk'
import {
  getApiKey,
  getApiBaseUrl,
  loadCredentials,
  storeCredentials,
  storeApiKey,
  isValidApiKeyFormat,
  isOrgCredential,
  personalCredentialOrUndefined,
  type TokenCredentials,
} from '@skillsmith/core'
import { getCliLogger } from '../cli-logger.js'
import { withTelemetry } from '@skillsmith/core/telemetry'
import { VERSION as CLI_VERSION } from '../version.js'

const logger = getCliLogger()

const DEVICE_PAGE_URL = 'https://skillsmith.app/device'
const DEVICE_CODE_TIMEOUT_MS = 15 * 60 * 1000
const POLL_MS = 5_000
const SLOW_DOWN_MS = 10_000

// SMI-6206: defensive fallback only — the server always sends a `message` field
// alongside `sso_unsupported`. Not the verbatim refusal copy itself (that lives
// server-side, single-sourced in supabase/functions/_shared/constants.ts).
const SSO_UNSUPPORTED_FALLBACK_MESSAGE =
  "This account signs in via your organization's SSO provider, which doesn't support " +
  'CLI device login. Generate a personal API key instead at ' +
  'https://skillsmith.app/account/cli-token/, then set SKILLSMITH_API_KEY.'

/**
 * SMI-6206 (adversarial review finding): the server's sso_unsupported `message`
 * field is untrusted content written directly to the TTY (`logger.error` below).
 * Strips every C0 control character and DEL (0x00-0x1F, 0x7F) — not just ANSI SGR
 * color codes (`@skillsmith/core`'s `stripAnsi` only strips `\x1b[...m`, not
 * cursor-movement/screen-clear escapes or other control bytes like `\r`/`\x07`) —
 * so a compromised or misconfigured server response can't manipulate the
 * terminal (cursor repositioning, screen clearing, a spoofed prompt overwriting
 * this line). Applied at construction, not just at the print site, so the
 * PollResult.message field is guaranteed clean for any future consumer.
 *
 * Also strips C1 controls (0x80-0x9F, including the 8-bit CSI 0x9B — an
 * alternate encoding of the same cursor-manipulation risk C0's ESC[ covers) and
 * Unicode bidi-override characters (adversarial review round 2, X-b: the message
 * tells the user to visit a URL — a Trojan-Source-class bidi override could
 * visually reorder it without changing the underlying bytes).
 */
// Bidi-override code points spelled as \u escapes, never as literal characters
// in source — embedding the actual invisible/reordering glyphs here would be
// exactly the kind of hard-to-review, easy-to-tamper-with-invisibly content this
// sanitizer exists to strip.
const CONTROL_CHARS_PATTERN =
  // eslint-disable-next-line no-control-regex -- intentional security sanitization
  new RegExp('[\\x00-\\x1f\\x7f-\\x9f\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]', 'g')

function sanitizeServerMessage(message: string): string {
  return message.replace(CONTROL_CHARS_PATTERN, '')
}

// Per plan spec §Wave 3 CLI matrix (C6)
const EXIT = { success: 0, generic: 1, cancelled: 2, authError: 3, timeout: 4, network: 5 } as const

interface DeviceCodeBody {
  device_code: string
  user_code: string
  verification_uri: string
  expires_in: number
  interval: number
}

type PollResult =
  | { ok: true; creds: Omit<TokenCredentials, 'version'> }
  | { ok: false; status: 'pending' | 'slow_down' | 'expired' | 'declined' }
  // SMI-6206: a real gap, not just a display nuance — the server's sso_unsupported
  // refusal carries a rich `message` field that none of the other typed statuses
  // do, so runDeviceCodeFlow can print it directly instead of a generic error.
  | { ok: false; status: 'sso_unsupported'; message: string }

function termCols(): number {
  return Math.max(40, (process.stdout.columns ?? 80) - 4)
}

// OSC 8 hyperlink — degrades to plain URL in unsupported terminals
function oscLink(label: string, url: string): string {
  if (!process.stdout.isTTY) return url
  return `\x1b]8;;${url}\x07${label}\x1b]8;;\x07`
}

function renderCodeBox(userCode: string): string {
  const raw = userCode.replace(/-/g, '').toUpperCase()
  const display = raw.length >= 8 ? `${raw.slice(0, 4)}-${raw.slice(4, 8)}` : raw
  const inner = `  ${display}  `
  const bar = '─'.repeat(inner.length)
  return `┌${bar}┐\n│${inner}│\n└${bar}┘`
}

function isHeadless(): boolean {
  return process.env['CI'] === 'true' || (process.platform === 'linux' && !process.env['DISPLAY'])
}

async function tryOpenBrowser(url: string): Promise<boolean> {
  try {
    const { default: open } = await import('open')
    await open(url)
    return true
  } catch {
    return false
  }
}

// Returns the legacy sk_live_* key from env or config file, or null.
function detectLegacyKey(): string | null {
  const envKey = personalCredentialOrUndefined(
    process.env['SKILLSMITH_API_KEY'],
    'SKILLSMITH_API_KEY'
  )
  if (envKey && /^sk_live_/.test(envKey)) return envKey
  const cfgKey = getApiKey()
  if (cfgKey && /^sk_live_/.test(cfgKey)) return cfgKey
  return null
}

function functionUrl(name: string): string {
  const base = getApiBaseUrl()
  // getApiBaseUrl() already ends with /functions/v1 in production
  return base.endsWith('/functions/v1') ? `${base}/${name}` : `${base}/functions/v1/${name}`
}

async function requestDeviceCode(): Promise<DeviceCodeBody> {
  // SMI-4454: send CLI identity so /device approval page can surface a
  // device-recognition cue ("is this really my terminal?") before approve.
  // Server-side length caps (see supabase/migrations/082) are the defense —
  // this payload is best-effort identity, not security-relevant.
  const res = await fetch(functionUrl('auth-device-code'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_type: 'cli',
      client_meta: {
        cli_version: CLI_VERSION,
        node_version: process.version,
        platform: process.platform,
        arch: process.arch,
        hostname: hostname(),
      },
    }),
  })
  if (!res.ok) throw new Error(`auth-device-code HTTP ${res.status}`)
  return res.json() as Promise<DeviceCodeBody>
}

async function pollDeviceToken(deviceCode: string): Promise<PollResult> {
  const res = await fetch(functionUrl('auth-device-token'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_code: deviceCode }),
  })

  if (res.status === 428) return { ok: false, status: 'pending' }
  if (res.status === 429) return { ok: false, status: 'slow_down' }

  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>

  if (!res.ok) {
    const err = (body['error'] as string) ?? ''
    if (err === 'expired_token') return { ok: false, status: 'expired' }
    if (err === 'authorization_declined') return { ok: false, status: 'declined' }
    // SMI-6206: SSO-provisioned caller — carries a rich `message` field none of the
    // other typed statuses do, so it's printed verbatim rather than mapped to a
    // generic error (see the PollResult type's own comment).
    if (err === 'sso_unsupported') {
      return {
        ok: false,
        status: 'sso_unsupported',
        message: sanitizeServerMessage(
          (body['message'] as string) ?? SSO_UNSUPPORTED_FALLBACK_MESSAGE
        ),
      }
    }
    throw new Error(`auth-device-token error: ${err || res.status}`)
  }

  if (typeof body['error'] === 'string') {
    const errVal = body['error']
    if (errVal === 'authorization_pending') return { ok: false, status: 'pending' }
    if (errVal === 'slow_down') return { ok: false, status: 'slow_down' }
    if (errVal === 'expired_token') return { ok: false, status: 'expired' }
    if (errVal === 'authorization_declined') return { ok: false, status: 'declined' }
    if (errVal === 'sso_unsupported') {
      return {
        ok: false,
        status: 'sso_unsupported',
        message: sanitizeServerMessage(
          (body['message'] as string) ?? SSO_UNSUPPORTED_FALLBACK_MESSAGE
        ),
      }
    }
    throw new Error(`auth-device-token error: ${errVal}`)
  }

  const expiresIn = (body['expires_in'] as number) ?? 3600
  return {
    ok: true,
    creds: {
      accessToken: body['access_token'] as string,
      refreshToken: body['refresh_token'] as string,
      expiresAt: Date.now() + expiresIn * 1000,
    },
  }
}

async function runDeviceCodeFlow(noBrowser: boolean): Promise<void> {
  let dc: DeviceCodeBody
  try {
    dc = await requestDeviceCode()
  } catch (err) {
    if (process.stdout.isTTY) {
      logger.error(chalk.red('Network error requesting device code.'))
      if (err instanceof Error) logger.error(chalk.dim(err.message))
    } else {
      process.stderr.write(
        JSON.stringify({
          error: 'network_error',
          message: err instanceof Error ? err.message : String(err),
        }) + '\n'
      )
    }
    process.exit(EXIT.network)
  }

  const approveUrl = `${DEVICE_PAGE_URL}?user_code=${encodeURIComponent(dc.user_code)}`
  const width = termCols()

  console.log()
  console.log(chalk.bold('Your one-time code:'))
  console.log(chalk.cyan(renderCodeBox(dc.user_code)))
  console.log()
  console.log(
    `Enter it at: ${oscLink(chalk.cyan(DEVICE_PAGE_URL), DEVICE_PAGE_URL)}`.slice(0, width)
  )
  console.log(chalk.dim('Code expires in 15 minutes.'))
  console.log()

  if (!noBrowser && !isHeadless()) {
    const opened = await tryOpenBrowser(approveUrl)
    console.log(
      opened
        ? chalk.dim('Browser opened — approve the request, then return here.')
        : chalk.dim(`Could not open browser. Visit the URL above.`)
    )
  } else if (noBrowser) {
    console.log(chalk.dim('--no-browser: visit the URL above to approve.'))
  }

  console.log(chalk.dim('Waiting for approval…'))

  let pollMs = POLL_MS
  const deadline = Date.now() + DEVICE_CODE_TIMEOUT_MS

  while (Date.now() < deadline) {
    await new Promise<void>((r) => setTimeout(r, pollMs))

    let result: PollResult
    try {
      result = await pollDeviceToken(dc.device_code)
    } catch (err) {
      if (process.stdout.isTTY) {
        logger.error(chalk.red('\nNetwork error while polling.'))
        if (err instanceof Error) logger.error(chalk.dim(err.message))
      } else {
        process.stderr.write(
          JSON.stringify({
            error: 'network_error',
            message: err instanceof Error ? err.message : String(err),
          }) + '\n'
        )
      }
      process.exit(EXIT.network)
    }

    if (!result.ok) {
      if (result.status === 'pending') continue
      if (result.status === 'slow_down') {
        pollMs = SLOW_DOWN_MS
        continue
      }
      if (result.status === 'expired') {
        logger.error(chalk.red('\nCode expired. Run `skillsmith login` again.'))
        process.exit(EXIT.timeout)
      }
      if (result.status === 'sso_unsupported') {
        // SMI-6206: print the server's verbatim refusal message directly instead
        // of a generic "denied" — this is the real gap the PollResult extension
        // exists to close (see its own comment).
        logger.error(chalk.red(`\n${result.message}`))
        process.exit(EXIT.authError)
      }
      // declined
      logger.error(
        chalk.red('\nRequest denied. Run `skillsmith login` again if this was a mistake.')
      )
      process.exit(EXIT.authError)
    }

    await storeCredentials({ ...result.creds, version: 2 })
    console.log(chalk.green('\nLogged in successfully.'))
    // SMI-5427: do NOT auto-sync the registry on login. The full ~74k-skill sync runs
    // on the WASM SQLite driver for npx installs (no native better-sqlite3), blocking
    // login for 20+ minutes. Login authenticates only; offline search is opt-in via
    // `skillsmith sync`. The hint avoids `search` so users don't trip the same sync on
    // first query (the search UX lands in 0.7.2 / SMI-5427).
    console.log(chalk.dim('  Run `skillsmith --help` to get started.'))
    process.exit(EXIT.success)
  }

  logger.error(chalk.red('\nApproval timed out. Run `skillsmith login` again.'))
  process.exit(EXIT.timeout)
}

async function runPasteLegacyFlow(): Promise<void> {
  console.log(`\nVisit: ${chalk.cyan('https://skillsmith.app/account/cli-token')}`)
  console.log('Copy your API key and paste it below.\n')

  let attempts = 0
  try {
    while (attempts < 3) {
      // SMI-4454: default `•` mask is invisible in some embedded PTYs
      // (Claude Code's among them). Denser ASCII mask + post-paste echo
      // gives the user a ground-truth signal even when the mask character
      // is stripped by the terminal emulator. Echo fires for both valid
      // and invalid keys (validation error follows).
      const raw = await password({
        message: 'Paste your API key:',
        mask: '*',
      })
      console.log(chalk.dim(`  Received ${raw.length} characters — validating…`))
      // SMI-7372: an organization credential is for the org admin API only. Refuse it
      // before storing, never echo it, and do not retry (re-pasting would not help).
      if (isOrgCredential(raw)) {
        logger.error(
          chalk.red(
            'That is an organization credential (it begins "sk_org"), which only the ' +
              'organization admin API accepts. Use a personal API key (it begins "sk_live") from ' +
              'https://skillsmith.app/account/cli-token or run `skillsmith login` for device login.'
          )
        )
        process.exit(EXIT.generic)
      }
      if (!isValidApiKeyFormat(raw)) {
        attempts++
        if (attempts < 3) {
          // SMI-7372: no bare key prefix in guidance text; log redaction would rewrite it.
          logger.error(
            chalk.red(
              `Invalid format (expected a key beginning "sk_live"). Try again (${attempts}/3).`
            )
          )
        }
        continue
      }
      try {
        await storeApiKey(raw)
      } catch (err) {
        logger.error(
          chalk.red(
            'Failed to store credentials: ' + (err instanceof Error ? err.message : String(err))
          )
        )
        process.exit(EXIT.generic)
      }
      console.log(chalk.green('\nLogged in successfully.'))
      console.log(chalk.dim('  Clear your clipboard when done.'))
      // SMI-5427: no auto-sync on login (see the device-code flow). Authenticate only.
      console.log(chalk.dim('  Run `skillsmith --help` to get started.'))
      process.exit(EXIT.success)
    }
  } catch (err) {
    if ((err as { name?: string }).name === 'ExitPromptError') {
      console.log(chalk.dim('\nCancelled.'))
      process.exit(EXIT.cancelled)
    }
    throw err
  }

  logger.error(chalk.red('\nToo many invalid attempts.'))
  logger.error(chalk.cyan('https://skillsmith.app/account/cli-token'))
  process.exit(EXIT.generic)
}

// SMI-5128: extracted from inline .action() closure to a named function so
// withTelemetry can wrap it at the export boundary (SMI-5040 coverage gate).
async function loginActionImpl(options: {
  browser: boolean
  pasteLegacy?: boolean
}): Promise<void> {
  // Already authenticated via JWT?
  const existing = await loadCredentials()
  if (existing && Date.now() < existing.expiresAt) {
    console.log('Already authenticated. Run `skillsmith logout` to switch accounts.')
    process.exit(EXIT.success)
  }

  // Legacy key detection: offer 3-choice menu (M10)
  const legacyKey = detectLegacyKey()
  if (legacyKey && !options.pasteLegacy) {
    console.log()
    console.log(chalk.yellow('A legacy API key is active.'))
    console.log()
    console.log(`  ${chalk.bold('(a)')} Keep using this key       [Enter]`)
    console.log(`  ${chalk.bold('(d)')} Switch to device-code flow`)
    console.log(`  ${chalk.bold('(p)')} Paste a new legacy key`)
    console.log()

    const { default: readline } = await import('readline')
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: false,
    })
    const choice = await new Promise<string>((resolve) => {
      process.stdout.write('Choice [a]: ')
      rl.once('line', (line) => {
        rl.close()
        resolve(line.trim().toLowerCase())
      })
    })

    if (choice === '' || choice === 'a') {
      console.log(chalk.dim('Keeping existing key.'))
      process.exit(EXIT.success)
    } else if (choice === 'p') {
      await runPasteLegacyFlow()
      return
    }
    // 'd' or anything else → device flow
    await runDeviceCodeFlow(!options.browser)
    return
  }

  if (options.pasteLegacy) {
    await runPasteLegacyFlow()
    return
  }

  await runDeviceCodeFlow(!options.browser)
}

export const loginAction = withTelemetry(loginActionImpl, {
  source: 'cli',
  extractSkillId: () => 'login',
  extractFramework: () => 'cli',
})

export function createLoginCommand(): Command {
  return new Command('login')
    .description('Authenticate the Skillsmith CLI')
    .option('--no-browser', 'Print URL instead of opening browser (for CI/headless)')
    .option('--paste-legacy', 'Use legacy API-key paste flow')
    .action(loginAction)
}
