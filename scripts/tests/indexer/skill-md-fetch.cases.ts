/**
 * SMI-7325 T1: the deterministic-outcome cases for `fetchSkillMd`, shared by the Node twin's test
 * (skill-md-fetch.test.ts) and the Deno twin's test (supabase/functions/_shared/skill-md-fetch.test.ts)
 * so the two cannot drift. Not a `*.test.ts` file: vitest does not collect it.
 *
 * Fixtures are synthetic JSON copies of the measured Contents API response shapes under
 * fixtures/smi7325-probe/. No third-party repository content is committed.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const FIXTURE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/smi7325-probe')

/** Parse one committed fixture. */
export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(resolve(FIXTURE_DIR, `${name}.json`), 'utf-8'))
}

type FetchResult =
  | { kind: string; [k: string]: unknown }
  | Awaited<ReturnType<typeof import('../../indexer/_shared/skill-md-fetch.ts').fetchSkillMd>>

export type FetchSkillMdFn = (
  parsed: { owner: string; repo: string; dir: string; apiUrl: string },
  headers: Record<string, string>,
  retries?: number
) => Promise<FetchResult>

const parsed = {
  owner: 'acme',
  repo: 'skill',
  dir: '',
  apiUrl: 'https://api.github.com/repos/acme/skill/contents/SKILL.md',
}

const ok200 = (body: unknown): Response =>
  ({ status: 200, json: async () => body }) as unknown as Response

const withStatus = (status: number, body?: unknown, jsonThrows = false): Response =>
  ({
    status,
    headers: { get: () => null },
    json: async () => {
      if (jsonThrows) throw new SyntaxError('Unexpected token < in JSON')
      return body
    },
  }) as unknown as Response

export function defineDeterministicKindCases(fetchSkillMd: FetchSkillMdFn): void {
  describe('SMI-7325 deterministic fetch outcomes', () => {
    afterEach(() => vi.restoreAllMocks())

    // Default retries (2) on purpose: a deterministic answer must come back on the FIRST attempt,
    // so a wrongly-retried kind would show up as 3 fetches, not 1.
    it.each([
      ['symlink', 'symlink', '../../outside/dir/SKILL.md'],
      ['submodule', 'submodule', 'https://example.invalid/org/vendored.git'],
      ['directory', 'dir', undefined],
      ['large', 'too-large', undefined],
    ])('200 %s fixture → unreadable/%s in exactly 1 fetch', async (name, reason, detail) => {
      const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok200(fixture(name)))
      const r = await fetchSkillMd(parsed, {})
      expect(r).toEqual({ kind: 'unreadable', reason, status: 200, detail })
      expect(spy).toHaveBeenCalledTimes(1)
    })

    it('a 200 whose type is neither file nor a known entry → unreadable/not-a-file', async () => {
      const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok200({ type: 'blob-ish' }))
      const r = await fetchSkillMd(parsed, {})
      expect(r).toMatchObject({ kind: 'unreadable', reason: 'not-a-file', status: 200 })
      expect(spy).toHaveBeenCalledTimes(1)
    })

    it('451 → unavailable in exactly 1 fetch (not retried like a rate limit)', async () => {
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(withStatus(451, fixture('legal451')))
      const r = await fetchSkillMd(parsed, {})
      expect(r).toEqual({ kind: 'unavailable', status: 451 })
      expect(spy).toHaveBeenCalledTimes(1)
    })

    it('403 with errors[].code too_large → unreadable/too-large in exactly 1 fetch', async () => {
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(withStatus(403, fixture('forbidden-too-large')))
      const r = await fetchSkillMd(parsed, {})
      expect(r).toEqual({ kind: 'unreadable', reason: 'too-large', status: 403, detail: undefined })
      expect(spy).toHaveBeenCalledTimes(1)
    })

    it('an unexpected 200 shape ({}) stays transient, returned on the FIRST attempt', async () => {
      const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(ok200({}))
      const r = await fetchSkillMd(parsed, {})
      expect(r).toEqual({ kind: 'transient', status: 200 })
      expect(spy).toHaveBeenCalledTimes(1)
    })

    // These three retry with real timers (500 ms + 1000 ms of backoff each).
    it('503 → transient after 3 fetches', async () => {
      const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(withStatus(503))
      const r = await fetchSkillMd(parsed, {})
      expect(r).toEqual({ kind: 'transient', status: 503 })
      expect(spy).toHaveBeenCalledTimes(3)
    }, 15000)

    it('a plain 403 (rate-limit body) stays transient after 3 fetches', async () => {
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(withStatus(403, fixture('forbidden-rate-limit')))
      const r = await fetchSkillMd(parsed, {})
      expect(r).toEqual({ kind: 'transient', status: 403 })
      expect(spy).toHaveBeenCalledTimes(3)
    }, 15000)

    it('a 403 whose body is not JSON stays transient after 3 fetches', async () => {
      const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(withStatus(403, undefined, true))
      const r = await fetchSkillMd(parsed, {})
      expect(r).toEqual({ kind: 'transient', status: 403 })
      expect(spy).toHaveBeenCalledTimes(3)
    }, 15000)
  })
}
