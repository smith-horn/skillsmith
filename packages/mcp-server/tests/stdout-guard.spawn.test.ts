/**
 * SMI-7282: over real stdio, stdout carries JSON-RPC and nothing else.
 *
 * Spawns the built server with SKILLSMITH_TEST_CONSOLE_PROBE=1, which makes it
 * call console.log/info/debug/dir while serving (the same calls that used to
 * write `[install] Trust tier "verified" ...` into the protocol stream). Then
 * it sends real `initialize` and `tools/list` requests and asserts:
 *   - every stdout line parses as a JSON-RPC message,
 *   - both responses arrived (so stdout still works),
 *   - the probe text reached stderr (so the guard redirects, not drops).
 * Also checks `--version` still answers on stdout.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { createIsolatedHome } from './integration/agent-harness-sim.helpers.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const PKG_DIR = path.join(REPO_ROOT, 'packages', 'mcp-server')
const DIST_ENTRY = path.join(PKG_DIR, 'dist', 'src', 'index.js')
const CORE_GUARD = path.join(
  REPO_ROOT,
  'packages',
  'core',
  'dist',
  'src',
  'stdio',
  'stdout-guard.install.js'
)
const PROBE_MARKERS = ['log', 'info', 'debug', 'dir'].map((m) => `SMI7282-PROBE-${m}`)

/** Whether a built server entry loads the stdout guard before any other module. */
function entryLoadsGuard(entrySource: string): boolean {
  const firstImport = entrySource.split('\n').find((line) => /^\s*(import|export)\s/.test(line))
  return (
    firstImport !== undefined &&
    /^\s*import ['"]@skillsmith\/core\/stdio\/install['"]/.test(firstImport)
  )
}

/**
 * SMI-7299: a dist built before the guard existed is stale, not broken. Without
 * this, a stale dist made the spawn test time out waiting for probe output,
 * which reads as a failed guard. This only decides the pre-push skip and checks
 * the build afterwards; outside pre-push the suite always rebuilds, because an
 * old core guard file that merely exists would pass this check. A guard import
 * removed from source is caught in pre-push regardless, by core's
 * stdout-guard.entrypoints.test.ts, which reads source rather than dist.
 */
function distState(): 'absent' | 'stale' | 'fresh' {
  if (!existsSync(DIST_ENTRY)) return 'absent'
  const fresh = entryLoadsGuard(readFileSync(DIST_ENTRY, 'utf8')) && existsSync(CORE_GUARD)
  return fresh ? 'fresh' : 'stale'
}

// Same pre-push carve-out as startup-probe.test.ts (SMI-5548): CI always builds.
const initialDist = distState()
const skipInPrePush = process.env['SKILLSMITH_PREPUSH'] === '1' && initialDist !== 'fresh'
if (skipInPrePush) {
  console.warn(
    `[SMI-7299] skipping stdout-guard spawn test in pre-push (dist ${initialDist}; covered by CI)`
  )
}

describe('SMI-7299 entryLoadsGuard', () => {
  it.each([
    ['guard import first', "#!/usr/bin/env node\nimport '@skillsmith/core/stdio/install';\n", true],
    ['double quotes', 'import "@skillsmith/core/stdio/install";\n', true],
    [
      'pre-guard build',
      "import { Server } from '@modelcontextprotocol/sdk/server/index.js';\n",
      false,
    ],
    ['mentioned only in a comment', "// import '@skillsmith/core/stdio/install'\n", false],
    [
      'another import loads first',
      "import './noisy.js';\nimport '@skillsmith/core/stdio/install';\n",
      false,
    ],
    [
      'export-from loads first',
      "export * from './noisy.js';\nimport '@skillsmith/core/stdio/install';\n",
      false,
    ],
  ])('%s', (_name, source, expected) => {
    expect(entryLoadsGuard(source)).toBe(expected)
  })
})

describe.skipIf(skipInPrePush)('SMI-7282 stdout guard (spawn)', () => {
  beforeAll(() => {
    // Always rebuild (incremental tsc, quick when current): an old core guard
    // that merely exists would pass distState(). Core first, then mcp-server.
    const build = spawnSync(
      'npm',
      ['run', 'build', '--workspace=@skillsmith/core', '--workspace=@skillsmith/mcp-server'],
      { stdio: 'inherit', cwd: REPO_ROOT }
    )
    if (build.status !== 0) throw new Error('core/mcp-server build failed in beforeAll')
    const after = distState()
    if (after !== 'fresh') {
      throw new Error(
        `mcp-server dist is ${after} after building: ${DIST_ENTRY} must import @skillsmith/core/stdio/install and ${CORE_GUARD} must exist`
      )
    }
  }, 180_000)

  it('--version still answers on stdout', () => {
    const { version } = JSON.parse(readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8')) as {
      version: string
    }
    const run = spawnSync('node', [DIST_ENTRY, '--version'], { encoding: 'utf8' })
    expect(run.status).toBe(0)
    expect(run.stdout).toContain(version)
  })

  it('stdout carries only JSON-RPC while console methods fire, and their text reaches stderr', async () => {
    const { homeDir, cleanup: cleanupHome } = createIsolatedHome('skillsmith-stdout-guard-')
    const proc = spawn('node', [DIST_ENTRY], {
      env: {
        ...process.env,
        HOME: homeDir,
        SKILLSMITH_SKIP_SKILL_INSTALL: '1',
        SKILLSMITH_AUTO_UPDATE_CHECK: 'false',
        SKILLSMITH_TEST_CONSOLE_PROBE: '1',
        // SMI-7299: tier-1 auto-install writes skills and .skillsmith/manifest.json
        // relative to cwd; keep it off, and run in the isolated home regardless.
        SKILLSMITH_TIER1_AUTOINSTALL_DISABLE: '1',
      },
      cwd: homeDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const stderrChunks: string[] = []
    const stdoutChunks: string[] = []
    proc.stderr.on('data', (d: Buffer) => stderrChunks.push(d.toString()))
    proc.stdout.on('data', (d: Buffer) => stdoutChunks.push(d.toString()))

    const waitFor = (label: string, done: () => boolean, ms: number) =>
      new Promise<void>((resolve, reject) => {
        const timer = setInterval(() => {
          if (done()) {
            clearInterval(timer)
            clearTimeout(timeout)
            resolve()
          }
        }, 50)
        const timeout = setTimeout(() => {
          clearInterval(timer)
          reject(
            new Error(
              `timeout waiting for ${label}\nstderr:\n${stderrChunks.join('')}\nstdout:\n${stdoutChunks.join('')}`
            )
          )
        }, ms)
        proc.on('exit', (code) => {
          if (code !== null && code !== 0) {
            clearInterval(timer)
            clearTimeout(timeout)
            reject(new Error(`server exited ${code}; stderr:\n${stderrChunks.join('')}`))
          }
        })
      })

    try {
      // The probe fires right after "running"; wait for its last marker on either stream.
      await waitFor(
        'probe output',
        () => (stderrChunks.join('') + stdoutChunks.join('')).includes('SMI7282-PROBE-dir'),
        60_000
      )
      proc.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'smi-7282-test', version: '0.0.0' },
          },
        }) + '\n'
      )
      await waitFor('initialize response', () => stdoutChunks.join('').includes('"id":1'), 20_000)
      // A second request keeps the observed window open past startup, so
      // output written while serving a request is also checked.
      proc.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'
      )
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')
      await waitFor('tools/list response', () => stdoutChunks.join('').includes('"id":2'), 20_000)
    } finally {
      proc.kill('SIGTERM')
      cleanupHome()
    }

    const stdout = stdoutChunks.join('')
    const stderr = stderrChunks.join('')
    const lines = stdout.split('\n').filter((l) => l.trim() !== '')

    // Every stdout line is a JSON-RPC message.
    for (const line of lines) {
      let parsed: unknown
      expect(() => (parsed = JSON.parse(line)), `non-JSON on stdout: ${line}`).not.toThrow()
      expect((parsed as { jsonrpc?: string }).jsonrpc).toBe('2.0')
    }
    // Presence: the initialize response is among them, so stdout still works.
    const responses = lines.map((l) => JSON.parse(l) as { id?: number; result?: unknown })
    expect(responses.some((r) => r.id === 1 && r.result !== undefined)).toBe(true)
    expect(responses.some((r) => r.id === 2 && r.result !== undefined)).toBe(true)
    // Redirected, not dropped: every probe marker reached stderr.
    for (const marker of PROBE_MARKERS) expect(stderr).toContain(marker)
  }, 90_000)
})
