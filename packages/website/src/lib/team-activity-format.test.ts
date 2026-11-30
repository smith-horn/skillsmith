import { describe, expect, it } from 'vitest'
import { formatRelativeTime, humanizeActivity, type ActivityEvent } from './team-activity-format'

const RYAN = '7cf4c4a8-e0cb-4168-9e4d-c45a56cadfcf'
const TONY = 'a11828aa-4d3a-4820-87fc-2c9949afb9f7'
const INVITE_UUID = 'dc352e77-393a-431e-a545-fee30f182068'

const nameMap = new Map<string, string>([
  [RYAN, 'Ryan Smith'],
  [TONY, 'Tony Lee'],
])

function ev(partial: Partial<ActivityEvent>): ActivityEvent {
  return {
    event_type: null,
    actor: null,
    action: null,
    resource: null,
    timestamp: '2026-05-23T08:36:21.000Z',
    metadata: null,
    ...partial,
  }
}

describe('formatRelativeTime', () => {
  const now = new Date('2026-05-23T12:00:00.000Z')

  it('renders "just now" under 45s', () => {
    expect(formatRelativeTime('2026-05-23T11:59:30.000Z', now)).toBe('just now')
  })

  it('renders minutes', () => {
    expect(formatRelativeTime('2026-05-23T11:55:00.000Z', now)).toBe('5 min ago')
  })

  it('renders hours', () => {
    expect(formatRelativeTime('2026-05-23T09:00:00.000Z', now)).toBe('3 hr ago')
  })

  it('renders days with singular/plural', () => {
    expect(formatRelativeTime('2026-05-22T12:00:00.000Z', now)).toBe('1 day ago')
    expect(formatRelativeTime('2026-05-20T12:00:00.000Z', now)).toBe('3 days ago')
  })

  it('falls back to an absolute date past ~7 days', () => {
    const out = formatRelativeTime('2026-05-01T12:00:00.000Z', now)
    expect(out).not.toMatch(/ago/)
    expect(out).toMatch(/2026/)
  })

  it('returns empty string for an invalid timestamp', () => {
    expect(formatRelativeTime('not-a-date', now)).toBe('')
  })
})

describe('humanizeActivity — actor resolution (three branches)', () => {
  it('literal authenticated_user → passive voice (no actor name)', () => {
    const out = humanizeActivity(
      ev({
        event_type: 'team_invitation:email_sent',
        actor: 'authenticated_user',
        result: 'success',
      }),
      nameMap
    )
    expect(out.text).toBe('An invitation email was sent')
  })

  it('a failed send never reads as sent (SMI-6114 retro F4)', () => {
    // The edge function (team-invite-send/index.ts:261) writes result: 'failure' on a non-2xx
    // or thrown Resend call -- the row still reaches this feed via metadata.team_id (:264).
    const out = humanizeActivity(
      ev({
        event_type: 'team_invitation:email_sent',
        actor: 'authenticated_user',
        result: 'failure',
      }),
      nameMap
    )
    expect(out.text).toBe('An invitation email failed to send')
  })

  it.each(['SUCCESS', ' success ', 'Success', 'successful'])(
    'a near-miss result %j on email_sent does not read as sent (SMI-6680)',
    (result) => {
      const out = humanizeActivity(
        ev({ event_type: 'team_invitation:email_sent', actor: 'authenticated_user', result }),
        nameMap
      )
      expect(out.text).toBe('An invitation email failed to send')
    }
  )

  it('a missing/unknown result on email_sent never reads as sent either (SMI-6114 retro F4)', () => {
    const out = humanizeActivity(
      ev({ event_type: 'team_invitation:email_sent', actor: 'authenticated_user' }),
      nameMap
    )
    expect(out.text).toBe('An invitation email failed to send')
  })

  it('actor UUID present in nameMap → display name', () => {
    const out = humanizeActivity(
      ev({ event_type: 'team_invitation:revoked', actor: RYAN }),
      nameMap
    )
    expect(out.text).toBe('Ryan Smith revoked an invitation')
  })

  it('actor UUID absent from nameMap (removed member) → "A team member", never passive', () => {
    const out = humanizeActivity(
      ev({ event_type: 'team_invitation:revoked', actor: 'unknown-uuid-xyz' }),
      nameMap
    )
    expect(out.text).toBe('A team member revoked an invitation')
  })
})

