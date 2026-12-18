-- Rollback for 20261219000000_organizations_wave1a_owner_protocol.sql
-- SMI-6636
--
-- Restores accept_team_invitation and remove_team_member to their exact pre-amendment bodies
-- (20260829230000 and 20260902010000), restores org_api and org_api_known_actions to their
-- 20261218000000 definitions (no transfer action), drops the three transfer functions and the
-- one-owner index, and removes the version row. Run as postgres
-- (./scripts/pooler-psql-session.sh with -v ON_ERROR_STOP=1, or `supabase db execute --file`).
-- Generated from the live pre-amendment definitions, not retyped.
--
-- ============================================================================
-- WARNING -- READ BEFORE RUNNING
-- ============================================================================
--
-- 1. ORDER. Run this BEFORE 20261218000000_organizations_wave1a_rpcs_down.sql: that rollback drops
--    org_api, which this file redefines.
-- 2. What it does NOT undo: ownership that already moved. An org company whose first acceptance
--    made someone its owner, or whose owner was transferred, keeps those team_members roles.
--    Without the one-owner index nothing then stops a second owner row being written by hand.
-- 3. Self-serve teams are unaffected either way: the amendment did not change their behaviour.

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $guard$
BEGIN
  IF to_regprocedure('public.org_owner__transfer(text, uuid)') IS NULL
     AND NOT EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261219000000') THEN
    RAISE EXCEPTION 'rollback refused: 20261219000000 does not appear to be applied';
  END IF;
  IF to_regprocedure('public.org_api(text, text, text, text, jsonb)') IS NULL THEN
    RAISE EXCEPTION 'rollback refused: org_api is missing; 20261218000000 must still be applied';
  END IF;
END
$guard$;

