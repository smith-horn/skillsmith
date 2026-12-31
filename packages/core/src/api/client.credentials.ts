/**
 * SMI-7372 PR 1b: how SkillsmithApiClient fills its personal-credential slots. An org
 * credential (`sk_org_`) never fills one. Each source is filtered on its own, so an org value
 * in `config.apiKey` falls through to `SKILLSMITH_API_KEY` exactly as an empty one would.
 */

import {
  assertNotOrgCredential,
  personalCredentialOrUndefined,
} from '../security/org-credential.js'

/** The personal API key: the explicit config value, else `SKILLSMITH_API_KEY`. */
export function resolveClientApiKey(explicit: string | undefined): string | undefined {
  return (
    personalCredentialOrUndefined(explicit, 'the API client apiKey') ||
    personalCredentialOrUndefined(process.env.SKILLSMITH_API_KEY, 'SKILLSMITH_API_KEY')
  )
}

/** The device-login JWT, or undefined when absent or an org credential. */
export function resolveClientJwt(explicit: string | undefined): string | undefined {
  return personalCredentialOrUndefined(explicit, 'the API client JWT')
}

/** `setJwtToken` guard: throws OrgCredentialNotAcceptedError for an org credential. */
export function refuseOrgJwt(token: string): void {
  assertNotOrgCredential(token, 'a JWT')
}