describe('humanizeActivity — sentence by event_type', () => {
  it('created shows the role suffix from metadata', () => {
    const out = humanizeActivity(
      ev({
        event_type: 'team_invitation:created',
        actor: RYAN,
        metadata: { role: 'member', team_id: 't1' },
      }),
      nameMap
    )
    expect(out.text).toBe('Ryan Smith created an invitation (member)')
  })

  it('accepted reads naturally without a role suffix', () => {
    const out = humanizeActivity(
      ev({ event_type: 'team_invitation:accepted', actor: TONY, metadata: { role: 'member' } }),
      nameMap
    )
    expect(out.text).toBe('Tony Lee accepted their invitation')
  })

  it('revoked never renders an empty/undefined role parenthetical', () => {
    const out = humanizeActivity(
      ev({ event_type: 'team_invitation:revoked', actor: RYAN, metadata: { team_id: 't1' } }),
      nameMap
    )
    expect(out.text).toBe('Ryan Smith revoked an invitation')
    expect(out.text).not.toMatch(/\(\s*\)|undefined/)
  })

  it('removed stays generic (does not resolve the removed member)', () => {
    const out = humanizeActivity(
      ev({
        event_type: 'team_member:removed',
        actor: RYAN,
        metadata: { team_id: 't1', removed_member_id: 'tm_tony' },
      }),
      nameMap
    )
    expect(out.text).toBe('Ryan Smith removed a member')
    expect(out.text).not.toContain('tm_tony')
  })

  it('unknown event_type falls back to a de-snaked action verb', () => {
    const out = humanizeActivity(
      ev({ event_type: 'something:weird', actor: RYAN, action: 'refresh_metadata' }),
      nameMap
    )
    expect(out.text).toBe('Ryan Smith refresh metadata')
  })

  it('created with an empty nameMap → passive fallback name', () => {
    const out = humanizeActivity(
      ev({ event_type: 'team_invitation:created', actor: RYAN, metadata: { role: 'admin' } }),
      new Map()
    )
    expect(out.text).toBe('A team member created an invitation (admin)')
  })
})

describe('humanizeActivity — never leaks raw identifiers', () => {
  it('omits the resource UUID for every event_type', () => {
    const eventTypes = [
      'team_invitation:created',
      'team_invitation:email_sent',
      'team_invitation:accepted',
      'team_invitation:revoked',
      'team_member:removed',
      'unknown:event',
    ]
    for (const event_type of eventTypes) {
      const out = humanizeActivity(
        ev({
          event_type,
          actor: RYAN,
          resource: `team_invitations/${INVITE_UUID}`,
          action: 'create',
        }),
        nameMap
      )
      expect(out.text).not.toContain(INVITE_UUID)
      expect(out.text).not.toContain('team_invitations/')
      expect(out.text).not.toContain(RYAN)
    }
  })
})

