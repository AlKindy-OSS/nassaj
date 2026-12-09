/**
 * Read-only unlock of a protected project root (ADR-244, T-2162) — client
 * transport and SSO round trip.
 *
 *   POST   /api/projects/:projectId/protected-root/unlock  { stepUp? } → 200 { expiresAt }
 *   DELETE /api/projects/:projectId/protected-root/unlock               → 204 (lock now)
 *
 * The evidence (password, passkey answer or SSO grant) is only ever placed in
 * the POST body. SSO-linked members leave for the IdP: only the project id and
 * the in-app path to return to cross the round trip in sessionStorage; the
 * one-time grant is handed from the return page to the file panel in memory.
 */

import { authenticatedFetch } from '../../../utils/api';
import {
  API_KEY_STEP_UP_PENDING_KEY,
  CONNECTOR_STEP_UP_PENDING_KEY,
  PROTECTED_ROOT_STEP_UP_PENDING_KEY,
} from '../../auth/connectorStepUpMarker';
import { readStepUpRefusal, type StepUpRefusal } from '../../settings/view/tabs/api-settings/apiKeyStepUp';
import {
  pendingStepUpAt,
  sessionStore,
  startOidcStepUp,
  type ConnectorStepUpEvidence,
  type OidcStepUpStart,
  type StartDeps,
} from '../../settings/view/tabs/connectorStepUpClient';

export { PROTECTED_ROOT_STEP_UP_PENDING_KEY };

export const PROTECTED_ROOT_AUDIENCE = 'protected_root_browse';
const FAILED = 'protected_root_unlock_failed';
const MAX_RETURN_PATH = 2048;

export type ProtectedRootUnlockResult = { ok: true; expiresAt: number } | StepUpRefusal;

const unlockPath = (projectId: string) =>
  `/api/projects/${encodeURIComponent(projectId)}/protected-root/unlock`;

/**
 * Asks to unlock `projectId`, with `stepUp` when given. Without evidence the
 * server answers `step_up_required` (or `sso_step_up_required`) with the
 * methods to offer. Never logs or keeps the evidence.
 */
export async function requestProtectedRootUnlock(
  projectId: string,
  stepUp?: ConnectorStepUpEvidence,
): Promise<ProtectedRootUnlockResult> {
  try {
    const response = await authenticatedFetch(unlockPath(projectId), {
      method: 'POST', body: JSON.stringify(stepUp ? { stepUp } : {}),
    });
    if (!response.ok) return await readStepUpRefusal(response, FAILED);
    const body = await response.json().catch(() => null) as { expiresAt?: unknown } | null;
    const expiresAt = typeof body?.expiresAt === 'string' ? Date.parse(body.expiresAt) : NaN;
    return Number.isFinite(expiresAt) ? { ok: true, expiresAt } : { ok: false, code: FAILED };
  } catch {
    return { ok: false, code: 'network' };
  }
}

/** Ends the unlock now; true when the server confirmed it. */
export async function lockProtectedRoot(projectId: string): Promise<boolean> {
  try {
    const response = await authenticatedFetch(unlockPath(projectId), { method: 'DELETE' });
    return response.ok;
  } catch {
    return false;
  }
}

/** An in-app path only: a leading single slash, no scheme-relative or backslash tricks. */
const safeReturnPath = (raw: unknown): string =>
  (typeof raw === 'string' && raw.length <= MAX_RETURN_PATH && /^\/(?![/\\])/u.test(raw) && !raw.includes('\\')
    ? raw
    : '/');

/** Leaves for the IdP to confirm the unlock of `projectId`; this page is reopened on return. */
export function startProtectedRootOidcStepUp(projectId: string, deps: StartDeps = {}): Promise<OidcStepUpStart> {
  const returnPath = safeReturnPath(`${window.location.pathname}${window.location.search}`);
  return startOidcStepUp(
    { audience: PROTECTED_ROOT_AUDIENCE, pendingKey: PROTECTED_ROOT_STEP_UP_PENDING_KEY, pending: { projectId, returnPath } },
    deps,
  );
}

/** True when this tab's most recent SSO step-up (within ten minutes) was a protected-root unlock. */
export function protectedRootStepUpIsNewest(storage?: Storage | null, now = Date.now()): boolean {
  const ownAt = pendingStepUpAt(PROTECTED_ROOT_STEP_UP_PENDING_KEY, storage, now);
  if (ownAt === null) return false;
  return [CONNECTOR_STEP_UP_PENDING_KEY, API_KEY_STEP_UP_PENDING_KEY].every((key) => {
    const at = pendingStepUpAt(key, storage, now);
    return at === null || ownAt >= at;
  });
}

export type PendingProtectedRootUnlock = { projectId: string; returnPath: string };

/** Reads and clears the unlock to resume; `null` when absent, stale or malformed. */
export function takePendingProtectedRootUnlock(storage?: Storage | null, now = Date.now()): PendingProtectedRootUnlock | null {
  const store = sessionStore(storage);
  const fresh = pendingStepUpAt(PROTECTED_ROOT_STEP_UP_PENDING_KEY, storage, now) !== null;
  try {
    const raw = store?.getItem(PROTECTED_ROOT_STEP_UP_PENDING_KEY);
    store?.removeItem(PROTECTED_ROOT_STEP_UP_PENDING_KEY);
    if (!fresh || !raw) return null;
    const { projectId, returnPath } = JSON.parse(raw) as { projectId?: unknown; returnPath?: unknown };
    if (typeof projectId !== 'string' || !projectId || projectId.length > 200) return null;
    return { projectId, returnPath: safeReturnPath(returnPath) };
  } catch {
    return null;
  }
}

/** What the return page hands the file panel: the project and the grant, or the refusal. */
export type ProtectedRootStepUpReturn = { projectId: string } & ({ grant: string } | { errorCode: string });

// In memory only: the grant is single use and valid 60 s; it must never be
// written to storage. A reload before the panel reads it simply drops it.
let handedOff: ProtectedRootStepUpReturn | null = null;

export function handOffProtectedRootStepUpReturn(value: ProtectedRootStepUpReturn): void {
  handedOff = value;
}

/** Reads the hand-off once, and only for the project it was started for. */
export function consumeProtectedRootStepUpReturn(projectId: string): ProtectedRootStepUpReturn | null {
  if (handedOff?.projectId !== projectId) return null;
  const value = handedOff;
  handedOff = null;
  return value;
}

/** "HH:MM" in the UI language, always with Western digits (one numeral system per screen). */
export function formatUnlockTime(epochMs: number, language: string): string {
  return new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit', numberingSystem: 'latn' })
    .format(epochMs);
}

const UNLOCK_ERROR_CODES: ReadonlySet<string> = new Set([
  'protected_root_admin_only',
  'protected_root_unlock_unavailable',
  'protected_root_not_unlockable',
  'step_up_unavailable_for_account',
  'step_up_rate_limited',
  'protected_root_lock_failed',
  'network',
]);

/** The common.json key for an unlock/lock refusal; unknown codes read as generic. */
export function unlockErrorKey(code: string): string {
  return `fileTree.unlockErrors.${UNLOCK_ERROR_CODES.has(code) ? code : 'generic'}`;
}
