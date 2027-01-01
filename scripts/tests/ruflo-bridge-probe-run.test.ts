/**
 * SMI-7349 (PR 3377 gate) -- the bridge probe's real orchestration, runProbe(d),
 * driven with fake side effects: the lock wait inside the one deadline, the
 * fingerprint reply reaching embeddingVerdict, the entry written, the exit code.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { readManifestedPin } from '../lib/ruflo-embedding-fingerprint.mjs'
import { loadFingerprint, FINGERPRINT_FILE } from '../lib/ruflo-embedding-fingerprint.mjs'
import { shouldProbe as realShouldProbe } from '../../packages/doc-retrieval-mcp/src/retrieval-log/ruflo-bridge-state.js'
import { createBudget, DEADLINE_MS } from '../ruflo-bridge-probe.budget.mjs'
import { realDeps, runProbe } from '../ruflo-bridge-probe.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(here, '..', '..')
const fx = (n: string) =>
  JSON.parse(readFileSync(path.join(here, 'fixtures', 'ruflo-embedding', n), 'utf8'))
const HEALTHY = fx('healthy-2026-12-15T21-56-08Z.json')
const D12 = fx('d12-model-removed-2026-12-15T22-45-56Z.json')
const NAN = fx('nan-weight-region-2026-12-15T22-01-00Z.json')
const PIN = readManifestedPin(REPO)

type Gen = { ok: true; reply: unknown } | { ok: false; reason: string }
interface Run {
  code: number
  entries: Array<{ verdict: string; reason: string }>
  log: string[]
  acquireTimeouts: number[]
  statusCalls: number
  d4Calls: number
}

/** One runProbe() with fakes. `startAgo` = how long the process has already lived (ms). */
async function run(opts: {
  status?: unknown
  generate?: Gen
  statusFails?: boolean
  lockFree?: boolean
  /** What acquireBridgeLock reports instead of a held lock. */
  lockFail?: { ok: false; reason: 'busy' | 'no-tool' | 'error'; detail?: string }
  /** writeEntryIfOwned's answer (false = the lock file was replaced). */
  writeOwned?: boolean
  startAgo?: number
  acquireTakes?: number
  pin?: unknown
  /** An entry another probe wrote; with it, the REAL shouldProbe decides. */
  prior?: { evaluatedAt: string; verdict: string }
}): Promise<Run> {
  let t = opts.startAgo ?? 0
  const r: Run = { code: -1, entries: [], log: [], acquireTimeouts: [], statusCalls: 0, d4Calls: 0 }
  const d = {
    budget: createBudget(0, () => t),
    key: 'k',
    now: () => 1_765_000_000_000 + t,
    acquireBridgeLock: async (timeoutMs: number) => {
      r.acquireTimeouts.push(timeoutMs)
      t += opts.acquireTakes ?? 0
      if (opts.lockFail) return opts.lockFail
      if (opts.lockFree === false) return { ok: false, reason: 'busy' }
      return { ok: true, handle: { fd: 3, file: 'f' } }
    },
    releaseBridgeLock: () => {},
    readState: () => (opts.prior ? { k: opts.prior } : {}),
    shouldProbe: opts.prior ? realShouldProbe : () => true,
    writeEntryIfOwned: (_k: string, entry: { verdict: string; reason: string }) => {
      r.entries.push(entry)
      return opts.writeOwned !== false
    },
    callMemoryBridgeStatus: async (_l: string, _ms: number, generateMs?: () => number) => {
      r.statusCalls += 1
      if (opts.statusFails) return { ok: false, reason: 'launcher refused' }
      const out: { ok: true; payload: unknown; generate?: Gen } = {
        ok: true,
        payload: opts.status ?? HEALTHY.status,
      }
      if (generateMs) out.generate = opts.generate ?? { ok: true, reply: HEALTHY.generate }
      return out
    },
    loadFingerprint: () => loadFingerprint(FINGERPRINT_FILE),
    readPin: () => opts.pin ?? PIN,
    writePayload: () => {},
    flushLog: (lines: string[]) => r.log.push(...lines),
    checkIdentity: () => {
      r.d4Calls += 1
      return { status: 'confirmed' }
    },
  }
  r.code = await runProbe(d)
  return r
}

