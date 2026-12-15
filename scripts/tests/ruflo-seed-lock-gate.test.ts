/**
 * SMI-6744 -- scripts/ruflo-seed/lock-gate.mjs test suite.
 * Pure Node builtins; runs on the host. The CLI is exercised as a real child
 * process against fixture lockfiles written to a fresh temp directory, and the
 * exported compareLocks() is unit-tested directly.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
// @ts-expect-error -- plain .mjs module without type declarations
import { compareLocks, WATCHED_NAMES, isWatched } from '../ruflo-seed/lock-gate.mjs'

const GATE = path.resolve(__dirname, '../ruflo-seed/lock-gate.mjs')

type Pk = Record<
  string,
  { version: string; integrity?: string | null; resolved?: string | null; name?: string }
>
const REG = 'https://registry.npmjs.org/'
// An entry without an explicit resolved / integrity gets the exact registry
// tarball URL for its name+version and a stub integrity, so registry binding
// (SMI-7233) only trips on tests that break one on purpose. null strips the
// field from the lock line.
const lock = (pk: Pk) => {
  const packages: Record<string, object> = { '': { name: 'seed' } }
  for (const [p, e] of Object.entries(pk)) {
    const name = p.slice(p.lastIndexOf('node_modules/') + 13)
    const unscoped = name.slice(name.lastIndexOf('/') + 1)
    const { resolved, integrity, ...rest } = e
    const entry: Record<string, unknown> = { ...rest }
    if (resolved !== null)
      entry.resolved = resolved ?? `${REG}${name}/-/${unscoped}-${e.version}.tgz`
    if (integrity !== null) entry.integrity = integrity ?? 'sha512-stub'
    packages[p] = entry
  }
  return { lockfileVersion: 3, packages }
}

let dir: string
let n = 0
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-gate-'))
})
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function write(content: unknown): string {
  const f = path.join(dir, `f${n++}.json`)
  fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content))
  return f
}

function run(before: unknown, after: unknown, accepts: string[] = []) {
  const args = [GATE, write(before), write(after)]
  for (const a of accepts) args.push('--accept', a)
  const r = spawnSync(process.execPath, args, { encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

const base: Pk = {
  'node_modules/agentdb': { version: '3.10.1' },
  'node_modules/agentic-flow': { version: '3.5.5' },
  'node_modules/agentic-flow/node_modules/agentdb': { version: '1.6.1' },
  'node_modules/lodash': { version: '4.0.0' },
}
const bump = (extra: Pk): Pk => ({ ...base, ...extra })

describe('lock-gate', () => {
  it('exports the watched-name list', () => {
    expect(WATCHED_NAMES).toContain('agentdb')
    expect(WATCHED_NAMES).toContain('@ruvector/core')
    expect(WATCHED_NAMES).toHaveLength(12)
  })

  it('identical locks exit 0 with nothing unaccepted', () => {
    const r = run(lock(base), lock(base))
    expect(r.code).toBe(0)
    expect(r.out).toContain('added 0, removed 0, changed 0')
    expect(r.out).not.toContain('UNACCEPTED')
  })

  it('unwatched version change exits 0 and is listed as changed', () => {
    const r = run(lock(base), lock(bump({ 'node_modules/lodash': { version: '4.1.0' } })))
    expect(r.code).toBe(0)
    expect(r.out).toContain('node_modules/lodash 4.0.0 -> 4.1.0')
    expect(r.out).toContain('changed 1')
  })

  it('R-4a: root agentdb 3.10.1 -> 3.10.2 exits 1 naming the root path', () => {
    const r = run(lock(base), lock(bump({ 'node_modules/agentdb': { version: '3.10.2' } })))
    expect(r.code).toBe(1)
    expect(r.out).toContain('UNACCEPTED changed node_modules/agentdb 3.10.1 -> 3.10.2')
    expect(r.out).not.toContain('UNACCEPTED changed node_modules/agentic-flow/node_modules/agentdb')
  })

  it('R-4b: edited nested agentdb copy names the nested path, not the root', () => {
    const nested = 'node_modules/agentic-flow/node_modules/agentdb'
    const r = run(lock(base), lock(bump({ [nested]: { version: '1.6.2' } })))
    expect(r.code).toBe(1)
    expect(r.out).toContain(`UNACCEPTED changed ${nested} 1.6.1 -> 1.6.2`)
    expect(r.out).not.toContain('UNACCEPTED changed node_modules/agentdb ')
  })

  it('R-4c: added nested better-sqlite3 exits 1 as kind added', () => {
    const p = 'node_modules/foo/node_modules/better-sqlite3'
    const r = run(lock(base), lock(bump({ [p]: { version: '9.0.0' } })))
    expect(r.code).toBe(1)
    expect(r.out).toContain(`UNACCEPTED added ${p} - -> 9.0.0`)
  })

  it('removed watched path exits 1 unless accepted with @removed', () => {
    const after: Pk = { ...base }
    delete after['node_modules/agentdb']
    const bad = run(lock(base), lock(after))
    expect(bad.code).toBe(1)
    expect(bad.out).toContain('UNACCEPTED removed node_modules/agentdb 3.10.1 -> -')
    const ok = run(lock(base), lock(after), ['node_modules/agentdb@removed'])
    expect(ok.code).toBe(0)
  })

  it('exact path@newVersion accepts; wrong version still fails', () => {
    const after = lock(bump({ 'node_modules/agentdb': { version: '3.10.2' } }))
    expect(run(lock(base), after, ['node_modules/agentdb@3.10.2']).code).toBe(0)
    const wrong = run(lock(base), after, ['node_modules/agentdb@3.10.3'])
    expect(wrong.code).toBe(1)
    expect(wrong.out).toContain('UNACCEPTED changed node_modules/agentdb')
    expect(wrong.out).toContain('UNUSED-ACCEPT node_modules/agentdb@3.10.3')
  })

  it('an accept naming the root path does not accept the nested path', () => {
    const nested = 'node_modules/agentic-flow/node_modules/agentdb'
    const after = lock(bump({ [nested]: { version: '1.6.2' } }))
    const r = run(lock(base), after, ['node_modules/agentdb@1.6.2'])
    expect(r.code).toBe(1)
    expect(r.out).toContain(`UNACCEPTED changed ${nested}`)
  })

  it('an unused accept spec exits 1 with UNUSED-ACCEPT', () => {
    const r = run(lock(base), lock(base), ['node_modules/agentdb@9.9.9'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('UNUSED-ACCEPT node_modules/agentdb@9.9.9')
  })

  it('invalid JSON exits 2', () => {
    const r = run(lock(base), '{not json')
    expect(r.code).toBe(2)
  })

  it('a lock without packages exits 2', () => {
    expect(run(lock(base), { lockfileVersion: 3 }).code).toBe(2)
    expect(run({ packages: [] }, lock(base)).code).toBe(2)
  })

  it('usage errors exit 2', () => {
    const r = spawnSync(process.execPath, [GATE, write(lock(base))], { encoding: 'utf8' })
    expect(r.status).toBe(2)
  })

  // Scoped watched names: the name is everything after the LAST node_modules/,
  // including its '@scope/' segment, so these pin that a scoped package is
  // still recognised as watched (a last-'/'-segment name would miss both).
  const scopedBase: Pk = {
    ...base,
    'node_modules/@claude-flow/memory': { version: '3.0.0' },
    'node_modules/agentic-flow/node_modules/@ruvector/core': { version: '0.1.0' },
  }

  it('a scoped watched root change exits 1 naming the scoped path', () => {
    const p = 'node_modules/@claude-flow/memory'
    const r = run(lock(scopedBase), lock({ ...scopedBase, [p]: { version: '3.0.2' } }))
    expect(r.code).toBe(1)
    expect(r.out).toContain(`UNACCEPTED changed ${p} 3.0.0 -> 3.0.2`)
  })

  it('a nested scoped watched change exits 1 naming the nested path', () => {
    const p = 'node_modules/agentic-flow/node_modules/@ruvector/core'
    const r = run(lock(scopedBase), lock({ ...scopedBase, [p]: { version: '0.2.0' } }))
    expect(r.code).toBe(1)
    expect(r.out).toContain(`UNACCEPTED changed ${p} 0.1.0 -> 0.2.0`)
  })

  it("an accept for a scoped path matches across the '@' in the path", () => {
    const p = 'node_modules/@claude-flow/memory'
    const r = run(lock(scopedBase), lock({ ...scopedBase, [p]: { version: '3.0.2' } }), [
      `${p}@3.0.2`,
    ])
    expect(r.code).toBe(0)
    expect(r.out).not.toContain('UNACCEPTED')
    expect(r.out).not.toContain('UNUSED-ACCEPT')
  })

  it('a same-version integrity change at a watched path exits 1 and says why', () => {
    const p = 'node_modules/agentdb'
    const before = lock(bump({ [p]: { version: '3.10.1', integrity: 'sha512-AAA' } }))
    const after = lock(bump({ [p]: { version: '3.10.1', integrity: 'sha512-BBB' } }))
    const r = run(before, after)
    expect(r.code).toBe(1)
    expect(r.out).toContain(`UNACCEPTED changed ${p} 3.10.1 -> 3.10.1 (integrity changed)`)
    expect(run(before, after, [`${p}@3.10.1`]).code).toBe(0)
  })

  describe('registry binding (SMI-7233)', () => {
    const p = 'node_modules/agentdb'
    const evil = 'https://evil.example/agentdb-3.10.2.tgz'
    const moved = (e: Pk[string]) => lock(bump({ [p]: e }))

    it('a non-registry resolved fails even when the line is accepted', () => {
      const after = moved({ version: '3.10.2', resolved: evil, integrity: 'sha512-ZZZ' })
      const r = run(lock(base), after, [`${p}@3.10.2`])
      expect(r.code).toBe(1)
      // acceptance did work (nothing unaccepted/unused), so the exit-1 is the binding alone
      expect(r.out).not.toContain('UNACCEPTED')
      expect(r.out).not.toContain('UNUSED-ACCEPT')
      expect(r.out).toContain(`NON-REGISTRY changed ${p}@3.10.2 resolved=${evil}`)
    })

    const withShape = (e: Pk[string]) => run(lock(base), moved(e), [`${p}@3.10.2`])

    it('rejects another package tarball, a wrong version, and missing integrity', () => {
      const other = `${REG}evil-pkg/-/evil-pkg-6.6.6.tgz`
      const stale = `${REG}agentdb/-/agentdb-0.0.1.tgz`
      const cases: [string, Pk[string]][] = [
        ['another package tarball', { version: '3.10.2', resolved: other }],
        ['wrong version', { version: '3.10.2', resolved: stale }],
        ['missing integrity', { version: '3.10.2', integrity: null }],
        ['empty integrity', { version: '3.10.2', integrity: '' }],
      ]
      for (const [label, e] of cases) {
        const r = withShape(e)
        expect(r.code, label).toBe(1)
        expect(r.out, label).not.toContain('UNACCEPTED')
        expect(r.out, label).toContain(`NON-REGISTRY changed ${p}@3.10.2`)
      }
    })

    it('the exact-shape line passes, scoped names included', () => {
      const exact = `${REG}agentdb/-/agentdb-3.10.2.tgz`
      expect(withShape({ version: '3.10.2', resolved: exact, integrity: 'sha512-OK' }).code).toBe(0)
      const sp = 'node_modules/@ruvector/sona'
      const good = `${REG}@ruvector/sona/-/sona-0.1.12.tgz`
      const ok = run(
        lock({ ...base, [sp]: { version: '0.1.11' } }),
        lock({ ...base, [sp]: { version: '0.1.12', resolved: good } }),
        [`${sp}@0.1.12`]
      )
      expect(ok.code).toBe(0)
      const bad = `${REG}@ruvector/sona/-/other-0.1.12.tgz`
      const nok = run(
        lock({ ...base, [sp]: { version: '0.1.11' } }),
        lock({ ...base, [sp]: { version: '0.1.12', resolved: bad } }),
        [`${sp}@0.1.12`]
      )
      expect(nok.code).toBe(1)
      expect(nok.out).toContain('NON-REGISTRY')
    })

    it('rejects prefix look-alikes, git/file urls and a missing resolved', () => {
      for (const resolved of [
        'https://registry.npmjs.org.evil.example/agentdb/-/agentdb-3.10.2.tgz',
        'http://registry.npmjs.org/agentdb/-/agentdb-3.10.2.tgz',
        'git+https://github.com/x/agentdb.git#abc',
        'file:../agentdb',
        null,
      ]) {
        const r = run(lock(base), moved({ version: '3.10.2', resolved }), [`${p}@3.10.2`])
        expect(r.code, String(resolved)).toBe(1)
        expect(r.out, String(resolved)).toContain('NON-REGISTRY')
      }
    })

    it('an added watched line is bound too', () => {
      const a = 'node_modules/foo/node_modules/better-sqlite3'
      const r = run(lock(base), lock(bump({ [a]: { version: '9.0.0', resolved: evil } })), [
        `${a}@9.0.0`,
      ])
      expect(r.code).toBe(1)
      expect(r.out).toContain(`NON-REGISTRY added ${a}@9.0.0`)
    })

    it('a registry-resolved accepted line exits 0 and prints resolved + integrity', () => {
      const resolved = `${REG}agentdb/-/agentdb-3.10.2.tgz`
      const r = run(lock(base), moved({ version: '3.10.2', resolved, integrity: 'sha512-OK' }), [
        `${p}@3.10.2`,
      ])
      expect(r.code).toBe(0)
      expect(r.out).not.toContain('NON-REGISTRY')
      expect(r.out).toContain(`ACCEPTED ${p}@3.10.2 resolved=${resolved} integrity=sha512-OK`)
    })

    // npm aliases: the install path names one package, the lock entry's `name` and the
    // tarball name the real one. The real one decides watching and binding.
    it('an alias of agentdb is watched under its install path, and binds as agentdb', () => {
      const a = 'node_modules/db-adapter'
      const real = `${REG}agentdb/-/agentdb-3.10.2.tgz`
      const after = lock(bump({ [a]: { version: '3.10.2', name: 'agentdb', resolved: real } }))
      const r = run(lock(base), after)
      expect(r.code).toBe(1)
      expect(r.out).toContain(`UNACCEPTED added ${a} - -> 3.10.2`)
      const ok = run(lock(base), after, [`${a}@3.10.2`])
      expect(ok.code).toBe(0)
      expect(ok.out).not.toContain('NON-REGISTRY')
    })

    it('a line naming agentdb only through its tarball is watched, and fails the binding', () => {
      const a = 'node_modules/db-adapter'
      const real = `${REG}agentdb/-/agentdb-3.10.2.tgz`
      const after = lock(bump({ [a]: { version: '3.10.2', resolved: real } }))
      const r = run(lock(base), after, [`${a}@3.10.2`])
      // The accept was used, so the line was watched and the exit 1 is the binding alone.
      expect(r.out).not.toContain('UNUSED-ACCEPT')
      expect(r.code).toBe(1)
      expect(r.out).toContain(`NON-REGISTRY added ${a}@3.10.2`)
    })

    it('a scoped alias of @ruvector/core is watched', () => {
      const a = 'node_modules/vec-core'
      const real = `${REG}@ruvector/core/-/core-0.1.30.tgz`
      const after = lock(
        bump({ [a]: { version: '0.1.30', name: '@ruvector/core', resolved: real } })
      )
      const r = run(lock(base), after)
      expect(r.code).toBe(1)
      expect(r.out).toContain(`UNACCEPTED added ${a} - -> 0.1.30`)
    })

    it('a watched path holding another package fails closed, even accepted with its exact tarball', () => {
      const lodash = `${REG}lodash/-/lodash-4.17.21.tgz`
      const after = lock(bump({ [p]: { version: '4.17.21', name: 'lodash', resolved: lodash } }))
      const r = run(lock(base), after, [`${p}@4.17.21`])
      expect(r.out).not.toContain('UNUSED-ACCEPT')
      expect(r.code).toBe(1)
      expect(r.out).toContain(`NON-REGISTRY changed ${p}@4.17.21`)
    })

    it('an accepted scoped alias binds to its exact scoped tarball', () => {
      const a = 'node_modules/vec-core'
      const real = `${REG}@ruvector/core/-/core-0.1.30.tgz`
      const after = lock(
        bump({ [a]: { version: '0.1.30', name: '@ruvector/core', resolved: real } })
      )
      const ok = run(lock(base), after, [`${a}@0.1.30`])
      expect(ok.code).toBe(0)
      expect(ok.out).not.toContain('NON-REGISTRY')
      const wrong = `${REG}@ruvector/core/-/other-0.1.30.tgz`
      const bad = lock(
        bump({ [a]: { version: '0.1.30', name: '@ruvector/core', resolved: wrong } })
      )
      expect(run(lock(base), bad, [`${a}@0.1.30`]).out).toContain('NON-REGISTRY')
    })

    it('a changed alias line is watched and must be accepted', () => {
      const a = 'node_modules/db-adapter'
      const at = (v: string) => `${REG}agentdb/-/agentdb-${v}.tgz`
      const before = lock(
        bump({ [a]: { version: '3.10.1', name: 'agentdb', resolved: at('3.10.1') } })
      )
      const after = lock(
        bump({ [a]: { version: '3.10.2', name: 'agentdb', resolved: at('3.10.2') } })
      )
      const r = run(before, after)
      expect(r.code).toBe(1)
      expect(r.out).toContain(`UNACCEPTED changed ${a} 3.10.1 -> 3.10.2`)
      expect(run(before, after, [`${a}@3.10.2`]).code).toBe(0)
    })

    it('an alias of an unwatched package stays unwatched (no over-match)', () => {
      const a = 'node_modules/react-is-18'
      const real = `${REG}react-is/-/react-is-18.3.1.tgz`
      const after = lock(bump({ [a]: { version: '18.3.1', name: 'react-is', resolved: real } }))
      const r = run(lock(base), after)
      expect(r.code).toBe(0)
      expect(r.out).not.toContain('UNACCEPTED')
    })

    it('a non-registry resolved on an UNWATCHED line does not trip the binding', () => {
      const l = 'node_modules/lodash'
      const r = run(lock(base), lock(bump({ [l]: { version: '4.1.0', resolved: evil } })))
      expect(r.code).toBe(0)
      expect(r.out).toContain('node_modules/lodash 4.0.0 -> 4.1.0')
      expect(r.out).not.toContain('NON-REGISTRY')
    })

    it('a removed watched line needs no resolved', () => {
      const after: Pk = { ...base }
      delete after[p]
      expect(run(lock(base), lock(after), [`${p}@removed`]).code).toBe(0)
    })
  })

  describe('platform binaries are watched with their parent (SMI-7233)', () => {
    const watchedCases = [
      'node_modules/ruvector-core-linux-arm64-gnu',
      'node_modules/ruvector-core',
      'node_modules/@ruvector/sona-linux-arm64-gnu',
      'node_modules/@ruvector/rvf-node-linux-arm64-gnu',
      'node_modules/@ruvector/some-brand-new-pkg',
      'node_modules/agentdb/node_modules/@ruvector/sona-linux-x64-musl',
      'node_modules/better-sqlite3-linux-x64-gnu',
      'node_modules/onnxruntime-node-darwin-arm64',
      'node_modules/ruvector-onnx-embeddings-wasm',
      'node_modules/ruvector-attention-wasm',
      'node_modules/ruvector-graph-transformer-wasm',
      'node_modules/ruvector-core-extra',
    ]
    for (const p of watchedCases) {
      it(`watched: ${p}`, () => {
        const before = lock({ ...base, [p]: { version: '1.0.0' } })
        const after = lock({ ...base, [p]: { version: '1.0.1' } })
        const r = run(before, after)
        expect(r.code).toBe(1)
        expect(r.out).toContain(`UNACCEPTED changed ${p} 1.0.0 -> 1.0.1`)
        expect(run(before, after, [`${p}@1.0.1`]).code).toBe(0)
      })
    }

    const unwatchedCases = [
      'node_modules/@img/sharp-linux-arm64',
      'node_modules/@rollup/rollup-darwin-arm64',
      'node_modules/@napi-rs/keyring-linux-arm64-gnu',
      'node_modules/@agntcy/slim-bindings-linux-arm64-gnu',
      'node_modules/not-agentdb-linux-x64-gnu',
      'node_modules/xruvector-core',
    ]
    for (const p of unwatchedCases) {
      it(`unwatched: ${p}`, () => {
        const r = run(
          lock({ ...base, [p]: { version: '1.0.0' } }),
          lock({ ...base, [p]: { version: '1.0.1' } })
        )
        // presence: the change is seen; absence: it is not gated
        expect(r.out).toContain(`${p} 1.0.0 -> 1.0.1`)
        expect(r.out).toContain('changed 1')
        expect(r.out).not.toContain('UNACCEPTED')
        expect(r.code).toBe(0)
      })
    }

    it('isWatched: suffix strip does not over-match', () => {
      expect(isWatched('agentdb-linux-arm64-gnu')).toBe(true)
      expect(isWatched('@ruvector/x')).toBe(true)
      expect(isWatched('ruvector-core-win32-x64-msvc')).toBe(true)
      expect(isWatched('lodash-linux-x64-gnu')).toBe(false)
      expect(isWatched('ruvector-core-extra')).toBe(true)
      expect(isWatched('ruvector-onnx-embeddings-wasm')).toBe(true)
      expect(isWatched('ruvectorx')).toBe(false)
      expect(isWatched('my-ruvector-thing')).toBe(false)
    })
  })

  it('run through a symlink with no arguments, the gate still exits 2 (usage)', () => {
    const link = path.join(dir, 'lock-gate-link.mjs')
    fs.symlinkSync(GATE, link)
    const r = spawnSync(process.execPath, [link], { encoding: 'utf8' })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('usage:')
  })

  it('compareLocks classifies by path and matches name after the last node_modules/', () => {
    const r = compareLocks(
      lock(base).packages,
      lock(bump({ 'node_modules/agentic-flow/node_modules/agentdb': { version: '1.6.2' } }))
        .packages,
      []
    )
    expect(r.changed.map((l: { path: string }) => l.path)).toEqual([
      'node_modules/agentic-flow/node_modules/agentdb',
    ])
    expect(r.watched).toHaveLength(1)
    expect(r.unaccepted[0].kind).toBe('changed')
    expect(r.unaccepted[0].name).toBe('agentdb')
  })

  it('compareLocks ignores the root key', () => {
    const a = { '': { version: '1' } }
    const b = { '': { version: '2' } }
    const r = compareLocks(a, b, [])
    expect(r.changed).toHaveLength(0)
  })
})
