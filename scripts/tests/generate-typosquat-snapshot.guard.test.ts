/**
 * SMI-7279 D5: the snapshot generator refuses to write a list whose size moved
 * past the guards, unless the matching count-exact override is given. Every
 * case uses an injected client, a temp output path and injected previous
 * names: it never touches the network or the shipped asset.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { generateTyposquatSnapshot, parseOutputFlag } from '../generate-typosquat-snapshot.ts'
import { fetchTyposquatReferenceSet } from '../indexer/typosquat-reference.ts'
import { HIGH_TRUST_AUTHORS } from '../indexer/high-trust-authors.ts'
import {
  createFakeSkillsClient,
  makeRow,
  verifiedSeed,
  type FakeSkillRow,
} from './indexer/typosquat-reference.fake.ts'

const VERIFIED = HIGH_TRUST_AUTHORS[0]

function verifiedRows(n: number): FakeSkillRow[] {
  return Array.from({ length: n }, (_, i) =>
    makeRow(i, {
      author: VERIFIED.owner,
      name: `ref-name-${String(i).padStart(5, '0')}`,
      repo_url: `https://github.com/${VERIFIED.owner}/${VERIFIED.repo}/tree/main/s${i}`,
    })
  )
}

let dir: string
let out: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'typosquat-guard-'))
  out = join(dir, 'snapshot.json')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

async function fixture(rowCount: number) {
  const { client } = createFakeSkillsClient([...verifiedSeed(), ...verifiedRows(rowCount)])
  const current = [...(await fetchTyposquatReferenceSet(client))].sort()
  return { client, current }
}

/** `current` plus enough extra names that the new list drops ~`ratio` of previous. */
function withExtras(current: string[], ratio: number): { previous: string[]; extras: number } {
  const extras = Math.round((current.length * ratio) / (1 - ratio))
  return {
    previous: [...current, ...Array.from({ length: extras }, (_, i) => `gone-name-${i}`)],
    extras,
  }
}

