// ruflo-bridge-probe.client.mjs -- the bridge probe's minimal stdio JSON-RPC client.
//
// Split out of ruflo-bridge-probe.mjs (SMI-7349) when the fingerprint call took that
// file to the 500-line gate. Modeled on scripts/ruflo-acceptance/mcp-probe.mjs. The
// launcher path is passed in so the probe keeps the one definition of it.
import { spawn } from 'node:child_process'

import { FINGERPRINT_TEXT } from './lib/ruflo-embedding-fingerprint.mjs'

// SMI-7349: `generateMs`, when given, is called after the status reply and returns
// the time allowed for an `embeddings_generate` on FINGERPRINT_TEXT in the SAME
// session (0 = no time left: skip it). The result then carries `generate`:
// { ok: true, reply } or { ok: false, reason }.
export function callMemoryBridgeStatus(launcher, timeoutMs, generateMs = null) {
  return new Promise((resolve) => {
    const child = spawn(launcher, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    let buf = ''
    let stderr = ''
    const replies = new Map()
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8')
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!line.trim()) continue
        try {
          const msg = JSON.parse(line)
          if (msg.id != null) replies.set(msg.id, msg)
        } catch {
          // a non-JSON stdout line is not a reply
        }
      }
    })
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8')
    })
    let closed = null
    child.on('close', (code, signal) => {
      closed = { code, signal }
    })
    child.on('error', (e) => {
      closed = { code: null, signal: null, spawnError: e.message }
    })

    const send = (o) => {
      try {
        child.stdin.write(`${JSON.stringify(o)}\n`)
      } catch {
        // the child may already be gone
      }
    }
    const firstLauncherLine = () => {
      const line = stderr.split('\n').find((l) => l.startsWith('[ruflo]'))
      return line ?? (stderr.trim().split('\n')[0] || 'no stderr from the launcher')
    }

    // SMI-7349: initialize and memory_bridge_status share ONE timeoutMs. Before, each
    // waited the full timeoutMs, so a "30 s" call could take 60 s.
    const callDeadline = Date.now() + timeoutMs
    const waitFor = (id, onDone, ms = Math.max(0, callDeadline - Date.now())) => {
      const t0 = Date.now()
      const iv = setInterval(() => {
        if (replies.has(id)) {
          clearInterval(iv)
          onDone({ ok: true, message: replies.get(id) })
        } else if (closed) {
          clearInterval(iv)
          onDone({ ok: false, reason: firstLauncherLine() })
        } else if (Date.now() - t0 > ms) {
          clearInterval(iv)
          try {
            child.kill('SIGTERM')
          } catch {
            // best-effort
          }
          onDone({ ok: false, reason: `timeout waiting for the server after ${ms}ms` })
        }
      }, 25)
    }
    const finish = (result) => {
      try {
        child.stdin.end()
      } catch {
        // already gone
      }
      setTimeout(() => {
        try {
          child.kill('SIGTERM')
        } catch {
          // already gone
        }
      }, 500)
      resolve(result)
    }

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'ruflo-bridge-probe', version: '1' },
      },
    })
    waitFor(1, (initResult) => {
      if (!initResult.ok) return resolve(initResult)
      send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'memory_bridge_status', arguments: {} },
      })
      waitFor(2, (statusResult) => {
        if (!statusResult.ok) return finish(statusResult)
        const msg = statusResult.message
        if (msg.error) {
          return finish({ ok: false, reason: `JSON-RPC error: ${JSON.stringify(msg.error)}` })
        }
        let payload
        try {
          payload = JSON.parse(msg.result.content[0].text)
        } catch (e) {
          return finish({ ok: false, reason: `unparseable tool result: ${e.message}` })
        }
        if (generateMs === null) return finish({ ok: true, payload })
        const ms = generateMs()
        if (ms <= 0) {
          return finish({
            ok: true,
            payload,
            generate: { ok: false, reason: 'probe deadline reached before embeddings_generate' },
          })
        }
        send({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'embeddings_generate',
            arguments: { text: FINGERPRINT_TEXT, hyperbolic: false, normalize: true },
          },
        })
        waitFor(
          3,
          (gen) => {
            if (!gen.ok)
              return finish({ ok: true, payload, generate: { ok: false, reason: gen.reason } })
            if (gen.message.error) {
              return finish({
                ok: true,
                payload,
                generate: {
                  ok: false,
                  reason: `JSON-RPC error: ${JSON.stringify(gen.message.error)}`,
                },
              })
            }
            try {
              const reply = JSON.parse(gen.message.result.content[0].text)
              finish({ ok: true, payload, generate: { ok: true, reply } })
            } catch (e) {
              finish({
                ok: true,
                payload,
                generate: {
                  ok: false,
                  reason: `unparseable embeddings_generate result: ${e.message}`,
                },
              })
            }
          },
          ms
        )
      })
    })
  })
}
