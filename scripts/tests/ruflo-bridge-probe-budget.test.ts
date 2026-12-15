/**
 * SMI-7349 (plan R-2): the bridge probe's single deadline, D4 under it, and the
 * client's fingerprint call. The invariant: the probe always reaches its state
 * write before the hook's 60 s SIGTERM, whatever the lock wait or D4 cost.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, describe, expect, it } from 'vitest'

import { FINGERPRINT_TEXT } from '../lib/ruflo-embedding-fingerprint.mjs'
import {
  createBudget,
  D4_EXEC_MS,
  DEADLINE_MS,
  HOOK_SIGTERM_MS,
  NOMINAL,
  WRITE_RESERVE_MS,
} from '../ruflo-bridge-probe.budget.mjs'
import { callMemoryBridgeStatus } from '../ruflo-bridge-probe.client.mjs'
import { checkIndependentIdentity } from '../ruflo-bridge-probe.identity.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const FIX = JSON.parse(
  readFileSync(
    path.join(here, 'fixtures', 'ruflo-embedding', 'healthy-2026-12-15T21-56-08Z.json'),
    'utf8'
  )
)

describe('the budget', () => {
  it('the nominal waits, with nothing else, fit before the SIGTERM with the write reserve', () => {
    const sum = NOMINAL.firstCall + NOMINAL.generate + NOMINAL.secondCall + NOMINAL.d4
    expect(DEADLINE_MS).toBe(HOOK_SIGTERM_MS - WRITE_RESERVE_MS)
    expect(sum).toBeLessThanOrEqual(DEADLINE_MS)
  })

  it('a slice is min(nominal, time left), and 0 once the deadline has passed', () => {
    let t = 1_000
    const b = createBudget(1_000, () => t)
    expect(b.slice(30_000)).toBe(30_000)
    t = 1_000 + DEADLINE_MS - 2_000
    expect(b.slice(30_000)).toBe(2_000)
    t = 1_000 + DEADLINE_MS + 1
    expect(b.slice(30_000)).toBe(0)
  })

  it('a long lock wait shrinks every later wait, so the writer still meets its deadline', () => {
    let t = 0
    const b = createBudget(0, () => t)
    t = 40_000 // the lock wait
    const granted = [b.slice(NOMINAL.firstCall)]
    t += granted[0]
    granted.push(b.slice(NOMINAL.generate))
    t += granted[1]
    granted.push(b.slice(NOMINAL.secondCall))
    expect(granted).toEqual([15_000, 0, 0])
    expect(t).toBeLessThanOrEqual(DEADLINE_MS)
  })

  it('a child budget ends at the earlier of its own cap and the parent deadline', () => {
    let t = 0
    const b = createBudget(0, () => t)
    expect(b.child(10_000).deadlineAt).toBe(10_000)
    t = DEADLINE_MS - 3_000
    expect(b.child(10_000).deadlineAt).toBe(DEADLINE_MS)
  })
})

describe('D4 under the budget', () => {
  const authority = JSON.stringify({ generationUuid: 'g' })
  const deps = (
    exec: (cmd: string, args: string[], opts: { timeout: number }) => string,
    budget?: unknown
  ) => ({
    execFileSync: exec,
    readFileSync: () => authority,
    CONTAINER_NAME: 'c',
    AGENTDB_DB_PATH: '/srv/ruflo/.swarm/agentdb-memory.db',
    AUTHORITY_FILE: '/x',
    budget,
  })

  it('the granted exec timeouts never add up past the D4 cap, however slow each call is', () => {
    let t = 0
    const parent = createBudget(0, () => t)
    const timeouts: number[] = []
    // Each docker exec uses its whole allowance and returns an answer that keeps D4 going
    // (two holders on the expected inode), so D4 asks for as many calls as it can.
    const exec = (_c: string, args: string[], opts: { timeout: number }) => {
      timeouts.push(opts.timeout)
      t += opts.timeout
      const joined = args.join(' ')
      if (joined.includes('cmdline'))
        return '7 /srv/ruflo/.swarm/agentdb-memory.db\n8 /srv/ruflo/.swarm/agentdb-memory.db\n'
      if (joined.includes('/fd/*')) return '/srv/ruflo/.swarm/agentdb-memory.db\n'
      if (joined.includes('stat')) return '1:2'
      return 'g'
    }
    const r = checkIndependentIdentity(
      { agentdb: { totalEntries: 1 } },
      1,
      () => {},
      deps(exec, parent.child(NOMINAL.d4))
    )
    expect(timeouts.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(NOMINAL.d4)
    expect(Math.max(...timeouts)).toBeLessThanOrEqual(D4_EXEC_MS)
    expect(r.status).toBe('inconclusive')
    expect(r.detail).toContain('D4 deadline reached')
  })

  it('with no time left it asks nothing and reports inconclusive, never confirmed', () => {
    const calls: string[] = []
    const exec = (_c: string, args: string[]) => {
      calls.push(args.join(' '))
      return ''
    }
    const spent = createBudget(0, () => DEADLINE_MS + 1)
    const r = checkIndependentIdentity({}, 1, () => {}, deps(exec, spent))
    expect(calls).toEqual([])
    expect(r.status).toBe('inconclusive')
  })

  it('a caller that passes no budget keeps the old fixed ceiling', () => {
    const seen: number[] = []
    const exec = (_c: string, _a: string[], opts: { timeout: number }) => {
      seen.push(opts.timeout)
      throw new Error('stop after one call')
    }
    checkIndependentIdentity({}, 1, () => {}, deps(exec))
    expect(seen).toEqual([D4_EXEC_MS])
  })
})

describe('the client: status, then embeddings_generate in the same session', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'smi7349-fake-launcher-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  // A fake launcher: speaks just enough MCP, logs every request, and behaves per argv-free
  // files beside it (the client passes no arguments and no environment of its own).
  const fake = (name: string, mode: string, initDelay = 0, statusDelay = 0) => {
    const file = path.join(dir, name)
    const log = `${file}.log`
    writeFileSync(
      file,
      `#!/usr/bin/env node
const fs = require('fs')
const status = ${JSON.stringify(FIX.status)}
const generate = ${JSON.stringify(FIX.generate)}
let buf = ''
const reply = (id, result, ms = 0) => setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n'), ms)
process.stdin.on('data', (d) => {
  buf += d
  let nl
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1)
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method: m.method, name: m.params && m.params.name, args: m.params && m.params.arguments }) + '\\n')
    if (m.method === 'initialize') reply(m.id, {}, ${initDelay})
    else if (m.params && m.params.name === 'memory_bridge_status') reply(m.id, { content: [{ text: JSON.stringify(status) }] }, ${statusDelay})
    else if (m.params && m.params.name === 'embeddings_generate') {
      if (${JSON.stringify(mode)} === 'ok') reply(m.id, { content: [{ text: JSON.stringify(generate) }] })
      else if (${JSON.stringify(mode)} === 'error') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -1, message: 'boom' } }) + '\\n')
    }
  }
})
`
    )
    chmodSync(file, 0o755)
    return {
      file,
      requests: () =>
        readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l)),
    }
  }

  it('sends embeddings_generate on FINGERPRINT_TEXT, normalized, and returns the reply', async () => {
    const f = fake('ok.js', 'ok')
    const r = await callMemoryBridgeStatus(f.file, 5_000, () => 2_000)
    expect(r.ok).toBe(true)
    expect(r.generate).toEqual({ ok: true, reply: FIX.generate })
    const gen = f.requests().find((q) => q.name === 'embeddings_generate')
    expect(gen.args).toEqual({ text: FINGERPRINT_TEXT, hyperbolic: false, normalize: true })
  })

  it('a generate that never answers is reported as a failed call, with the status payload kept', async () => {
    const f = fake('hang.js', 'hang')
    const r = await callMemoryBridgeStatus(f.file, 5_000, () => 300)
    expect(r.ok).toBe(true)
    expect(r.payload).toEqual(FIX.status)
    expect(r.generate.ok).toBe(false)
    expect(r.generate.reason).toContain('timeout')
  })

  it('a JSON-RPC error from generate is reported as a failed call', async () => {
    const f = fake('err.js', 'error')
    const r = await callMemoryBridgeStatus(f.file, 5_000, () => 2_000)
    expect(r.generate.ok).toBe(false)
    expect(r.generate.reason).toContain('boom')
  })

  it('with no time left for generate it is never sent', async () => {
    const f = fake('skip.js', 'ok')
    const r = await callMemoryBridgeStatus(f.file, 5_000, () => 0)
    expect(r.generate.ok).toBe(false)
    expect(f.requests().some((q) => q.name === 'embeddings_generate')).toBe(false)
  })

  it('initialize and status share ONE timeout: 600 ms + 600 ms does not fit in 1000 ms', async () => {
    const f = fake('slow.js', 'ok', 600, 600)
    const r = await callMemoryBridgeStatus(f.file, 1_000)
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('timeout')
  })

  it('without a generate step the result carries no generate field (D4 second call)', async () => {
    const f = fake('plain.js', 'ok')
    const r = await callMemoryBridgeStatus(f.file, 5_000)
    expect(r.ok).toBe(true)
    expect(r.generate).toBeUndefined()
    expect(f.requests().some((q) => q.name === 'embeddings_generate')).toBe(false)
  })
})
