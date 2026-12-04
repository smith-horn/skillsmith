// Loaded with NODE_OPTIONS=--require by encrypted-read-tripwire.test.ts, in every spawned process and
// worker, before vitest or any setup file: keeps the pristine fs.readFileSync (SMI-7298 known miss).
const fs = require('node:fs')
globalThis.__twCapturedFs = { readFileSync: fs.readFileSync }
