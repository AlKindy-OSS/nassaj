/**
 * Step-up audiences (T-1939 slice 6A/6B, ADR-240 D6 / T-2144).
 *
 * Dependency-free on purpose: the step-up verifier, the OIDC PKCE store and
 * the OIDC routes all read the same lists, and the PKCE store must not pull
 * in the database through the verifier.
 *
 *   passkey_registration  enrolling a new passkey
 *   connector_owner       connector recent-auth sessions
 *   sso_config            owner SSO configuration (local evidence only)
 *   api_key_mint          creating or re-enabling an API key (ADR-240 D6)
 *   protected_root_browse an admin unlocking read-only browsing of a protected
 *                         project root for ten minutes (ADR-244, T-2161)
 */

export const STEP_UP_AUDIENCES = Object.freeze([
  'passkey_registration', 'connector_owner', 'sso_config', 'api_key_mint', 'protected_root_browse',
]);

/**
 * Audiences an SSO-linked member (enforced SSO policy) may satisfy with an
 * oidc_grant, and that POST /api/auth/oidc/step-up/start may request.
 */
export const OIDC_GRANT_AUDIENCES = Object.freeze(['connector_owner', 'api_key_mint', 'protected_root_browse']);

/** The audience /step-up/start uses when the request names none (back-compat). */
export const DEFAULT_OIDC_GRANT_AUDIENCE = 'connector_owner';

/**
 * True when `audience` may be carried by an OIDC step-up grant.
 * @param {unknown} audience
 * @returns {boolean}
 */
export function isOidcGrantAudience(audience) {
  return typeof audience === 'string' && OIDC_GRANT_AUDIENCES.includes(audience);
}