describe('runProbe: the lock wait is inside the one deadline', () => {
  it('a fresh process waits at most what is left of the deadline', async () => {
    const r = await run({})
    expect(r.acquireTimeouts).toHaveLength(1)
    expect(r.acquireTimeouts[0]).toBeLessThanOrEqual(DEADLINE_MS)
  })
  it('a process already 50 s old waits at most 5 s, so it cannot outlive the SIGTERM waiting', async () => {
    const r = await run({ startAgo: 50_000 })
    expect(r.acquireTimeouts[0]).toBeLessThanOrEqual(DEADLINE_MS - 50_000)
  })
  it('an occupied lock: logs, exits 0, never asks the server, writes nothing', async () => {
    const r = await run({ lockFree: false })
    expect(r.code).toBe(0)
    expect(r.statusCalls).toBe(0)
    expect(r.entries).toEqual([])
    expect(r.log.join('\n')).toContain('lock not acquired within budget')
  })
  it('a lock acquired after the deadline: the server is not asked, and an unreadable verdict is written', async () => {
    const r = await run({ acquireTakes: DEADLINE_MS + 1 })
    expect(r.statusCalls).toBe(0)
    expect(r.entries.map((e) => e.verdict)).toEqual(['unreadable'])
    expect(r.code).toBe(2)
  })
  it('a late acquire after another probe wrote: the real debounce stops it before the server is asked', async () => {
    // The holder wrote 20 s into this probe's 30 s wait; shouldProbe is the real one.
    const fresh = {
      evaluatedAt: new Date(1_765_000_000_000 + 20_000).toISOString(),
      verdict: 'healthy',
    }
    const r = await run({ acquireTakes: 30_000, prior: fresh })
    expect(r.statusCalls).toBe(0)
    expect(r.entries).toEqual([])
    expect(r.code).toBe(0)
    expect(r.log.join('\n')).toContain('debounced')
  })
  it('control: the same late acquire with an entry 25 h old does probe, so the debounce is what stopped it above', async () => {
    const old = {
      evaluatedAt: new Date(1_765_000_000_000 - 25 * 3_600_000).toISOString(),
      verdict: 'healthy',
    }
    const r = await run({ acquireTakes: 30_000, prior: old })
    expect(r.statusCalls).toBeGreaterThan(0)
    expect(r.entries.map((e) => e.verdict)).toEqual(['healthy'])
  })
})

describe('runProbe: a lock that was not acquired is logged by its own cause (B5)', () => {
  const NOT_PROBED = (r: Run) => {
    expect(r.code).toBe(0)
    expect(r.statusCalls).toBe(0)
    expect(r.entries).toEqual([])
  }
  it('B5a busy: logs "another probe is live", exits 0 without probing', async () => {
    const r = await run({ lockFail: { ok: false, reason: 'busy' } })
    NOT_PROBED(r)
    expect(r.log.join('\n')).toContain('another probe is live')
  })
  it('B5b no-tool: logs the missing tool, not "another probe is live"; exits 0 without probing', async () => {
    const r = await run({ lockFail: { ok: false, reason: 'no-tool' } })
    NOT_PROBED(r)
    expect(r.log.join('\n')).toContain('no kernel lock tool')
    expect(r.log.join('\n')).not.toContain('another probe is live')
  })
  it('B5c error: logs the detail, not "another probe is live"; exits 0 without probing', async () => {
    const r = await run({
      lockFail: { ok: false, reason: 'error', detail: 'flock exited with status 7' },
    })
    NOT_PROBED(r)
    expect(r.log.join('\n')).toContain('flock exited with status 7')
    expect(r.log.join('\n')).not.toContain('another probe is live')
  })
  it('B6 (caller): a write refused because the lock file was replaced is logged as lock-lost', async () => {
    const r = await run({ writeOwned: false })
    expect(r.log.join('\n')).toContain('lock-lost')
    expect(r.code).toBe(0)
  })
})

