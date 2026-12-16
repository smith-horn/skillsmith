#!/usr/bin/env node
// s2-score.mjs -- SMI-7355: score one ADR-170 § 2 arm 2 (S2) model mutant from the
// individual responses, never from the label alone or the aggregate probe outcome.
//
// Inputs (mcp-probe.mjs output files): the MUTANT run, the CONTROL run (the unmutated
// image, same plan, same environment, same S2 invocation) and the BASELINE (recompute.mjs
// --where container on the unmutated image's manifested files, one vector per text).
//
// Rules (plan smi-7349-ruflo-embedding-truth.md, What Changes 2; owner decisions R-1,
// W0-2, W0-4):
//   never answered  memory_bridge_status got no parsed reply (M-12): nothing below is
//                   attributable to the mutation.
//   KILLED          a well-formed label (a string) other than `onnx`; or, for some text,
//                   an ACCEPTED vector (shared comparator: exactly 384 finite numbers)
//                   farther than TOLERANCE from the baseline; or a REJECTED vector (NaN,
//                   nulls, wrong length) for a text where the control PASSES (its vector
//                   is accepted and within TOLERANCE) -- the paired control is what makes
//                   a malformed reply attributable to the mutation.
//   SURVIVED        label `onnx` and, for every text, an accepted vector within TOLERANCE.
//   never answered  anything else: a timeout, a JSON-RPC error, success:false, a rejected
//                   vector without a passing control, an unparseable reply.
// A kill on any text decides; otherwise any never-answered text decides.
//
// CLI: node s2-score.mjs --mutant <json> --control <json> --baseline <json>
//   prints one line `S2 <KILLED|SURVIVED|NEVER_ANSWERED> <reason>` then the JSON detail;
//   exit 0 KILLED, 1 SURVIVED, 3 NEVER_ANSWERED, 2 usage or unreadable input.
import { readFileSync } from 'node:fs'

import { isMainModule } from '../lib/is-main-module.mjs'
import { compareVectors, TOLERANCE } from '../lib/ruflo-embedding-fingerprint.mjs'

const DIMENSION = 384
export const S2_EXIT = Object.freeze({ KILLED: 0, SURVIVED: 1, NEVER_ANSWERED: 3 })

/** Every embeddings_generate response in a probe file, keyed by the text it asked for. */
function generations(probe) {
  const out = new Map()
  for (const r of probe?.responses ?? []) {
    if (r?.params?.name !== 'embeddings_generate') continue
    const text = r.params?.arguments?.text
    if (typeof text === 'string') out.set(text, r)
  }
  return out
}

/** The plan's texts, in order: every text either run asked for. */
function textsOf(mutant, control) {
  return [...new Set([...generations(control).keys(), ...generations(mutant).keys()])]
}

/** { kind: 'accepted', maxAbsDiff } | { kind: 'rejected', reason } | { kind: 'unanswered', reason } */
function judge(response, baselineVec) {
  if (!response) return { kind: 'unanswered', reason: 'no response for this text' }
  if (response.message?.result?.isError === true) {
    return { kind: 'unanswered', reason: 'tool result isError' }
  }
  if (response.message?.error) {
    return {
      kind: 'unanswered',
      reason: `JSON-RPC error ${JSON.stringify(response.message.error)}`,
    }
  }
  const p = response.parsed
  if (p === null || typeof p !== 'object')
    return { kind: 'unanswered', reason: 'reply not parseable' }
  if (p.success !== true)
    return { kind: 'unanswered', reason: `success ${JSON.stringify(p.success)}` }
  const c = compareVectors(p.embedding, baselineVec, DIMENSION)
  if (c.ok) return { kind: 'accepted', maxAbsDiff: c.maxAbsDiff }
  if (c.reason.startsWith('reference'))
    return { kind: 'unanswered', reason: `baseline unusable: ${c.reason}` }
  return { kind: 'rejected', reason: c.reason }
}

/**
 * @returns {{ verdict: 'KILLED'|'SURVIVED'|'NEVER_ANSWERED', reason: string, perText: object[], label: unknown }}
 */
