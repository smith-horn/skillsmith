/**
 * scripts/tests/ruflo-mcp-probe-start-file.test.ts -- SMI-7320 D-10: mcp-probe's --start-file gate.
 *
 * Runs scripts/ruflo-acceptance/mcp-probe.mjs against a fake line-delimited JSON-RPC server
 * that logs every method it receives. Without --start-file the probe behaves as before (no
 * gate field, no .waiting marker, the plan runs straight after the handshake); with it, the
 * handshake completes, <out>.waiting appears, and no tool call reaches the server until the
 * start file exists.
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// MCP_PROBE_UNDER_TEST points the cases at a mutated copy (red-tests).
const PROBE =
  process.env.MCP_PROBE_UNDER_TEST ??
  path.resolve(__dirname, '..', 'ruflo-acceptance', 'mcp-probe.mjs')
const SERVER = `
const fs = require('fs')
const log = process.argv[1]
let buf = ''
process.stdin.on('data', (c) => {
  buf += c
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i))
    buf = buf.slice(i + 1)
    fs.appendFileSync(log, m.method + '\\n')
    if (m.id !== undefined)
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '{}' }] } }) + '\\n')
  }
})
`
let DIR = ''
beforeAll(() => {
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-start-'))
  fs.writeFileSync(
    path.join(DIR, 'plan.json'),
    JSON.stringify([{ label: 's', method: 'tools/call', params: { name: 'x', arguments: {} } }])
  )
})
afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }))

const argv = (tag: string, extra: string[]) => [
  PROBE,
  '--out',
  path.join(DIR, `${tag}.json`),
  '--plan',
  path.join(DIR, 'plan.json'),
  ...extra,
  '--',
  process.execPath,
  '-e',
  SERVER,
  path.join(DIR, `${tag}.log`),
]
const methods = (tag: string) =>
  fs.existsSync(path.join(DIR, `${tag}.log`))
    ? fs
        .readFileSync(path.join(DIR, `${tag}.log`), 'utf8')
        .split('\n')
        .filter(Boolean)
    : []
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('mcp-probe --start-file', () => {
  it('without the flag: no gate field, no .waiting marker, the plan runs after the handshake', () => {
    const r = spawnSync(process.execPath, argv('plain', []), { encoding: 'utf8', timeout: 60_000 })
    const ev = JSON.parse(fs.readFileSync(path.join(DIR, 'plain.json'), 'utf8'))
    expect([r.status, ev.outcome], r.stderr).toEqual([0, 'ok'])
    expect('startGateMs' in ev).toBe(false)
    expect(fs.existsSync(path.join(DIR, 'plain.json.waiting'))).toBe(false)
    expect(methods('plain')).toEqual(['initialize', 'notifications/initialized', 'tools/call'])
  })
  it('with the flag: holds every tool call until the start file exists, then runs the plan', async () => {
    const start = path.join(DIR, 'go')
    const c = spawn(process.execPath, argv('gated', ['--start-file', start]), { stdio: 'ignore' })
    const exited = new Promise<number | null>((r) => c.on('exit', (code) => r(code)))
    const t0 = Date.now()
    while (!fs.existsSync(path.join(DIR, 'gated.json.waiting')) && Date.now() - t0 < 30_000)
      await sleep(20)
    await sleep(400)
    expect(methods('gated')).toEqual(['initialize', 'notifications/initialized'])
    fs.writeFileSync(start, '')
    expect(await exited).toBe(0)
    const ev = JSON.parse(fs.readFileSync(path.join(DIR, 'gated.json'), 'utf8'))
    expect(methods('gated')).toEqual(['initialize', 'notifications/initialized', 'tools/call'])
    expect(fs.existsSync(path.join(DIR, 'gated.json.waiting'))).toBe(true)
    expect([ev.outcome, typeof ev.startGateMs, ev.startGateMs >= 400]).toEqual([
      'ok',
      'number',
      true,
    ])
  }, 60_000)
  it('a start file that never appears: outcome start-gate-timeout, exit 6, no plan step sent', () => {
    const extra = ['--start-file', path.join(DIR, 'never'), '--start-timeout-ms', '300']
    const r = spawnSync(process.execPath, argv('timeout', extra), {
      encoding: 'utf8',
      timeout: 60_000,
    })
    const ev = JSON.parse(fs.readFileSync(path.join(DIR, 'timeout.json'), 'utf8'))
    expect([r.status, ev.outcome, ev.responses.length], r.stderr).toEqual([
      6,
      'start-gate-timeout',
      1,
    ])
    expect(methods('timeout')).toEqual(['initialize', 'notifications/initialized'])
    expect(ev.startGateMs).toBeGreaterThanOrEqual(300)
  }, 60_000)
})