describe('realDeps(): the production wiring runProbe is driven with', () => {
  it('D4 is handed the authority file and the served container, and nothing else is faked', () => {
    const reads: string[] = []
    const execs: string[][] = []
    const deps = realDeps({
      readFileSync: ((p: string) => {
        reads.push(p)
        return JSON.stringify({ generationUuid: 'g' })
      }) as unknown as typeof readFileSync,
      execFileSync: ((_cmd: string, args: string[]) => {
        execs.push(args)
        throw new Error('stop after the first docker call')
      }) as never,
    })
    const r = deps.checkIdentity(
      { agentdb: { totalEntries: 1 } },
      1,
      () => {},
      createBudget(0, () => 0)
    )
    expect(r.status).toBe('inconclusive')
    expect(reads).toHaveLength(1)
    expect(reads[0]).toMatch(/\/\.skillsmith\/ruflo-store\.json$/)
    expect(execs[0].slice(0, 2)).toEqual(['exec', 'skillsmith-ruflo-1'])
  })
  it('the fingerprint and the pin come from the committed files, and they agree', () => {
    const deps = realDeps()
    expect(deps.loadFingerprint().text).toBe('skillsmith ruflo bridge fingerprint')
    expect(deps.readPin().ok).toBe(true)
    expect(deps.loadFingerprint().cliVersion).toBe(deps.readPin().pin.cliVersion)
  })
})

describe('runProbe: the fingerprint reply reaches the written verdict', () => {
  it('healthy image: healthy, D4 runs, the log shows the comparison', async () => {
    const r = await run({})
    expect(r.entries.map((e) => e.verdict)).toEqual(['healthy'])
    expect(r.d4Calls).toBe(1)
    expect(r.log.join('\n')).toContain('fingerprint: healthy maxAbsDiff=0')
    expect(r.code).toBe(0)
  })
  it('D-12 (model removed, labelled onnx): degraded-embeddings is written, D4 skipped', async () => {
    const r = await run({ status: D12.status, generate: { ok: true, reply: D12.generate } })
    expect(r.entries.map((e) => e.verdict)).toEqual(['degraded-embeddings'])
    expect(r.d4Calls).toBe(0)
    expect(r.log.join('\n')).toMatch(/fingerprint: degraded-embeddings maxAbsDiff=0\.2/)
  })
  it('corrupted weights (384 nulls, labelled onnx): vector-invalid is written', async () => {
    const r = await run({ status: NAN.status, generate: { ok: true, reply: NAN.generate } })
    expect(r.entries.map((e) => e.verdict)).toEqual(['vector-invalid'])
  })
  it('a failed generate call: vector-invalid, and the reason names the failure', async () => {
    const r = await run({
      generate: { ok: false, reason: 'timeout waiting for the server after 5000ms' },
    })
    expect(r.entries.map((e) => e.verdict)).toEqual(['vector-invalid'])
    expect(r.entries[0].reason).toContain('timeout waiting for the server')
  })
  it('a reference that does not match the pin: reference-stale', async () => {
    const stale = { ok: true, pin: { ...(PIN as { pin: object }).pin, cliVersion: '9.9.9' } }
    const r = await run({ pin: stale })
    expect(r.entries.map((e) => e.verdict)).toEqual(['reference-stale'])
  })
})

describe('runProbe: exit codes (the writer records verdicts; only unreadable is non-zero)', () => {
  it('every recorded verdict exits 0, the three new ones included', async () => {
    const codes = await Promise.all([
      run({}),
      run({ status: D12.status, generate: { ok: true, reply: D12.generate } }),
      run({ status: NAN.status, generate: { ok: true, reply: NAN.generate } }),
      run({ pin: { ok: false, reason: 'x' } }),
    ])
    expect(codes.map((c) => [c.entries[0].verdict, c.code])).toEqual([
      ['healthy', 0],
      ['degraded-embeddings', 0],
      ['vector-invalid', 0],
      ['reference-stale', 0],
    ])
  })
  it('a server that cannot be reached exits 2 with an unreadable entry', async () => {
    const r = await run({ statusFails: true })
    expect(r.entries.map((e) => e.verdict)).toEqual(['unreadable'])
    expect(r.code).toBe(2)
  })
})
