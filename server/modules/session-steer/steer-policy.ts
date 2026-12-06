/**
 * Steering policy (T-1903 / ADR-190, amended by ADR-235 and ADR-237 D1): one
 * global app_config value (off | on) plus one per-member setting — consent
 * (ON unless the member opted out). Read fresh where they are used. Anything
 * unreadable resolves fail-closed: no steering.
 */

// Namespace import: the realtime tests mock the database barrel partially, and a
// named import of a member such a mock omits fails ESM linking (see chat-websocket.service.ts).
import * as databaseModule from '@/modules/database/index.js';

import type {
  SteerConsentState, SteerConsentUpdate, SteerPolicy, SteerPolicyMode,
} from '../../../shared/session-steer.contract.js';

const CONFIG_KEY = 'session_steer_policy';
const MODES: ReadonlySet<SteerPolicyMode> = new Set(['off', 'on']);
/** ADR-235's stored name for `on`; still read and accepted on write. */
const LEGACY_ON = 'per_user';
const DEFAULT_POLICY: SteerPolicy = { mode: 'on' };

function readMode(value: unknown): SteerPolicyMode | null {
  if (value === LEGACY_ON) return 'on';
  return MODES.has(value as SteerPolicyMode) ? value as SteerPolicyMode : null;
}

/** Missing → on; legacy per_user → on; present but corrupt → off. */
export function getSteerPolicy(): SteerPolicy {
  let raw: string | null | undefined;
  try {
    raw = databaseModule.appConfigDb.get(CONFIG_KEY);
  } catch {
    return { mode: 'off' };
  }
  if (!raw) return { ...DEFAULT_POLICY };
  try {
    const parsed = JSON.parse(raw) as { mode?: unknown } | null;
    return { mode: (parsed && readMode(parsed.mode)) || 'off' };
  } catch {
    return { mode: 'off' };
  }
}

/** Strictly validated owner/admin write (legacy `per_user` is stored as `on`); audited. */
export function setSteerPolicy(body: unknown, actorUserId: number | null):
  { ok: true; policy: SteerPolicy } | { ok: false; error: string } {
  const mode = body && typeof body === 'object' && !Array.isArray(body)
    && Object.keys(body).every(key => key === 'mode') ? readMode((body as { mode?: unknown }).mode) : null;
  if (!mode) return { ok: false, error: "mode must be 'off' or 'on'" };
  const policy: SteerPolicy = { mode };
  databaseModule.auditLogDb.recordStrict('session_steer_policy_updated', { userId: actorUserId, metadata: { mode: policy.mode } });
  databaseModule.appConfigDb.set(CONFIG_KEY, JSON.stringify(policy));
  return { ok: true, policy };
}

const FAILED_STATE: SteerConsentState = { allowSteerOnMyRuns: false, source: 'explicit' };

const validUser = (userId: number | null): userId is number => Number.isSafeInteger(userId) && (userId as number) > 0;

/**
 * The member's consent, read fresh. ON by default (T-2125); a bad id, a
 * database error or a corrupt value reads false.
 */
export function getSteerConsentState(userId: number | null): SteerConsentState {
  if (!validUser(userId)) return { ...FAILED_STATE };
  try {
    const consent = databaseModule.uiPreferencesDb.readSteerConsent(userId);
    return { allowSteerOnMyRuns: consent.value === true, source: consent.source === 'default' ? 'default' : 'explicit' };
  } catch {
    return { ...FAILED_STATE };
  }
}

/** Starter consent as a boolean; any failure reads as false. */
export function getSteerConsent(userId: number | null): boolean {
  return getSteerConsentState(userId).allowSteerOnMyRuns;
}

/** The PUT body: exactly `{ allowSteerOnMyRuns: boolean }`, or null. */
function readConsentUpdate(body: unknown): SteerConsentUpdate | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  const allow = (body as Record<string, unknown>).allowSteerOnMyRuns;
  return keys.length === 1 && typeof allow === 'boolean' ? { allowSteerOnMyRuns: allow } : null;
}

/**
 * Dedicated settings write: the body carries `allowSteerOnMyRuns`, a boolean
 * only. One audit record names the value written and the one it replaces
 * ('default' when never chosen).
 */
export function setSteerConsent(userId: number, body: unknown):
  { ok: true; state: SteerConsentState } | { ok: false; error: string } {
  const update = readConsentUpdate(body);
  if (!update) return { ok: false, error: 'allowSteerOnMyRuns must be a boolean' };
  const before = getSteerConsentState(userId);
  const previous = before.source === 'default' ? 'default' : before.allowSteerOnMyRuns;
  databaseModule.auditLogDb.recordStrict('session_steer_consent_updated', {
    userId, metadata: { allowSteerOnMyRuns: update.allowSteerOnMyRuns, previous },
  });
  databaseModule.uiPreferencesDb.setSteerConsent(userId, update.allowSteerOnMyRuns);
  return { ok: true, state: getSteerConsentState(userId) };
}

/**
 * Policy AND consent — the single predicate every injection must pass.
 * Consent governs OTHER members steering the starter's runs; when the sender
 * IS the starter (a self-steer) only the admin policy applies.
 */
export function isSteeringAllowedFor(starterUserId: number | null, senderUserId: number | null = null):
  { allowed: true } | { allowed: false; code: 'steer_disabled' | 'steer_not_consented' } {
  if (getSteerPolicy().mode === 'off') return { allowed: false, code: 'steer_disabled' };
  const selfSteer = Number.isSafeInteger(starterUserId) && (starterUserId as number) > 0
    && senderUserId === starterUserId;
  if (!selfSteer && !getSteerConsent(starterUserId)) return { allowed: false, code: 'steer_not_consented' };
  return { allowed: true };
}
