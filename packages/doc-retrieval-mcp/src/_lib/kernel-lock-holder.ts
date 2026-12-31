/**
 * SMI-7368 -- test-only lock holder for kernel-lock.test.ts. Runs as its own
 * OS process through `node --import tsx` (in-process loader, no wrapper fork),
 * so a SIGKILL from the test reaches the process that holds the lock.
 *
 * Usage: node --import <tsx loader> kernel-lock-holder.ts <mode> <lockFile> <readyFile> [ms]
 *   hold     acquire, then hold until killed
 *   child    acquire, give the fd to a detached `sleep 3` child (its fd 3), hold
 *   release  acquire, release, stay alive
 *   timed    acquire, hold for <ms>, then exit 0
 *
 * Writes <readyFile> once acquired (or failed): `ok`, or the failure reason.
 */

import { spawn } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'

import { acquireKernelLockSync, releaseKernelLock } from '../retrieval-log/kernel-lock.js'

const [, , mode, lockFile, readyFile, msArg] = process.argv

const result = acquireKernelLockSync(lockFile, 5000)
const ready = (text: string): void => {
  writeFileSync(`${readyFile}.tmp`, text)
  renameSync(`${readyFile}.tmp`, readyFile)
}

if (!result.ok) {
  ready(result.reason)
  process.exit(9)
}

if (mode === 'child') {
  spawn('sleep', ['3'], {
    stdio: ['ignore', 'ignore', 'ignore', result.fd],
    detached: true,
  }).unref()
} else if (mode === 'release') {
  releaseKernelLock(result.fd)
}
ready('ok')

if (mode === 'timed') {
  setTimeout(() => process.exit(0), Number(msArg ?? '0'))
} else {
  setInterval(() => {}, 60_000)
}
