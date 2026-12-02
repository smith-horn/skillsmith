#!/usr/bin/env node
/**
 * SMI-7298 (ADR-186 section 3): the state of the two git-crypt-encrypted trees.
 *
 * Reads the header of every file git tracks in them and prints exactly one word:
 * PLAINTEXT, CIPHERTEXT, MIXED, MISSING or UNREADABLE. Only the first two exit 0.
 * Untracked files are not consulted. A tracked path that is absent is MISSING; one
 * that is not a regular file (a symlink included), or cannot be read, is
 * UNREADABLE. "Could not read" is never an answer about encryption.
 */
import { execFileSync } from 'node:child_process'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'

const TREES = ['supabase/functions', 'supabase/migrations']
const HEADER = Buffer.from('\0GITCRYPT\0', 'latin1')

// One open, no symlink following (ELOOP), never blocking on a FIFO: the descriptor
// that is type-checked is the one that is read, and it is read to end of file.
const FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

/** @returns {'cipher' | 'plain' | 'empty'} */
function classify(path) {
  const fd = openSync(path, FLAGS)
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`not a regular file: ${path}`)
    const body = readFileSync(fd)
    if (body.length === 0) return 'empty' // git-crypt leaves an empty file empty
    return body.subarray(0, HEADER.length).equals(HEADER) ? 'cipher' : 'plain'
  } finally {
    closeSync(fd)
  }
}

function treeState() {
  let cipher = 0
  let plain = 0
  for (const tree of TREES) {
    const out = execFileSync('git', ['ls-files', '-z', '--', tree], { maxBuffer: 1 << 26 })
    let inTree = 0
    for (const path of out.toString('utf8').split('\0').filter(Boolean)) {
      const kind = classify(path)
      if (kind === 'cipher') cipher++
      if (kind === 'plain') plain++
      if (kind !== 'empty') inTree++
    }
    if (inTree === 0) return 'MISSING'
  }
  if (cipher === 0) return 'PLAINTEXT'
  return plain === 0 ? 'CIPHERTEXT' : 'MIXED'
}

let state
try {
  state = treeState()
} catch (err) {
  console.error(`[git-crypt-tree-state] ${err instanceof Error ? err.message : String(err)}`)
  state = err?.code === 'ENOENT' && err?.syscall === 'open' ? 'MISSING' : 'UNREADABLE'
}
console.log(state)
process.exitCode = state === 'PLAINTEXT' || state === 'CIPHERTEXT' ? 0 : 1
