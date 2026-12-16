/**
 * SMI-7349 -- the banner for the probe's vector verdicts (embeddingVerdict in
 * scripts/lib/ruflo-embedding-fingerprint.mjs). Each must render a line that
 * names its own remedy; none may render the empty healthy line.
 */
import { describe, expect, it } from 'vitest'

import { isKnownVerdict, renderBridgeVerdictLine, type BridgeEntry } from './ruflo-bridge-state.js'

function makeEntry(overrides: Partial<BridgeEntry> = {}): BridgeEntry {
  return {
    evaluatedAt: new Date().toISOString(),
    verdict: 'healthy',
    reason: 'embeddingBackend=onnx',
    observedBackend: 'onnx',
    derivedFromVersion: '3.84.0',
    patternsLearned: 10,
    trajectoriesRecorded: 2,
    consecutiveNoLearning: 0,
    everProducerPresent: true,
    everLearned: true,
    countersRegressed: false,
    lastObservedPatternsLearned: 10,
    lastObservedTrajectoriesRecorded: 2,
    ...overrides,
  }
}

const now = new Date()
const render = (verdict: string, reason = 'r') =>
  renderBridgeVerdictLine(
    { status: 'ok', entry: makeEntry({ verdict, reason, evaluatedAt: now.toISOString() }) },
    { now }
  )

describe('SMI-7349 vector verdicts in the session-priming banner', () => {
  it('a fresh healthy entry renders nothing (the control: the cases below are not empty by accident)', () => {
    expect(render('healthy')).toBe('')
  })

  it('degraded-embeddings names the mislabel and the model-load remedy', () => {
    const l = render(
      'degraded-embeddings',
      'the vector for the fingerprint text is 0.2 from the reference'
    )
    expect(l).toContain('bridge DEGRADED')
    expect(l).toContain("labelled 'onnx'")
    expect(l).toContain('0.2 from the reference')
    expect(l).toContain("Dockerfile's verify digests")
    // A restart is not the remedy: ruflo-service-up.sh is a no-op on a running service.
    expect(l).not.toContain('ruflo-service-up.sh')
  })

  it('reference-stale points at the fingerprint generator, not at the service', () => {
    const l = render(
      'reference-stale',
      'reference built for @claude-flow/cli "3.84.0", pin is 3.85.0'
    )
    expect(l).toContain('does not match the ruflo pin')
    expect(l).toContain('make-embedding-fingerprint.mjs')
    expect(l).not.toContain("Dockerfile's verify digests")
  })

  it('vector-invalid says no usable embedding came back, with the reason', () => {
    const l = render(
      'vector-invalid',
      'served vector[0] is null (NaN in JSON), not a finite number'
    )
    expect(l).toContain('no usable embedding')
    expect(l).toContain('NaN in JSON')
  })

  it('all three are known verdicts, so none falls to the generic not-evaluated text', () => {
    // Control: the generic branch really does say this, so the negation below can fail.
    expect(render('not-evaluated')).toContain('verdict not evaluated')
    expect(render('some-future-token')).toContain('verdict not evaluated')
    for (const v of ['degraded-embeddings', 'reference-stale', 'vector-invalid']) {
      expect(isKnownVerdict(v), v).toBe(true)
      expect(render(v)).not.toContain('verdict not evaluated')
    }
  })
})
