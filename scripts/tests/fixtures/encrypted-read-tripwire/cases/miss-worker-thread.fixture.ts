import { TARGET, records } from './lib/target'
import { Worker } from 'node:worker_threads'
import { it, expect } from 'vitest'
it('KNOWN MISS: a worker_threads worker reads it unseen', async () => {
  const len = await new Promise<number>((res, rej) => {
    const w = new Worker(
      'const { parentPort, workerData } = require("node:worker_threads"); parentPort.postMessage(require("node:fs").readFileSync(workerData).length)',
      { eval: true, workerData: TARGET }
    )
    w.once('message', res).once('error', rej)
  })
  expect(len).toBeGreaterThan(0)
  expect(records()).toHaveLength(0)
})