describe('generateTyposquatSnapshot size guards (SMI-7279 D5)', () => {
  it('writes when the list is unchanged', async () => {
    const { client, current } = await fixture(200)
    const res = await generateTyposquatSnapshot({
      client,
      outputPath: out,
      previousNames: current,
    })
    expect(res.count).toBe(current.length)
    expect(JSON.parse(readFileSync(out, 'utf-8')).names).toEqual(current)
  })

  it('refuses a 6% shrink and writes nothing', async () => {
    const { client, current } = await fixture(200)
    const { previous } = withExtras(current, 0.06)
    await expect(
      generateTyposquatSnapshot({ client, outputPath: out, previousNames: previous })
    ).rejects.toThrow(/shrink/i)
    expect(existsSync(out)).toBe(false)
  })

  it('writes a 4% shrink', async () => {
    const { client, current } = await fixture(200)
    const { previous } = withExtras(current, 0.04)
    const res = await generateTyposquatSnapshot({
      client,
      outputPath: out,
      previousNames: previous,
    })
    expect(res.count).toBe(current.length)
    expect(existsSync(out)).toBe(true)
  })

  it('writes a 6% shrink when allowShrink equals the exact number of dropped names', async () => {
    const { client, current } = await fixture(200)
    const { previous, extras } = withExtras(current, 0.06)
    await generateTyposquatSnapshot({
      client,
      outputPath: out,
      previousNames: previous,
      allowShrink: extras,
    })
    expect(existsSync(out)).toBe(true)
  })

  it('refuses a 6% shrink when allowShrink is not the exact count', async () => {
    const { client, current } = await fixture(200)
    const { previous, extras } = withExtras(current, 0.06)
    for (const wrong of [extras - 1, extras + 1, 0]) {
      await expect(
        generateTyposquatSnapshot({
          client,
          outputPath: out,
          previousNames: previous,
          allowShrink: wrong,
        })
      ).rejects.toThrow(new RegExp(`allow-shrink=${extras}\\b`))
    }
    expect(existsSync(out)).toBe(false)
  })

  it('refuses growth of more than 100% and honours an exact allowGrowth', async () => {
    const { client, current } = await fixture(200)
    const previous = current.slice(0, 20)
    const growth = current.length - previous.length
    await expect(
      generateTyposquatSnapshot({ client, outputPath: out, previousNames: previous })
    ).rejects.toThrow(/growth/i)
    expect(existsSync(out)).toBe(false)
    await expect(
      generateTyposquatSnapshot({
        client,
        outputPath: out,
        previousNames: previous,
        allowGrowth: growth + 1,
      })
    ).rejects.toThrow(/allow-growth/i)
    await generateTyposquatSnapshot({
      client,
      outputPath: out,
      previousNames: previous,
      allowGrowth: growth,
    })
    expect(existsSync(out)).toBe(true)
  })

  it('refuses a list past 5,000 names even when it grew by less than 100%', async () => {
    const { client, current } = await fixture(5100)
    expect(current.length).toBeGreaterThan(5000)
    await expect(
      generateTyposquatSnapshot({ client, outputPath: out, previousNames: current.slice(1) })
    ).rejects.toThrow(/5,?000/)
    expect(existsSync(out)).toBe(false)
  })

  describe('the previous snapshot file (a corrupt one must not switch the guards off)', () => {
    const prev = () => join(dir, 'previous.json')

    it('a missing previous snapshot is a legitimate first run: writes', async () => {
      const { client, current } = await fixture(50)
      const res = await generateTyposquatSnapshot({
        client,
        outputPath: out,
        previousPath: prev(),
      })
      expect(res.count).toBe(current.length)
    })

    it('a valid previous snapshot still drives the shrink guard', async () => {
      const { client, current } = await fixture(200)
      const { previous } = withExtras(current, 0.06)
      writeFileSync(prev(), JSON.stringify({ names: previous }))
      await expect(
        generateTyposquatSnapshot({ client, outputPath: out, previousPath: prev() })
      ).rejects.toThrow(/shrink/i)
    })

    const corrupt: Array<[string, () => void, RegExp]> = [
      ['unparseable JSON', () => writeFileSync(prev(), '{ not json'), /parse|JSON/i],
      ['names that is not an array', () => writeFileSync(prev(), '{"names":"x"}'), /names/i],
      ['names holding a non-string', () => writeFileSync(prev(), '{"names":["a",1]}'), /names/i],
      ['no names key', () => writeFileSync(prev(), '{}'), /names/i],
      ['a path that cannot be read as a file', () => mkdirSync(prev()), /read|EISDIR/i],
    ]

    it.each(corrupt)(
      'refuses to write when the previous snapshot has %s',
      async (_what, make, cause) => {
        const { client } = await fixture(50)
        make()
        const attempt = generateTyposquatSnapshot({ client, outputPath: out, previousPath: prev() })
        await expect(attempt).rejects.toThrow(cause)
        await expect(attempt).rejects.toThrow(prev())
        expect(existsSync(out)).toBe(false)
      }
    )
  })

  it('writes when there is no previous snapshot to compare with', async () => {
    const { client, current } = await fixture(50)
    const res = await generateTyposquatSnapshot({ client, outputPath: out, previousNames: [] })
    expect(res.count).toBe(current.length)
    expect(existsSync(out)).toBe(true)
  })
})

// SMI-7279 retro: a bare or empty --output must refuse, not fall back to the
// checked-in asset path (an unset outputPath writes SNAPSHOT_PATH).
describe('--output parsing', () => {
  it('returns the path in both forms, and undefined when absent', () => {
    expect(parseOutputFlag(['--output', '/tmp/x.json'])).toBe('/tmp/x.json')
    expect(parseOutputFlag(['--output=/tmp/x.json'])).toBe('/tmp/x.json')
    expect(parseOutputFlag(['--allow-shrink=3'])).toBeUndefined()
  })

  it('accepts a path that starts with a single dash: only a following --flag is refused', () => {
    expect(parseOutputFlag(['--output', '-snapshot.json'])).toBe('-snapshot.json')
  })

  it('throws when --output has no value', () => {
    expect(() => parseOutputFlag(['--output'])).toThrow(/--output needs a path/)
    expect(() => parseOutputFlag(['--output='])).toThrow(/--output needs a path/)
  })

  // Any following flag, not one specific one: a parser that refused only
  // '--allow-shrink=3' would pass a single-case test (PR #3306 gate, PR-16).
  it.each(['--allow-shrink=3', '--allow-growth=3', '--allow-shrink', '--some-future-flag', '--'])(
    'throws when the value after --output is the flag %s',
    (next) => {
      expect(() => parseOutputFlag(['--output', next])).toThrow(/--output needs a path/)
    }
  )
})
