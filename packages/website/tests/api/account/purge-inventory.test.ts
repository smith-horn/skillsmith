/**
 * purge-inventory.test.ts
 *
 * SMI-7372 (D4): the inventory purge route refuses an org credential (`sk_org_`) with
 * 401 `org_credential_not_accepted` and never forwards it to the edge function.
 *
 * The route reads `PUBLIC_SUPABASE_URL` / `PUBLIC_SUPABASE_ANON_KEY` from `import.meta.env`
 * at module load, so the env is stubbed before the route is imported (same reason as
 * telemetry.test.ts).
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { APIRoute } from 'astro'

const ORG = 'sk_org_' + 'Ab3_-xY9' + 'q'.repeat(35)

let POST: APIRoute
const fetchMock = vi.fn()

beforeAll(async () => {
  vi.stubEnv('PUBLIC_SUPABASE_URL', 'https://example.supabase.co')
  vi.stubEnv('PUBLIC_SUPABASE_ANON_KEY', 'anon-key')
  ;({ POST } = await import('../../../src/pages/api/account/purge-inventory'))
})

beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ purged: 3 }), { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function post(headers: Record<string, string>): Promise<Response> {
  const request = new Request('https://skillsmith.app/api/account/purge-inventory', {
    method: 'POST',
    headers,
  })
  return POST({ request } as Parameters<APIRoute>[0]) as Promise<Response>
}

describe('POST /api/account/purge-inventory: org credentials (SMI-7372)', () => {
  it.each([
    ['Bearer org key', { Authorization: `Bearer ${ORG}` }],
    ['lower-case scheme', { Authorization: `bearer ${ORG}` }],
    ['X-API-Key', { 'X-API-Key': ORG, Authorization: 'Bearer eyJ.a.b' }],
    ['org key glued to a word', { Authorization: `Bearer x${ORG}` }],
  ])('refuses %s with 401 and never forwards it', async (_name, headers) => {
    const res = await post(headers)
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'org_credential_not_accepted' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('control: a normal Supabase access token is forwarded', async () => {
    const res = await post({ Authorization: 'Bearer eyJ.a.b' })
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer eyJ.a.b')
  })
})
