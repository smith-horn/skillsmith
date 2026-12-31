/**
 * SMI-883 / SMI-5615: Sensitive-data redaction, ported VERBATIM from the dead
 * `packages/mcp-server/src/logger.ts` (lines 11-107) into the shared
 * `@skillsmith/core` logging module. Same regex patterns, same behavior,
 * same test coverage (see `redact.test.ts`) — this is tested, working code
 * relocated, not rewritten.
 */

/**
 * Strips ANSI/SGR escape sequences (`\x1b[...m` — the `chalk`-style color
 * codes CLI call sites wrap error text in). SMI-5615 Mode-B diff-audit
 * (Wave 2 pass): the disk-persisted record must not embed raw escape codes
 * as log noise, AND a secret sitting immediately after an escape code's
 * trailing letter (e.g. `\x1b[31msk_live_...`) can defeat
 * `redactSensitiveData`'s leading `\b` word-boundary check — the `m`→`s`
 * transition is word-to-word, not a boundary. Stripping ANSI BEFORE redacting
 * closes that gap. Only applied on the DISK-persisted path (`logger.ts`'s
 * `buildRecord`/`normalizeError`) — deliberately NOT applied to the
 * console-mirrored path, which must keep chalk's colors for CLI terminal UX.
 * Covers chalk's actual output (SGR codes only); not a full ANSI/VT100 strip.
 */
