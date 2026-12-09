/**
 * The connector step-up round-trip markers (T-1939 slice 6C).
 *
 * Kept in the auth module, dependency-free, so sign-out and the ordinary
 * sign-in return can forget them without importing the connectors UI. A stale
 * pending marker would make the next plain IdP `error` look like a step-up
 * refusal; a stale outcome would show one member's result to the next.
 */

export const CONNECTOR_STEP_UP_PENDING_KEY = 'nassaj:connector-step-up-pending';
export const CONNECTOR_STEP_UP_OUTCOME_KEY = 'nassaj:connector-step-up-outcome';
/**
 * ADR-240 D6 (T-2144): the API-key action (create with its name, or re-enable
 * by id) to resume after a SSO step-up. Never a password, grant or key secret.
 */
export const API_KEY_STEP_UP_PENDING_KEY = 'nassaj:api-key-step-up-pending';
/**
 * ADR-244 (T-2162): the project to unlock and the in-app path to return to
 * after a SSO step-up. Never a password or grant.
 */
export const PROTECTED_ROOT_STEP_UP_PENDING_KEY = 'nassaj:protected-root-step-up-pending';

const store = (storage?: Storage | null): Storage | null =>
  (storage === undefined ? window.sessionStorage : storage);

/** Forgets a pending connector, API-key or protected-root step-up. Never throws. */
export function clearPendingConnectorStepUp(storage?: Storage | null): void {
  try {
    const target = store(storage);
    target?.removeItem(CONNECTOR_STEP_UP_PENDING_KEY);
    target?.removeItem(API_KEY_STEP_UP_PENDING_KEY);
    target?.removeItem(PROTECTED_ROOT_STEP_UP_PENDING_KEY);
  } catch { /* Storage blocked: nothing was stored either. */ }
}

/** Sign-out: forgets every pending marker and an unread outcome. Never throws. */
export function clearConnectorStepUpState(storage?: Storage | null): void {
  try {
    const target = store(storage);
    target?.removeItem(CONNECTOR_STEP_UP_PENDING_KEY);
    target?.removeItem(CONNECTOR_STEP_UP_OUTCOME_KEY);
    target?.removeItem(API_KEY_STEP_UP_PENDING_KEY);
    target?.removeItem(PROTECTED_ROOT_STEP_UP_PENDING_KEY);
  } catch { /* Storage blocked: nothing was stored either. */ }
}
