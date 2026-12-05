/**
 * SMI-7325 plan section 6, Step B: read-only re-check of stale quarantines.
 *
 *   npx tsx scripts/indexer/recheck-stale-quarantines-audit.ts \
 *     --in <snapshot.tsv> --out <out.jsonl> --checkpoint <file> [--reserve 1000]
 *
 * Reads the snapshot file only (no database access). GitHub is reached solely through
 * `gh api -i` subprocesses (execFile, no shell), so gh holds the credential.
 * Exit 0 = complete, 3 = stopped early (checkpoint written, rerun to resume), 2 = usage.
 */

import { execFile } from 'node:child_process'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { runAudit } from './recheck-stale-quarantines-audit.lib.ts'
import type { AuditDeps, ExecFn } from './recheck-stale-quarantines-audit.lib.ts'

const realExec: ExecFn = (args) =>
  new Promise((resolve) => {
    execFile('gh', args, { maxBuffer: 512 * 1024 * 1024 }, (err, stdout) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
      resolve({ stdout: String(stdout ?? ''), code })
    })
  })

const realDeps: AuditDeps = {
  readFile: async (p) => {
    try {
      return await readFile(p, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
  },
  writeFile: (p, d) => writeFile(p, d, 'utf8'),
  appendFile: (p, d) => appendFile(p, d, 'utf8'),
  exec: realExec,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log: (l) => console.log(l),
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  const inPath = flag(argv, '--in')
  const outPath = flag(argv, '--out')
  const checkpointPath = flag(argv, '--checkpoint')
  const reserve = Number(flag(argv, '--reserve') ?? '1000')
  if (!inPath || !outPath || !checkpointPath || !Number.isInteger(reserve) || reserve < 0) {
    console.error(
      'usage: --in <snapshot.tsv> --out <out.jsonl> --checkpoint <file> [--reserve 1000]'
    )
    return 2
  }
  const res = await runAudit(realDeps, { inPath, outPath, checkpointPath, reserve })
  return res.completed ? 0 : 3
}

// Run only when invoked directly (not when imported by the test suite).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    }
  )
}