-- Pre-amendment accept_team_invitation (20260829230000).
CREATE OR REPLACE FUNCTION public.accept_team_invitation(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_invitation  RECORD;
  v_user_email  TEXT;
  v_team_name   TEXT;
BEGIN
  IF p_token IS NULL OR p_token = '' THEN
    RAISE EXCEPTION 'invalid invitation' USING ERRCODE = '22023';
  END IF;

  SELECT id, team_id, invited_email, role, status, expires_at, created_at, invited_by
    INTO v_invitation
    FROM team_invitations
   WHERE token = p_token
     AND status = 'pending'
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid invitation' USING ERRCODE = 'P0002';
  END IF;

  IF v_invitation.expires_at < now() THEN
    -- Note: the UPDATE below is rolled back by the RAISE EXCEPTION (plpgsql has no
    -- autonomous transactions). Acceptable: the cron sweep (SMI-5051) flips lazily-expired
    -- rows to 'expired' on its own schedule, and this branch is idempotent.
    UPDATE team_invitations
       SET status = 'expired'
     WHERE id = v_invitation.id
       AND status = 'pending'
       AND TRUE;
    RAISE EXCEPTION 'invitation expired' USING ERRCODE = '22023';
  END IF;

  -- Resolve caller email from profiles (not the auth-schema user row -- nullable for some
  -- providers).
  SELECT lower(email) INTO v_user_email
    FROM profiles
   WHERE id = auth.uid()
   LIMIT 1;

  IF v_user_email IS NULL OR v_user_email = '' THEN
    RAISE EXCEPTION 'invitation is for a different email' USING ERRCODE = '42501';
  END IF;

  IF v_user_email != v_invitation.invited_email THEN
    -- Do NOT reveal the invited email.
    RAISE EXCEPTION 'invitation is for a different email' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM team_members
     WHERE team_members.team_id = v_invitation.team_id
       AND team_members.user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'already a member' USING ERRCODE = '23505';
  END IF;

  -- SMI-6205 Wave 4: provisioned_via='invite' is the ONLY change to this function body.
  -- Without it this row lands as 'manual' and record_sso_login()'s role CASE would let an
  -- IdP group edit overwrite the role a team admin deliberately chose in the invitation.
  INSERT INTO team_members
    (team_id, user_id, role, invited_by, invited_at, joined_at, provisioned_via)
  VALUES (
    v_invitation.team_id,
    auth.uid(),
    v_invitation.role,
    v_invitation.invited_by,
    v_invitation.created_at,
    now(),
    'invite'
  );

  PERFORM recompute_user_tier(auth.uid());

  UPDATE team_invitations
     SET status      = 'accepted',
         accepted_at = now(),
         accepted_by = auth.uid()
   WHERE id = v_invitation.id
     AND status = 'pending'
     AND TRUE;

  SELECT name INTO v_team_name FROM teams WHERE id = v_invitation.team_id LIMIT 1;

  BEGIN
    INSERT INTO audit_logs (event_type, actor, resource, action, result, metadata)
    VALUES (
      'team_invitation:accepted',
      auth.uid()::text,
      'team_invitations/' || v_invitation.id,
      'update',
      'success',
      jsonb_build_object(
        'team_id', v_invitation.team_id,
        'role',    v_invitation.role
      )
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'accept_team_invitation: audit_logs insert failed for invitation %: %',
      v_invitation.id, SQLERRM;
  END;

  RETURN jsonb_build_object(
    'team_id',   v_invitation.team_id,
    'role',      v_invitation.role,
    'team_name', v_team_name
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.accept_team_invitation(TEXT) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.accept_team_invitation(TEXT) FROM anon;
GRANT EXECUTE ON FUNCTION public.accept_team_invitation(TEXT) TO authenticated;

-- Pre-amendment remove_team_member (20260902010000).
CREATE OR REPLACE FUNCTION public.remove_team_member(p_member_id text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
DECLARE
  v_team_id         TEXT;
  v_target_role     TEXT;
  v_caller_role     TEXT;
  v_removed_user_id UUID;
  v_purge_at        TIMESTAMPTZ;
BEGIN
  IF p_member_id IS NULL OR p_member_id = '' THEN
    RAISE EXCEPTION 'member_id required' USING ERRCODE = '22023';
  END IF;

  SELECT team_members.team_id, team_members.role, team_members.user_id
    INTO v_team_id, v_target_role, v_removed_user_id
    FROM team_members
   WHERE team_members.id = p_member_id
   LIMIT 1;

  IF v_team_id IS NULL THEN
    RAISE EXCEPTION 'member not found' USING ERRCODE = 'P0002';
  END IF;

  -- Caller's role in the target's team (NULL if caller is not a member, which
  -- also covers anon callers where auth.uid() IS NULL). Still read for the
  -- audit metadata below even though the authorization decision itself now
  -- comes from has_team_permission().
  SELECT team_members.role INTO v_caller_role
    FROM team_members
   WHERE team_members.team_id = v_team_id
     AND team_members.user_id = auth.uid()
   LIMIT 1;

  -- SMI-6113/SMI-6241: was `IF v_caller_role IS NULL OR v_caller_role = 'member' THEN
  -- RAISE ... 'forbidden: only team owners or admins can remove members' ...`. Now gated on
  -- the permission system, matching the product direction that RBAC be the actual policy
  -- everywhere it applies. Default behavior for role RESOLUTION is unchanged:
  -- has_team_permission()'s owner exemption plus Section 2's new admin=team:manage_members
  -- default together preserve admin-and-owner-pass / member-fails exactly.
  --
  -- ROUND-2 ADVERSARIAL-REVIEW CORRECTION: that is NOT the whole predicate, and "unchanged" is
  -- an overclaim for an SSO-provisioned team. The role-literal check this replaces carried no
  -- SSO freshness gate; has_team_permission() DOES (SMI-6204 Wave 3, landed after the role
  -- literal was written) -- so an admin whose provisioned_via='sso' and sso_verified_at is
  -- NULL or older than reverify_days now LOSES this gate where the old check would have passed
  -- them. This is a real, deliberate tightening (arguably the correct behavior -- a stale SSO
  -- session should not retain admin authority indefinitely), not a bug, but it IS a day-one
  -- behavior change for any SSO team, not "unchanged."
  IF NOT has_team_permission(v_team_id, 'team:manage_members') THEN
    RAISE EXCEPTION 'forbidden: only team owners or admins can remove members'
      USING ERRCODE = '42501';
  END IF;

  -- Owner cannot be removed by anyone (including themselves -- no orphan teams;
  -- ownership transfer is a separate RPC out of scope here).
  IF v_target_role = 'owner' THEN
    RAISE EXCEPTION 'cannot remove the team owner' USING ERRCODE = '42501';
  END IF;

  -- Admin cannot remove another admin (only the owner can).
  IF v_caller_role = 'admin' AND v_target_role = 'admin' THEN
    RAISE EXCEPTION 'forbidden: admins can only remove members'
      USING ERRCODE = '42501';
  END IF;

  DELETE FROM team_members
   WHERE team_members.id = p_member_id;

  -- SMI-5188: recompute the removed member's effective tier so their
  -- profiles.tier drops to their own entitlement (or community) once they no
  -- longer benefit from the team subscription.
  PERFORM recompute_user_tier(v_removed_user_id);

  -- SMI-5581/ADR-126: schedule a 30-day-out inventory-retention purge for this departure.
  -- NOT an inline purge -- the sweep re-checks current entitlement at execution time.
  --
  -- SMI-6318: UPSERT, not INSERT. If this user already has a PENDING row from an earlier
  -- departure (either path), that row is EXTENDED to this departure's own 30-day window
  -- instead of a second row being created -- a second row's older timer would fire first and
  -- destroy their per-user inventory before this departure's grace window had run.
  -- GREATEST/CASE make the write monotonic, so two concurrent departures converge on the
  -- later window and its team in either commit order rather than one clobbering the other.
  INSERT INTO team_member_inventory_purge_schedule
    (user_id, departed_team_id, scheduled_purge_at)
  VALUES (v_removed_user_id, v_team_id, now() + INTERVAL '30 days')
  ON CONFLICT (user_id) WHERE purged_at IS NULL AND cancelled_reason IS NULL
  DO UPDATE SET
    scheduled_purge_at = GREATEST(
      team_member_inventory_purge_schedule.scheduled_purge_at,
      EXCLUDED.scheduled_purge_at
    ),
    departed_team_id = CASE
      WHEN EXCLUDED.scheduled_purge_at
             > team_member_inventory_purge_schedule.scheduled_purge_at
        THEN EXCLUDED.departed_team_id
      ELSE team_member_inventory_purge_schedule.departed_team_id
    END
  -- The qualified references INSIDE `DO UPDATE SET` above mean the row as it was BEFORE
  -- this update; the identical-looking one in `RETURNING` below means the row as it is
  -- AFTER it -- ON CONFLICT semantics, not a typo (adversarial review L5 on the origin
  -- migration). That asymmetry is what makes v_purge_at the window that actually ended up
  -- governing this user, on both the insert path and the extend path.
  RETURNING team_member_inventory_purge_schedule.scheduled_purge_at INTO v_purge_at;

  -- Fail CLOSED: a removal whose retention window silently went unrecorded would leave the
  -- user's inventory to be purged by nothing at all -- an invisible success, not a safe
  -- degradation.
  IF v_purge_at IS NULL THEN
    RAISE EXCEPTION 'remove_team_member: inventory purge schedule upsert affected no row for '
      'user % (member %) -- refusing to complete the removal without a retention window',
      v_removed_user_id, p_member_id
      USING ERRCODE = 'P0001';
  END IF;

  BEGIN
    INSERT INTO audit_logs (event_type, actor, resource, action, result, metadata)
    VALUES (
      'team_member:removed',
      auth.uid()::text,
      'team_members/' || p_member_id,
      'delete',
      'success',
      jsonb_build_object(
        'team_id', v_team_id,
        'removed_member_id', p_member_id,
        'caller_role', v_caller_role,
        'target_role', v_target_role,
        'inventory_purge_scheduled_at', v_purge_at
      )
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'remove_team_member: audit_logs insert failed for member %: %',
      p_member_id, SQLERRM;
  END;
END;
$function$;
REVOKE ALL ON FUNCTION public.remove_team_member(TEXT) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.remove_team_member(TEXT) FROM anon;
GRANT EXECUTE ON FUNCTION public.remove_team_member(TEXT) TO authenticated;

-- org_api and its action list as 20261218000000 defined them.
CREATE OR REPLACE FUNCTION public.org_api_known_actions()
RETURNS TEXT[]
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT ARRAY['provision_company', 'list_companies', 'list_company_members',
               'list_company_workspaces', 'list_skill_metadata', 'count_pending_submissions']::TEXT[]
$$;

CREATE OR REPLACE FUNCTION public.org_api(
  p_credential_id TEXT,
  p_org_id        TEXT,
  p_team_id       TEXT,
  p_action        TEXT,
  p_payload       JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_payload JSONB := COALESCE(p_payload, '{}'::jsonb);
  v_scope   TEXT;
  v_obo     TEXT;
  v_ws      TEXT[];
  v_result  JSONB;
  v_meta    JSONB := '{}'::jsonb;
BEGIN
  -- The closed list first: an unknown action is refused, never dispatched (design C4 change 1).
  IF NOT COALESCE(p_action = ANY (org_api_known_actions()), false) THEN
    RAISE EXCEPTION 'unknown_action' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid_payload: payload must be an object' USING ERRCODE = '22023';
  END IF;

  v_scope := CASE p_action
    WHEN 'provision_company' THEN 'org:provision'
    ELSE 'org:read'
  END;

  PERFORM org_assert_access(p_credential_id, p_org_id, p_team_id, v_scope, p_action);

  -- I-6: only a versioned pseudonym is storable.
  v_obo := v_payload ->> 'on_behalf_of';
  IF v_obo IS NOT NULL AND v_obo !~ '^v[0-9]{1,3}:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid_payload: on_behalf_of must be a versioned pseudonym' USING ERRCODE = '22023';
  END IF;

  CASE p_action
    WHEN 'provision_company' THEN
      IF v_payload ? 'default_workspaces' AND jsonb_typeof(v_payload -> 'default_workspaces') <> 'array' THEN
        RAISE EXCEPTION 'invalid_payload: default_workspaces' USING ERRCODE = '22023';
      END IF;
      -- Every ELEMENT must be a JSON string. jsonb_array_elements_text would otherwise turn an
      -- object, array, number or boolean into its text form and a JSON null into SQL NULL.
      IF EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(v_payload -> 'default_workspaces', '[]'::jsonb)) AS e
                 WHERE jsonb_typeof(e) <> 'string') THEN
        RAISE EXCEPTION 'invalid_payload: default_workspaces' USING ERRCODE = '22023';
      END IF;
      SELECT array_agg(e) INTO v_ws
      FROM jsonb_array_elements_text(COALESCE(v_payload -> 'default_workspaces', '[]'::jsonb)) AS e;
      v_result := org_action__provision_company(
        p_org_id, v_payload ->> 'external_company_id', v_payload ->> 'name',
        v_payload ->> 'label', v_ws);
      v_meta := jsonb_build_object('external_company_id', v_result ->> 'external_company_id',
                                   'created', (v_result ->> 'created')::BOOLEAN);
    WHEN 'list_companies' THEN
      v_result := org_action__list_companies(p_org_id);
    WHEN 'list_company_members' THEN
      v_result := org_action__list_company_members(p_team_id);
    WHEN 'list_company_workspaces' THEN
      v_result := org_action__list_company_workspaces(p_team_id);
    WHEN 'list_skill_metadata' THEN
      v_result := org_action__list_skill_metadata(p_team_id);
    WHEN 'count_pending_submissions' THEN
      v_result := org_action__count_pending_submissions(p_team_id);
    ELSE
      RAISE EXCEPTION 'unknown_action' USING ERRCODE = '22023';
  END CASE;

  -- I-5: same transaction; if this insert fails, the action fails with it.
  INSERT INTO organization_audit_events (org_id, credential_id, team_id, action, result, on_behalf_of, metadata)
  VALUES (p_org_id, p_credential_id, COALESCE(p_team_id, v_result ->> 'team_id'),
          p_action, 'success', v_obo, v_meta);

  RETURN v_result;
END;
$$;

DROP FUNCTION IF EXISTS public.org_admin_transfer_company_owner(TEXT, TEXT, UUID);
DROP FUNCTION IF EXISTS public.org_action__transfer_company_owner(TEXT, UUID);
DROP FUNCTION IF EXISTS public.org_owner__transfer(TEXT, UUID);

DROP INDEX IF EXISTS public.team_members_one_owner_per_team;

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261219000000';

COMMIT;