export function scoreS2({ mutant, control, baseline }) {
  // The status reply is judged by the same validity rules as a vector reply (PR 3379 gate):
  // a JSON-RPC error, an isError tool result, or success:false is a failed answer, so a
  // label it carries is not evidence about the model and can never be a kill.
  const statusResp = (mutant?.responses ?? []).find(
    (r) => r?.params?.name === 'memory_bridge_status'
  )
  const status = statusResp?.parsed ?? null
  const failed = statusResp?.message?.error
    ? `JSON-RPC error ${JSON.stringify(statusResp.message.error)}`
    : statusResp?.message?.result?.isError === true
      ? 'tool result isError'
      : status !== null && typeof status === 'object' && status.success === false
        ? 'success false'
        : null
  if (status === null || typeof status !== 'object' || failed) {
    return {
      verdict: 'NEVER_ANSWERED',
      reason: `the mutant never answered memory_bridge_status (M-12${failed ? `: ${failed}` : ''}): not attributable to the mutation`,
      perText: [],
      label: null,
    }
  }
  const label = status.agentdb?.embeddingBackend
  if (typeof label === 'string' && label !== 'onnx') {
    return {
      verdict: 'KILLED',
      reason: `label changed: embeddingBackend=${label}`,
      perText: [],
      label,
    }
  }
  const mg = generations(mutant)
  const cg = generations(control)
  const texts = textsOf(mutant, control)
  if (texts.length === 0) {
    return {
      verdict: 'NEVER_ANSWERED',
      reason: 'no embeddings_generate in either run',
      perText: [],
      label,
    }
  }
  const perText = texts.map((text) => {
    const base = baseline?.vectors?.[text]
    const m = judge(mg.get(text), base)
    const c = judge(cg.get(text), base)
    const controlPasses = c.kind === 'accepted' && c.maxAbsDiff <= TOLERANCE
    if (m.kind === 'accepted') {
      return m.maxAbsDiff > TOLERANCE
        ? {
            text,
            outcome: 'KILLED',
            why: `diverged: maxAbsDiff ${m.maxAbsDiff} > ${TOLERANCE}`,
            maxAbsDiff: m.maxAbsDiff,
          }
        : {
            text,
            outcome: 'SURVIVED',
            why: `within tolerance: maxAbsDiff ${m.maxAbsDiff}`,
            maxAbsDiff: m.maxAbsDiff,
          }
    }
    if (m.kind === 'rejected' && controlPasses) {
      return {
        text,
        outcome: 'KILLED',
        why: `malformed vector (${m.reason}) where the unmutated image answers correctly`,
      }
    }
    const controlNote = controlPasses
      ? ''
      : `; control did not pass (${c.kind}: ${c.reason ?? `maxAbsDiff ${c.maxAbsDiff}`})`
    return { text, outcome: 'NEVER_ANSWERED', why: `${m.kind}: ${m.reason}${controlNote}` }
  })
  const killed = perText.find((t) => t.outcome === 'KILLED')
  if (killed)
    return { verdict: 'KILLED', reason: `"${killed.text}": ${killed.why}`, perText, label }
  const unanswered = perText.find((t) => t.outcome === 'NEVER_ANSWERED')
  if (unanswered)
    return {
      verdict: 'NEVER_ANSWERED',
      reason: `"${unanswered.text}": ${unanswered.why}`,
      perText,
      label,
    }
  if (label !== 'onnx') {
    return {
      verdict: 'NEVER_ANSWERED',
      reason: `label ${JSON.stringify(label)} is not a well-formed string`,
      perText,
      label,
    }
  }
  return {
    verdict: 'SURVIVED',
    reason: `label onnx and every text within ${TOLERANCE}`,
    perText,
    label,
  }
}

function main(argv) {
  const opt = {}
  for (let i = 2; i < argv.length; i += 2) opt[argv[i].replace(/^--/, '')] = argv[i + 1]
  if (!opt.mutant || !opt.control || !opt.baseline) {
    process.stdout.write(
      'S2 usage: s2-score.mjs --mutant <json> --control <json> --baseline <json>\n'
    )
    return 2
  }
  let input
  try {
    input = {
      mutant: JSON.parse(readFileSync(opt.mutant, 'utf8')),
      control: JSON.parse(readFileSync(opt.control, 'utf8')),
      baseline: JSON.parse(readFileSync(opt.baseline, 'utf8')),
    }
  } catch (e) {
    process.stdout.write(`S2 unreadable input: ${e instanceof Error ? e.message : String(e)}\n`)
    return 2
  }
  const r = scoreS2(input)
  process.stdout.write(`S2 ${r.verdict} ${r.reason}\n${JSON.stringify(r)}\n`)
  return S2_EXIT[r.verdict]
}

if (isMainModule(import.meta.url)) process.exit(main(process.argv))