describe('humanizeActivity — private registry (SMI-6114)', () => {
  const registry = (partial: Partial<ActivityEvent>): ActivityEvent =>
    ev({
      resource: `private_registry_skills/team-1/acme/widget@1.2.0`,
      result: 'success',
      metadata: { team_id: 'team-1', skill_id: 'acme/widget', version: '1.2.0' },
      ...partial,
    })

  it('resolves a `user:<uuid>` actor through the name map', () => {
    const out = humanizeActivity(
      registry({ event_type: 'private_registry:approve', actor: `user:${RYAN}` }),
      nameMap
    )
    expect(out.text).toBe('Ryan Smith approved private skill acme/widget@1.2.0')
  })

  it.each([
    ['publish', 'Tony Lee submitted private skill acme/widget@1.2.0'],
    ['reject', 'Tony Lee rejected private skill acme/widget@1.2.0'],
    ['deprecate', 'Tony Lee deprecated private skill acme/widget@1.2.0'],
    ['undeprecate', 'Tony Lee undeprecated private skill acme/widget@1.2.0'],
    ['update', 'Tony Lee changed private skill acme/widget@1.2.0'],
    ['delete', 'Tony Lee deleted private skill acme/widget@1.2.0'],
    ['content_read', 'Tony Lee downloaded private skill acme/widget@1.2.0'],
  ])('%s reads as a sentence, not a raw verb', (operation, expected) => {
    const out = humanizeActivity(
      registry({ event_type: `private_registry:${operation}`, actor: `user:${TONY}` }),
      nameMap
    )
    expect(out.text).toBe(expected)
  })

  it('an unknown `user:` id is "A team member", never the raw id', () => {
    const out = humanizeActivity(
      registry({ event_type: 'private_registry:deprecate', actor: `user:${INVITE_UUID}` }),
      nameMap
    )
    expect(out.text).toBe('A team member deprecated private skill acme/widget@1.2.0')
    expect(out.text).not.toContain(INVITE_UUID)
  })

  it('a role or session actor is rendered passively', () => {
    for (const actor of ['jwt_role:service_role', 'db_session:postgres', 'anonymous']) {
      const out = humanizeActivity(
        registry({ event_type: 'private_registry:update', actor }),
        nameMap
      )
      expect(out.text).toBe('Private skill acme/widget@1.2.0 was changed')
    }
  })

  it('a refused attempt never reads as if it happened', () => {
    const denied = humanizeActivity(
      registry({
        event_type: 'private_registry:content_read',
        actor: 'anonymous',
        result: 'denied',
      }),
      nameMap
    )
    expect(denied.text).toBe('An attempt to download private skill acme/widget@1.2.0 was refused')

    const notFound = humanizeActivity(
      registry({
        event_type: 'private_registry:deprecate',
        actor: `user:${RYAN}`,
        result: 'not_found',
      }),
      nameMap
    )
    expect(notFound.text).toBe(
      'Ryan Smith tried to deprecate private skill acme/widget@1.2.0, which matched nothing'
    )
  })

  it('falls back to "a private skill" when metadata names none, and never leaks the resource', () => {
    const out = humanizeActivity(
      registry({ event_type: 'private_registry:approve', actor: `user:${RYAN}`, metadata: null }),
      nameMap
    )
    expect(out.text).toBe('Ryan Smith approved a private skill')
    expect(out.text).not.toContain('private_registry_skills/')
    expect(out.text).not.toContain('team-1')
  })

  it('team_invitation rows are unchanged by the registry branch', () => {
    const out = humanizeActivity(
      ev({ event_type: 'team_invitation:revoked', actor: `user:${RYAN}` }),
      nameMap
    )
    expect(out.text).toBe('Ryan Smith revoked an invitation')
  })

  it('a missing `result` (e.g. the select dropped the column) never reads as success (SMI-6114 retro F3)', () => {
    // Built via `ev()`, not `registry()`, so `result` is genuinely absent, not defaulted to
    // 'success' — the exact shape a select that forgot the `result` column would produce.
    const out = humanizeActivity(
      ev({
        event_type: 'private_registry:content_read',
        actor: 'anonymous',
        resource: 'private_registry_skills/team-1/acme/widget@1.2.0',
        metadata: { team_id: 'team-1', skill_id: 'acme/widget', version: '1.2.0' },
      }),
      nameMap
    )
    expect(out.text).not.toContain('downloaded')
    expect(out.text).toBe('An attempt to download private skill acme/widget@1.2.0 did not complete')
  })

  // SMI-6680 F7: '' used to sit in this list alongside 'constructor'/'toString', but it cannot
  // fail: under the pre-fix `ATTEMPT_OUTCOMES[result] ?? 'did not complete'`,
  // `ATTEMPT_OUTCOMES['']` is `undefined`, so `??` produces the identical "did not complete"
  // string the fixed `hasOwnProperty` guard also produces -- the fixture passed with the fix
  // fully reverted. `__proto__` differs: `ATTEMPT_OUTCOMES.__proto__` returns `Object.prototype`
  // (a non-nullish object, via the JS accessor) under the OLD code, so `??` does NOT fire and the
  // outcome renders wrong -- a real, detectable divergence. Verified in node before writing this
  // down (measure, don't reason): reverting the guard makes exactly this case fail.
  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])(
    'an unknown `result` %j falls back to "did not complete", never an empty or prototype outcome',
    (result) => {
      const out = humanizeActivity(
        ev({
          event_type: 'private_registry:content_read',
          actor: 'anonymous',
          resource: 'private_registry_skills/team-1/acme/widget@1.2.0',
          result,
          metadata: { team_id: 'team-1', skill_id: 'acme/widget', version: '1.2.0' },
        }),
        nameMap
      )
      expect(out.text).toBe(
        'An attempt to download private skill acme/widget@1.2.0 did not complete'
      )
    }
  )
})
