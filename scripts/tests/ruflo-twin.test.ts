/**
 * scripts/tests/ruflo-twin.test.ts -- SMI-7320 twin runner (plan § Runner tests).
 *
 * The rows live in scripts/tests/ruflo-twin-stub-rows.sh so the host can run the same
 * file under macOS /bin/bash -p 3.2.57; this wrapper runs it under the container's
 * bash 5 and asserts its result. The rows build a generated copy of
 * scripts/ruflo-twin.sh with its one DOCKER_BIN line pointed at a stub docker -- the
 * committed runner has no seam -- so nothing here touches a real docker daemon.
 *
 * A row count floor guards the vacuous pass: a rows script that silently stopped
 * early (or never reached its mode loop) would print "0 failed" with few rows.
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ROWS = path.resolve(__dirname, 'ruflo-twin-stub-rows.sh')
// 214 rows at the time of writing; the floor sits below it so adding rows never fails here.
const MIN_ROWS = 190

describe('ruflo-twin.sh stub rows (bash 5)', () => {
  it('passes every row', () => {
    const r = spawnSync('bash', [ROWS], { encoding: 'utf8', timeout: 900_000 })
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    const m = /^ruflo-twin rows: (\d+) passed, (\d+) failed$/m.exec(r.stdout ?? '')
    expect(m, out).not.toBeNull()
    expect(Number(m?.[2]), out).toBe(0)
    expect(Number(m?.[1]), out).toBeGreaterThanOrEqual(MIN_ROWS)
    expect(r.status, out).toBe(0)
  }, 900_000)
})
