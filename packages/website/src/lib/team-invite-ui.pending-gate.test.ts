/**
 * Pending-invites gating on the team members page (SMI-6653).
 * @see ./team-invite-ui.ts refreshPendingList
 *
 * After SMI-6653 a plain member's SELECT on `team_invitations` returns zero rows. Rendering the
 * section anyway would show "No pending invites." to someone who simply cannot see them, so
 * `refreshPendingList` hides the section and never issues the query for a non-manager.
 *
 * This package's vitest environment is `node` with no DOM, so `document` is stubbed with just
 * the two elements the function reads. `listPending` is mocked so the tests can assert the
 * mechanism (whether the query ran), not only what ended up on screen.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const { listPendingMock } = vi.hoisted(() => ({ listPendingMock: vi.fn() }))

vi.mock('./team-invitations', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./team-invitations')>()
  return { ...actual, listPending: listPendingMock }
})

import { refreshPendingList } from './team-invite-ui'
import type { Viewer } from './team-invite-ui.types'

interface FakeElement {
  hidden: boolean
  innerHTML: string
}

const supabase = {} as SupabaseClient
const TEAM_ID = 'team-1'
const manager: Viewer = { role: 'admin', userId: 'u1', canManageMembers: true }
const plainMember: Viewer = { role: 'member', userId: 'u2', canManageMembers: false }

let section: FakeElement
let list: FakeElement

beforeEach(() => {
  section = { hidden: true, innerHTML: '' }
  list = { hidden: false, innerHTML: '' }
  vi.stubGlobal('document', {
    getElementById: (id: string) =>
      id === 'pending-invites-section' ? section : id === 'pending-list' ? list : null,
  })
  listPendingMock.mockReset()
  listPendingMock.mockResolvedValue([])
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('refreshPendingList manager gate (SMI-6653)', () => {
  it('queries and shows the section for a viewer who can manage members', async () => {
    await refreshPendingList(supabase, TEAM_ID, manager)

    expect(listPendingMock).toHaveBeenCalledTimes(1)
    expect(listPendingMock).toHaveBeenCalledWith(supabase, TEAM_ID)
    expect(section.hidden).toBe(false)
    expect(list.innerHTML).toContain('No pending invites.')
  })

  it('never issues the query and hides the section for a plain member', async () => {
    await refreshPendingList(supabase, TEAM_ID, plainMember)

    expect(listPendingMock).not.toHaveBeenCalled()
    expect(section.hidden).toBe(true)
    expect(list.innerHTML).toBe('')
  })

  it('hides a section that was previously visible and clears stale rows', async () => {
    section.hidden = false
    list.innerHTML = '<div class="pending-row">stale</div>'

    await refreshPendingList(supabase, TEAM_ID, plainMember)

    expect(listPendingMock).not.toHaveBeenCalled()
    expect(section.hidden).toBe(true)
    expect(list.innerHTML).toBe('')
  })
})
