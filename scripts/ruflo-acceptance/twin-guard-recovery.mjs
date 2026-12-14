// twin-guard-recovery.mjs -- SMI-7320 V-16's twin case (plan § Verification V-16, § Store
// re-creation). Runs INSIDE a candidate twin, dispatched by twin-contend.mjs for
// `contend --allowed --arm guard-recovery` (candidate only). It drives the shipped launch guard
// (/twin/ruflo-launch-guard.mjs, the committed scripts/ruflo-launch-guard.mjs) through the whole
// recovery path, end to end, on the exact kind of file the D-10 rerun produced:
//   1. seed, then delete the target (as native-off);
//   2. one server with the native backend stubbed out: its RVF fallback creates the target as an
//      RVF file (known-positive: the file must start SFVR, else INVALID);
//   3. the guard refuses it (exit 8, "is not redb", "(RVF)");
//   4. quarantine it and its idmap into .swarm/backups/; the guard refuses the absent target
//      without a marker (exit 8, "no creation marker");
//   5. write the marker; the guard proceeds (exit 0, "creation marker present");
//   6. one native start, after which the marker is removed whatever happened (try/finally);
//      the target must be redb with a clean native log (judgeAgentdbLog null, init line seen);
//   7. the guard proceeds on the redb target, without a marker and without mentioning one.
// Coverage limit: production pipes the guard into `node -` from a filtered `docker exec`
// environment; here the copied file runs with the twin's environment. The store check reads
// only cwd and the filesystem, so its predicates are the same; the stdin wiring is not tested.
// Row V-16: PASS when every step holds; FAIL naming the first step that didn't; INVALID when a
// known-positive is missing (step 2's RVF file, a server that never exited). COLLECTED V-16-steps
// (each step's observed result) and V-16-counts (agentdb-memory.db row counts before and after,
// as § Store re-creation records them; never judged).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import { magicOf } from './twin-contend-lib.mjs'
import { emit, finish, judgeAgentdbLog, SRV, usage, V13_INIT, verdict } from './twin-judges.mjs'

const head = (p) => Buffer.from(magicOf(p).hex ?? '', 'hex').toString('latin1')

// Per-table row counts of agentdb-memory.db, read-only. Never judged: a failure is recorded.
function countRows(db) {
  try {
    const mod =
      process.env.RUFLO_GUARD_SQLITE_MODULE || '/opt/ruflo-seed/node_modules/better-sqlite3'
    const Database = createRequire(import.meta.url)(mod)
    const h = new Database(db, { readonly: true, fileMustExist: true })
    try {
      const tables = h.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      return Object.fromEntries(
        tables.map(({ name }) => [name, h.prepare(`SELECT count(*) AS n FROM "${name}"`).get().n])
      )
    } finally {
      h.close()
    }
  } catch (e) {
    return { error: String(e?.message ?? e).slice(0, 160) }
  }
}

