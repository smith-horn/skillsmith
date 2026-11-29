/**
 * SMI-7282: validateTrustTier('verified') used to call console.debug, which
 * writes to stdout and corrupted the MCP JSON-RPC stream on every verified
 * install. It must log through the disk logger, never a stdout console method.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateTrustTier } from './install.types.js'

describe('SMI-7282 validateTrustTier logging', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('accepts a verified tier without calling any stdout console method', () => {
    const spies = (['log', 'info', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {})
    )
    // Presence: the verified branch (the one that logs) actually ran.
    expect(validateTrustTier('Verified')).toBe('verified')
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })
})