// \x1b is the intentional ESC byte an SGR sequence always starts with; this
// is the same pattern the widely-used `strip-ansi` npm package uses (also
// eslint-disabled there).
// eslint-disable-next-line no-control-regex
const ANSI_SGR_PATTERN = /\x1b\[[0-9;]*m/g

export function stripAnsi(text: string): string {
  if (!text) return text
  return text.replace(ANSI_SGR_PATTERN, '')
}

/**
 * SMI-883: Sensitive data patterns to redact before logging
 * Prevents API keys, tokens, passwords, and secrets from being written to disk
 */
const SENSITIVE_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  // GitHub tokens
  { pattern: /\b(ghp_[a-zA-Z0-9]{36})\b/g, replacement: 'ghp_[REDACTED]' },
  { pattern: /\b(github_pat_[a-zA-Z0-9_]{22,})\b/g, replacement: 'github_pat_[REDACTED]' },
  { pattern: /\b(gho_[a-zA-Z0-9]{36})\b/g, replacement: 'gho_[REDACTED]' },
  { pattern: /\b(ghs_[a-zA-Z0-9]{36})\b/g, replacement: 'ghs_[REDACTED]' },
  { pattern: /\b(ghu_[a-zA-Z0-9]{36})\b/g, replacement: 'ghu_[REDACTED]' },
  { pattern: /\b(ghr_[a-zA-Z0-9]{36})\b/g, replacement: 'ghr_[REDACTED]' },
  // Linear API keys
  { pattern: /\b(lin_api_[a-zA-Z0-9]{32,})\b/g, replacement: 'lin_api_[REDACTED]' },
  // Skillsmith's own `sk_live_` and `sk_org_` keys are handled by `redactSkillsmithKeys` below,
  // which runs first (SMI-7372 PR 1b; it replaced the SMI-6840 `\b(sk_live_...{24,})` rule).
  // Stripe's own prefixes. Left untouched and unexamined -- their real key alphabet is not known
  // here, so these are neither vouched for nor safe to widen without checking. See SMI-6840.
  { pattern: /\b(sk_test_[a-zA-Z0-9]{24,})\b/g, replacement: 'sk_test_[REDACTED]' },
  { pattern: /\b(pk_live_[a-zA-Z0-9]{24,})\b/g, replacement: 'pk_live_[REDACTED]' },
  { pattern: /\b(pk_test_[a-zA-Z0-9]{24,})\b/g, replacement: 'pk_test_[REDACTED]' },
  // OpenAI API keys
  { pattern: /\b(sk-[a-zA-Z0-9]{48,})\b/g, replacement: 'sk-[REDACTED]' },
  // Anthropic API keys
  { pattern: /\b(sk-ant-[a-zA-Z0-9-]{32,})\b/g, replacement: 'sk-ant-[REDACTED]' },
  // AWS keys
  { pattern: /\b(AKIA[A-Z0-9]{16})\b/g, replacement: 'AKIA[REDACTED]' },
  // Slack tokens
  { pattern: /\b(xox[boaprs]-[a-zA-Z0-9-]{10,})\b/g, replacement: 'xox*-[REDACTED]' },
  // npm tokens
  { pattern: /\b(npm_[a-zA-Z0-9]{36})\b/g, replacement: 'npm_[REDACTED]' },
  // Bearer tokens
  { pattern: /\bBearer\s+([a-zA-Z0-9_\-.]{20,})/gi, replacement: 'Bearer [REDACTED]' },
  // Basic auth
  { pattern: /\bBasic\s+([a-zA-Z0-9+/=]{20,})/gi, replacement: 'Basic [REDACTED]' },
  // JWT tokens
  {
    pattern: /\beyJ[a-zA-Z0-9_-]*\.eyJ[a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]+\b/g,
    replacement: '[JWT_REDACTED]',
  },
  // Generic API key patterns
  {
    pattern: /\b(api[_-]?key|apikey)\s*[=:]\s*["']?([a-zA-Z0-9_-]{8,})["']?/gi,
    replacement: 'api_key=[REDACTED]',
  },
  {
    pattern: /\b(token|auth[_-]?token)\s*[=:]\s*["']?([a-zA-Z0-9_-]{8,})["']?/gi,
    replacement: 'token=[REDACTED]',
  },
  {
    pattern: /\b(password|passwd|pwd)\s*[=:]\s*["']?([^"'\s]{4,})["']?/gi,
    replacement: 'password=[REDACTED]',
  },
  {
    pattern: /\b(secret|client[_-]?secret)\s*[=:]\s*["']?([a-zA-Z0-9_-]{8,})["']?/gi,
    replacement: 'secret=[REDACTED]',
  },
  // Connection strings with passwords
  { pattern: /(:\/\/[^:]+:)([^@]+)(@)/gi, replacement: '$1[REDACTED]$3' },
  // Private keys
  {
    pattern:
      /-----BEGIN\s+(RSA\s+)?PRIVATE\s+KEY-----[\s\S]*?-----END\s+(RSA\s+)?PRIVATE\s+KEY-----/gi,
    replacement: '-----[PRIVATE KEY REDACTED]-----',
  },
]

/**
 * SMI-7372 PR 1b (D8): the edge rule from supabase/functions/_shared/redact-credentials.ts,
 * ported unchanged. Per prefix P: a standalone P (not preceded by an alphanumeric) is redacted
 * at any body length; a P glued inside a word only with a 16+ char tail (real keys have 43).
 * The SMI-6840 rule it replaced had a leading `\b` and a 24-char minimum, so `foosk_live_<43>`
 * leaked and `sk_live_short` passed. The body class is base64url (`-` and `_` included), with no
 * trailing boundary, so a key is never cut short at a hyphen (SMI-6840).
 *
 * Org keys: lowercase `sk_org_` matches as above; any other casing matches when not preceded by
 * a base64url character, or anywhere with exactly a 43-char body, so `Disk_Org_Cleanup` is left
 * alone. Accepted residual: a non-lowercase prefix glued on both sides (`keySK_ORG_<43>more`).
 * The marker is always lowercase `<prefix>[REDACTED]`. `sk_live_` stays case-exact.
 */
const KEY_RUN = '[A-Za-z0-9_-]'
const ORG_ANY_CASE = '[sS][kK]_[oO][rR][gG]_'
const ORG_KEY_PATTERN = new RegExp(
  `(?<!${KEY_RUN})${ORG_ANY_CASE}${KEY_RUN}*|${ORG_ANY_CASE}${KEY_RUN}{43}(?!${KEY_RUN})` +
    `|(?<![A-Za-z0-9])sk_org_${KEY_RUN}*|sk_org_${KEY_RUN}{16,}`,
  'g'
)
const LIVE_KEY_PATTERN = new RegExp(
  `(?<![A-Za-z0-9])sk_live_${KEY_RUN}*|sk_live_${KEY_RUN}{16,}`,
  'g'
)
const KEY_MARK = '[REDACTED]'

/**
 * Idempotent: a bare prefix already followed by the marker is left alone, so redacting twice
 * never stacks markers. A match with any body is always rewritten.
 */
function redactSkillsmithKeys(text: string): string {
  const apply = (input: string, pattern: RegExp, prefix: string): string =>
    input.replace(pattern, (match: string, offset: number) =>
      match.toLowerCase() === prefix && input.startsWith(KEY_MARK, offset + match.length)
        ? match
        : `${prefix}${KEY_MARK}`
    )
  return apply(apply(text, ORG_KEY_PATTERN, 'sk_org_'), LIVE_KEY_PATTERN, 'sk_live_')
}

/**
 * SMI-883: Redact sensitive data from text before logging
 * Exported for testing purposes
 */
export function redactSensitiveData(text: string): string {
  if (!text) return text
  let redacted = redactSkillsmithKeys(text)
  for (const { pattern, replacement } of SENSITIVE_PATTERNS) {
    // Reset lastIndex for global regex patterns to ensure all matches are found
    pattern.lastIndex = 0
    redacted = redacted.replace(pattern, replacement)
  }
  return redacted
}

/**
 * SMI-883: Recursively redact sensitive data from objects
 * Exported for testing purposes
 *
 * SMI-5615 Mode-B diff-audit NEW-2: `seen` guards against circular
 * references. The original (dead) `mcp-server/src/logger.ts` version this was
 * ported from had no cycle guard — harmless there since it was never called
 * in production, but this module IS the production write path now, so a
 * circular `details`/`err` object (e.g. a thrown object with a `cause` cycle)
 * must degrade to `'[Circular]'` rather than stack-overflowing, which would
 * otherwise abort the whole record (including the redacted `msg` and
 * `correlationId`) and fall through to the raw-message console fallback.
 *
 * `seen` tracks only the CURRENT recursion path (ancestors), not every object
 * visited overall — each object is removed again once its own subtree
 * finishes (the `finally` below). This is deliberate: the same object
 * appearing twice at sibling positions (a shared, non-cyclic reference — a
 * DAG, not a cycle) must redact normally both times, not get falsely flagged
 * `'[Circular]'` just because it was visited once already elsewhere.
 */
export function redactSensitiveObject(
  obj: unknown,
  seen: WeakSet<object> = new WeakSet()
): unknown {
  if (obj === null || obj === undefined) return obj
  if (typeof obj === 'string') return redactSensitiveData(obj)
  if (typeof obj !== 'object') return obj
  if (seen.has(obj)) return '[Circular]'
  seen.add(obj)
  try {
    if (Array.isArray(obj)) return obj.map((item) => redactSensitiveObject(item, seen))
    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(obj)) {
      result[key] = redactSensitiveObject(value, seen)
    }
    return result
  } finally {
    seen.delete(obj)
  }
}
