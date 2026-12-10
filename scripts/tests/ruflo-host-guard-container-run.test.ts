/**
 * SMI-7338: container-confined ruflo work through the ruflo host guard.
 * Plan: docs/internal/implementation/smi-7338-ruflo-host-guard-container-confined.md.
 *
 * Every row asserts the action AND the deny predicate, so a denial that
 * moves to a different predicate fails its row (the plan's "Case table").
 * The rows live in `fixtures/ruflo-host-guard-container-cases.mjs`, which is
 * also the runner the plan's live confirmation step uses.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { decide } from '../ruflo-host-guard.mjs'
import { PROBE_OPTIONS } from '../lib/ruflo-host-guard-container-run.mjs'
import { CONTAINER_CASES, labelOf } from './fixtures/ruflo-host-guard-container-cases.mjs'

const MCP_PROBE_PATH = fileURLToPath(new URL('../ruflo-acceptance/mcp-probe.mjs', import.meta.url))

function verdictOf(command: string): { action: string; label: string | null } {
  const result = decide({ tool_name: 'Bash', tool_input: { command } }, {})
  return {
    action: result.action,
    label: result.action === 'deny' ? labelOf(result.json) : null,
  }
}

describe('SMI-7338 case table (plan § Verification)', () => {
  it('carries every row of the plan table, each id once', () => {
    const ids = CONTAINER_CASES.map(([id]) => id)
    expect(ids).toHaveLength(109)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it.each(CONTAINER_CASES)('%s %s -> %s %s', (_id, _desc, action, label, command) => {
    expect(verdictOf(command)).toEqual({ action, label })
  })
})

describe('mcp-probe peel option set (plan § Surface Grounding)', () => {
  it("equals mcp-probe.mjs parseArgs's own value options", () => {
    const source = readFileSync(MCP_PROBE_PATH, 'utf8')
    const parsed = [...source.matchAll(/a === '(--[a-z-]+)'/g)].map((m) => m[1])
    expect(parsed.length).toBeGreaterThan(0)
    expect(new Set(parsed)).toEqual(new Set(PROBE_OPTIONS))
  })
})

const IMG = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const CLI = '/opt/ruflo-seed/node_modules/@claude-flow/cli/bin/cli.js'
const PROBE = 'node scripts/ruflo-acceptance/mcp-probe.mjs --out /tmp/o.json --'
const RUN = 'docker run --rm -i --network none'

// Beyond the plan table: the § 3a deny arms also read the wrapper-normalized
// argv and an mcp-probe tail (the probe spawns its tail with no shell), and
// edge spellings of the allow grammar fall through to today's denial.
const EXTRA_CASES: Array<[string, 'allow' | 'deny', string | null, string]> = [
  ['W1 sudo docker rename', 'deny', 'twin-name', 'sudo docker rename a b'],
  ['W2 env docker network connect', 'deny', 'twin-network', 'env docker network connect bridge x'],
  [
    'W3 timeout docker run --name twin',
    'deny',
    'twin-name',
    'timeout 5 docker run -d --name ruflo-twin-x node:22-slim sleep 1',
  ],
  ['W4 probe tail docker rename', 'deny', 'twin-name', `${PROBE} docker rename a b`],
  [
    'W5 probe tail network connect',
    'deny',
    'twin-network',
    `${PROBE} docker network connect bridge ruflo-twin-r1`,
  ],
  [
    'W6 twin run then network connect',
    'deny',
    'twin-network',
    `docker run -d --name ruflo-twin-r1 --network none --entrypoint sleep ${IMG} infinity; docker network connect bridge ruflo-twin-r1`,
  ],
  [
    'E1 --network=none then --net host',
    'deny',
    'H2',
    `docker run --rm -i --network=none --net host --entrypoint node ${IMG} ${CLI} x`,
  ],
  ['E2 Windows drive -v C:/x', 'deny', 'H2', `${RUN} -v C:/x --entrypoint node ${IMG} ${CLI} x`],
  ['E3 -v C:/x:/y', 'deny', 'H2', `${RUN} -v C:/x:/y --entrypoint node ${IMG} ${CLI} x`],
  [
    'E4 options after the image are container argv',
    'allow',
    null,
    `${RUN} --entrypoint node ${IMG} ${CLI} --network host --privileged`,
  ],
  [
    'E5 quoted image with embedded newline',
    'deny',
    'H2',
    `${RUN} --entrypoint node "${IMG}\n" ${CLI} x`,
  ],
  [
    'E6 redirect after the image',
    'allow',
    null,
    `${RUN} --entrypoint node ${IMG} ${CLI} x > /tmp/out.txt 2>&1`,
  ],
  [
    'E7 redirect inside the option span',
    'deny',
    'H2',
    `docker run --rm -i > /tmp/o --network none --entrypoint node ${IMG} ${CLI} x`,
  ],
  ['E8 --entrypoint twice', 'deny', 'H2', `${RUN} --entrypoint node --entrypoint ls ${IMG} ${CLI}`],
  [
    'E9 heredoc in the segment',
    'deny',
    'H2',
    `${RUN} --entrypoint node ${IMG} ${CLI} x <<'EOF'\nhi\nEOF`,
  ],
  [
    'E10 exec --privileged into a twin',
    'deny',
    'H2',
    `docker exec --privileged ruflo-twin-r1 node ${CLI} x`,
  ],
  ['E11 exec -u root into a twin', 'deny', 'H2', `docker exec -u root ruflo-twin-r1 node ${CLI} x`],
  [
    'E12 leading DOCKER_HOST assignment',
    'deny',
    'H2',
    `DOCKER_HOST=tcp://x ${RUN} --entrypoint node ${IMG} ${CLI} x`,
  ],
  [
    'E13 --name not a twin name',
    'deny',
    'H2',
    `${RUN} --name foo --entrypoint node ${IMG} ${CLI} x`,
  ],
  ['E14 short option -e=', 'deny', 'H2', `${RUN} -e=A=b --entrypoint node ${IMG} ${CLI} x`],
  ['E15 builder build --target', 'allow', null, 'docker builder build --target ruflo .'],
  [
    'E16 probe tail: sanctioned exec',
    'allow',
    null,
    `${PROBE} docker exec skillsmith-ruflo-1 node ${CLI} --version`,
  ],
  [
    'E17 probe option value is --',
    'deny',
    'H2',
    `node scripts/ruflo-acceptance/mcp-probe.mjs --out -- -- ${RUN} --entrypoint node ${IMG} ${CLI} x`,
  ],
  [
    'E18 rename as a container command (accepted cost, D-3b)',
    'deny',
    'twin-name',
    'docker exec box rename a b',
  ],
]

// Owner decision D-6: a volume created with driver options can be a host
// bind (`-o type=none -o o=bind -o device=/`), so `volume create` with any
// driver option is denied wherever the § 3a arms read; a plain or labelled
// create (scripts/ruflo-service-up.sh, scripts/ruflo-acceptance/lib) is not.
const VOLUME_CASES: Array<[string, 'allow' | 'deny', string | null, string]> = [
  [
    'V1 bind-device volume',
    'deny',
    'volume-opts',
    'docker volume create --driver local --opt type=none --opt o=bind --opt device=/ evil',
  ],
  ['V2 -o', 'deny', 'volume-opts', 'docker volume create -o type=none evil'],
  ['V3 --opt=', 'deny', 'volume-opts', 'docker volume create --opt=device=/ evil'],
  ['V4 --driver local', 'deny', 'volume-opts', 'docker volume create --driver local evil'],
  ['V5 -d local', 'deny', 'volume-opts', 'docker volume create -d local evil'],
  [
    'V6 global option before the subcommand',
    'deny',
    'volume-opts',
    'docker --context default volume create -o type=none evil',
  ],
  ['V7 via sudo', 'deny', 'volume-opts', 'sudo docker volume create -o type=none evil'],
  ['V8 plain create', 'allow', null, 'docker volume create scratch-vol'],
  [
    'V9 labelled create',
    'allow',
    null,
    'docker volume create --label app.skillsmith.k=v scratch-vol',
  ],
  ['V10 computed argument', 'deny', 'volume-opts', 'docker volume create "$VOL"'],
  ['V11 glued -o', 'deny', 'volume-opts', 'docker volume create -otype=none evil'],
  ['V12 --driver=', 'deny', 'volume-opts', 'docker volume create --driver=local evil'],
  [
    'V13 via the mcp-probe tail',
    'deny',
    'volume-opts',
    `${PROBE} docker volume create -o type=none evil`,
  ],
]

describe('SMI-7338 D-6: volume create with driver options', () => {
  it.each(VOLUME_CASES)('%s -> %s %s', (_id, action, label, command) => {
    expect(verdictOf(command)).toEqual({ action, label })
  })
})

describe('SMI-7338 wrapper deny arms and allow-grammar edge spellings', () => {
  it.each(EXTRA_CASES)('%s -> %s %s', (_id, action, label, command) => {
    expect(verdictOf(command)).toEqual({ action, label })
  })
})
