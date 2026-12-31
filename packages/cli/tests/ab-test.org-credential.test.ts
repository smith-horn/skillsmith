/**
 * SMI-7372: `skillsmith ab-test` treats an org credential in SKILLSMITH_LICENSE_KEY as no
 * license key, so it never reaches the enterprise validator.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { validateMock } = vi.hoisted(() => ({ validateMock: vi.fn() }))

vi.mock('../src/utils/license-validation.js', () => ({
  tryLoadEnterpriseValidator: vi.fn(async () => ({ validate: validateMock })),
}))

import { runAbTest } from '../src/commands/ab-test.js'

// SMI-7372 fixtures: built from parts so no complete credential literal sits in source.
const ORG_KEY = 'sk_org_' + 'Ab3_-xY9' + 'q'.repeat(35)
const LIVE_KEY = 'sk_live_' + 'A'.repeat(43)

describe('ab-test license gate (SMI-7372)', () => {
  const original = process.env['SKILLSMITH_LICENSE_KEY']

  beforeEach(() => {
    validateMock.mockReset()
    validateMock.mockResolvedValue({ valid: false })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called')
    }) as never)
  })

  afterEach(() => {
    if (original === undefined) delete process.env['SKILLSMITH_LICENSE_KEY']
    else process.env['SKILLSMITH_LICENSE_KEY'] = original
    vi.restoreAllMocks()
  })

  it('control: a non-org key reaches the validator', async () => {
    process.env['SKILLSMITH_LICENSE_KEY'] = LIVE_KEY
    await expect(
      runAbTest({ skill: 's', iterations: 1, output: undefined, json: true })
    ).rejects.toThrow('process.exit called')
    expect(validateMock).toHaveBeenCalledWith(LIVE_KEY)
  })

  it('an org credential is treated as no license key and never reaches the validator', async () => {
    process.env['SKILLSMITH_LICENSE_KEY'] = ORG_KEY
    await expect(
      runAbTest({ skill: 's', iterations: 1, output: undefined, json: true })
    ).rejects.toThrow('process.exit called')
    expect(validateMock).not.toHaveBeenCalled()
  })
})
