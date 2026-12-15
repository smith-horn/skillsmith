#!/usr/bin/env node
// make-embedding-fingerprint.mjs -- SMI-7349: write scripts/lib/ruflo-embedding-fingerprint.json,
// the reference the session-start bridge probe compares embeddings_generate against.
//
// Input is recompute.mjs output from a container of the SERVED image, never from the
// running service and never from the host (the host's Transformers differs):
//
//   IMG=<the image ID the pin builds, sha256:...>
//   docker run --rm --network none --entrypoint node "$IMG" \
//     -p "require('/opt/ruflo-seed/node_modules/@claude-flow/cli/package.json').version"   # -> CLI version
//   docker run --rm --network none -v "$PWD/scripts/ruflo-acceptance":/harness:ro -v "$OUT":/scratch \
//     --entrypoint node "$IMG" /harness/recompute.mjs --where container \
//     --transformers /opt/ruflo-seed/node_modules/@huggingface/transformers \
//     --cache /opt/ruflo-seed/node_modules/@huggingface/transformers/.cache \
//     --out /scratch/recompute.json --text 'skillsmith ruflo bridge fingerprint'
//   node scripts/ruflo-acceptance/make-embedding-fingerprint.mjs --recompute "$OUT/recompute.json" \
//     --image "$IMG" --cli-version <from the first command>
//
// It refuses (exit 2, nothing written) unless: the recompute ran --where container with
// digestsOk; its four model digests, its Transformers version and --cli-version all
// equal the repo pin (readManifestedPin); and its vector for FINGERPRINT_TEXT passes
// checkVector at the pinned dimension. A pin bump that skips this leaves the probe
// reporting `reference-stale` until it is run (plan R-3).
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { isMainModule } from '../lib/is-main-module.mjs'
import {
  checkVector,
  FINGERPRINT_FILE,
  FINGERPRINT_TEXT,
  loadFingerprint,
  MODEL_FILES,
  readManifestedPin,
} from '../lib/ruflo-embedding-fingerprint.mjs'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DIMENSION = 384

export function buildFingerprint({ recompute, image, cliVersion, pin, date }) {
  if (!recompute || recompute.where !== 'container')
    return { ok: false, reason: 'the recompute must run --where container' }
  if (recompute.digestsOk !== true)
    return { ok: false, reason: 'the recompute did not verify its model digests' }
  if (!pin.ok) return { ok: false, reason: pin.reason }
  if (cliVersion !== pin.pin.cliVersion)
    return { ok: false, reason: `--cli-version ${cliVersion} is not the pin ${pin.pin.cliVersion}` }
  if (recompute.transformersVersion !== pin.pin.transformersVersion) {
    return {
      ok: false,
      reason: `recompute Transformers ${recompute.transformersVersion} is not the pin ${pin.pin.transformersVersion}`,
    }
  }
  // recompute.mjs records each file as { expected, actual, match }; `actual` is the hash of the
  // bytes it loaded, so that is what must equal the Dockerfile's pin.
  for (const f of MODEL_FILES) {
    const d = recompute.digests?.[f]
    if (d?.match !== true || d.actual !== pin.pin.modelDigests[f]) {
      return {
        ok: false,
        reason: `recompute ${f} digest (actual ${JSON.stringify(d?.actual)}) is not the Dockerfile's`,
      }
    }
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(image ?? ''))
    return { ok: false, reason: '--image must be sha256:<64 hex>' }
  const vector = recompute.vectors?.[FINGERPRINT_TEXT]
  const v = checkVector(vector, DIMENSION)
  if (!v.ok)
    return { ok: false, reason: `the recompute's vector for the fingerprint text: ${v.reason}` }
  return {
    ok: true,
    fingerprint: {
      _provenance: {
        tool: 'scripts/ruflo-acceptance/recompute.mjs --where container, then make-embedding-fingerprint.mjs',
        image,
        generated: date,
        note: 'Regenerate on every ruflo pin bump (plan R-3). The probe reports reference-stale while any field below disagrees with the repo pin.',
      },
      cliVersion,
      transformersVersion: recompute.transformersVersion,
      modelDigests: Object.fromEntries(MODEL_FILES.map((f) => [f, recompute.digests[f].actual])),
      text: FINGERPRINT_TEXT,
      normalize: true,
      dimension: DIMENSION,
      vector,
    },
  }
}

function main(argv) {
  const opt = {}
  for (let i = 2; i < argv.length; i += 2) opt[argv[i].replace(/^--/, '')] = argv[i + 1]
  const recompute = loadFingerprint(opt.recompute ?? '')
  const r = buildFingerprint({
    recompute,
    image: opt.image,
    cliVersion: opt['cli-version'],
    pin: readManifestedPin(REPO),
    date: new Date().toISOString(),
  })
  if (!r.ok) {
    process.stderr.write(`make-embedding-fingerprint: refused -- ${r.reason}\n`)
    return 2
  }
  const out = opt.out ?? FINGERPRINT_FILE
  writeFileSync(out, `${JSON.stringify(r.fingerprint, null, 2)}\n`)
  process.stdout.write(`make-embedding-fingerprint: wrote ${out}\n`)
  return 0
}

if (isMainModule(import.meta.url)) {
  process.exit(main(process.argv))
}