export async function contendGuardRecovery(o, h) {
  if (o.control) usage('guard-recovery runs on the candidate only (the guard check is 3.84.0 work)')
  const row = 'V-16'
  const target = o.target
  const steps = []
  const step = (name, ok, seen) => {
    steps.push({ name, ok, seen })
    return ok
  }
  const guard = () => {
    const r = spawnSync('node', [path.join(h.T.twin, 'ruflo-launch-guard.mjs')], {
      cwd: SRV,
      env: { ...process.env, RUFLO_GUARD_CLI_PATH: h.T.cli },
      encoding: 'utf8',
      timeout: 60000,
    })
    return { status: r.status, out: `${r.stderr ?? ''}${r.stdout ?? ''}`.trim() }
  }
  const oneStart = async (tag, preloads) => {
    const s = h.startProbe(tag, 'twin-allowed-a-plan.json', { hold: false, preloads })
    await h.waitFor(() => s.exited, h.T.stallMs)
    return h.waitServerExit(h.f(`${tag}.pid`), h.T.exitMs)
  }
  const done = (status, reason, extra = {}) => {
    emit('COLLECTED', 'V-16-steps', null, steps.map((x) => `${x.name}: ${x.seen}`).join(' | '))
    emit('COLLECTED', 'V-16-counts', null, JSON.stringify(extra.counts ?? {}))
    verdict(row, status, reason)
    finish('contend', { target, steps, ...extra })
  }

  const sd = await h.seed({ ...o, arm: 'native-off' })
  if (!sd.ok) return done('INVALID', `seed: ${sd.why}; rerun`)
  fs.mkdirSync(path.join(SRV, '.claude-flow', 'policy'), { recursive: true })

  // 2. The RVF file, made the way the D-10 rerun made it.
  const off = await oneStart('rvf', [h.STORE, 'twin-native-off.mjs'])
  if (!off.exited) return done('INVALID', `the native-off server did not exit; rerun`)
  const rvfHead = head(target)
  step('2 native-off start', rvfHead.startsWith('SFVR'), `target head ${JSON.stringify(rvfHead)}`)
  if (!rvfHead.startsWith('SFVR'))
    return done(
      'INVALID',
      'the native-off start did not leave an RVF file to test the guard on; rerun'
    )

  // 3. The guard refuses the RVF file.
  let g = guard()
  if (
    !step(
      '3 guard on RVF',
      g.status === 8 && g.out.includes('is not redb') && g.out.includes('(RVF)'),
      `exit ${g.status}`
    )
  )
    return done(
      'FAIL',
      `step 3: the guard did not refuse the RVF store (exit ${g.status}): ${g.out}`
    )

  // 4. Quarantine, then the absent target refuses without a marker.
  const before = countRows(path.join(SRV, '.swarm', 'agentdb-memory.db'))
  const backups = path.join(SRV, '.swarm', 'backups', `twin-${Date.now()}`)
  fs.mkdirSync(backups, { recursive: true })
  for (const p of [target, `${target}.idmap.json`])
    if (fs.existsSync(p)) fs.renameSync(p, path.join(backups, path.basename(p)))
  g = guard()
  if (
    !step(
      '4 guard on absent, no marker',
      g.status === 8 && g.out.includes('no creation marker'),
      `exit ${g.status}`
    )
  )
    return done(
      'FAIL',
      `step 4: the guard did not refuse an absent store without a marker (exit ${g.status}): ${g.out}`
    )

  // 5. With the marker, the guard proceeds.
  const marker = path.join(SRV, '.swarm', '.allow-store-create')
  fs.writeFileSync(marker, '')
  g = guard()
  if (
    !step(
      '5 guard on absent, marker',
      g.status === 0 && g.out.includes('creation marker present') && fs.existsSync(marker),
      `exit ${g.status}`
    )
  )
    return done(
      'FAIL',
      `step 5: the guard did not allow the marked start (exit ${g.status}): ${g.out}`
    )

  // 6. One native start creates a redb store. The marker is removed right after that one
  // attempt, before anything is judged, so no failure path leaves it behind (§ Store
  // re-creation step 6).
  let nat
  try {
    nat = await oneStart('native', [h.STORE])
  } finally {
    fs.rmSync(marker, { force: true })
  }
  const markerGone = !fs.existsSync(marker)
  if (!nat.exited) return done('INVALID', 'the native server did not exit; rerun', { markerGone })
  const log = h.readLog('native', 'log')
  // A clean native log only: judgeAgentdbLog is null for that, FAIL for a fallback line, and
  // INVALID for an incomplete or unpaired one; neither counts as a native start.
  const judged = judgeAgentdbLog('native start', log)
  const natHead = head(target)
  const nativeOk = natHead.startsWith('redb') && log.includes(V13_INIT) && judged === null
  step(
    '6 native start',
    nativeOk,
    `target head ${JSON.stringify(natHead)}; log ${JSON.stringify(log.trim())}`
  )
  if (!nativeOk)
    return done(
      'FAIL',
      `step 6: the supervised start did not leave a redb store with a clean native log`,
      { markerGone }
    )

  // 7. With the marker gone, the guard accepts the redb store.
  g = guard()
  const after = countRows(path.join(SRV, '.swarm', 'agentdb-memory.db'))
  const counts = { before, after }
  if (
    !step(
      '7 guard on redb, no marker',
      g.status === 0 && !g.out.includes('creation marker'),
      `exit ${g.status}`
    )
  )
    return done(
      'FAIL',
      `step 7: the guard did not accept the recreated store (exit ${g.status}): ${g.out}`,
      { counts, markerGone }
    )
  return done(
    'PASS',
    'the guard refused the RVF store and the recovery path restored a redb store',
    {
      counts,
      markerGone,
      quarantined: fs.readdirSync(backups),
    }
  )
}
