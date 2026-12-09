/**
 * API-key step-up (ADR-240 D6, T-2144) — client transport and SSO round trip.
 *
 *   POST  /api/settings/api-keys              { keyName, stepUp? }
 *   PATCH /api/settings/api-keys/:id/toggle   { isActive: true, stepUp? }
 *
 * Creating a key and re-enabling a disabled one need fresh step-up evidence
 * in the same request body; disabling and deleting never do. A refusal names
 * the methods this member can present (`methods`). The evidence (password,
 * passkey answer or SSO grant) is only ever placed in that request body.
 *
 * SSO-linked members leave for the IdP. Only the action to resume (the key
 * name, or the key id) crosses the round trip in sessionStorage; the one-time
 * grant is handed from the return page to the API-keys tab in memory.
 */

import { authenticatedFetch } from '../../../../../utils/api';
import { API_KEY_STEP_UP_PENDING_KEY, CONNECTOR_STEP_UP_PENDING_KEY } from '../../../../auth/connectorStepUpMarker';
import {
  pendingStepUpAt,
  retryAfter,
  sessionStore,
  startOidcStepUp,
  type ConnectorStepUpEvidence,
  type OidcStepUpStart,
  type StartDeps,
} from '../connectorStepUpClient';

import type { CreatedApiKey } from './types';

export type ApiKeyAction =
  | { kind: 'create'; keyName: string }
  | { kind: 'reEnable'; keyId: string };

export type ApiKeyActionResult =
  | { ok: true; apiKey?: CreatedApiKey }
  | { ok: false; code: string; retryAfterSeconds?: number; methods?: readonly string[] };

export const API_KEYS_PATH = '/api/settings/api-keys';
export const API_KEYS_SETTINGS_PATH = '/?settings=api';

/** Refusals answered by asking for step-up evidence rather than showing an error. */
export const STEP_UP_PROMPT_CODES: ReadonlySet<string> = new Set(['step_up_required', 'sso_step_up_required']);

const METHODS: ReadonlySet<string> = new Set(['password', 'passkey', 'oidc_grant']);
const MAX_KEY_NAME = 200;
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/u;

const readMethods = (body: { methods?: unknown } | null): readonly string[] | undefined => {
  if (!Array.isArray(body?.methods)) return undefined;
  const methods = body.methods.filter((method): method is string => typeof method === 'string' && METHODS.has(method));
  return methods.length > 0 ? methods : undefined;
};

export type StepUpRefusal = Extract<ApiKeyActionResult, { ok: false }>;

/**
 * The refusal of a step-up-guarded answer: its code, Retry-After and the
 * methods on offer. `failedCode` names a code-less 4xx (shared with ADR-244).
 */
export async function readStepUpRefusal(response: Response, failedCode = 'api_key_failed'): Promise<StepUpRefusal> {
  const seconds = retryAfter(response);
  type RefusalBody = { code?: unknown; methods?: unknown } | null;
  const body = await response.json().catch(() => null) as RefusalBody;
  const fallback = response.status >= 500 ? 'step_up_unavailable' : failedCode;
  const code = typeof body?.code === 'string' && body.code ? body.code : fallback;
  const methods = readMethods(body);
  return { ok: false, code, ...(seconds ? { retryAfterSeconds: seconds } : {}), ...(methods ? { methods } : {}) };
}

/**
 * Runs `action`, with `stepUp` when given. Without evidence the server
 * answers `step_up_required` (or `sso_step_up_required`) with the methods to
 * offer. Never logs or keeps the evidence.
 */
export async function runApiKeyAction(
  action: ApiKeyAction,
  stepUp?: ConnectorStepUpEvidence,
): Promise<ApiKeyActionResult> {
  const evidence = stepUp ? { stepUp } : {};
  const request = action.kind === 'create'
    ? { url: API_KEYS_PATH, method: 'POST', body: { keyName: action.keyName, ...evidence } }
    : { url: `${API_KEYS_PATH}/${encodeURIComponent(action.keyId)}/toggle`, method: 'PATCH', body: { isActive: true, ...evidence } };
  try {
    const response = await authenticatedFetch(request.url, {
      method: request.method, body: JSON.stringify(request.body),
    });
    if (!response.ok) return await readStepUpRefusal(response);
    const payload = await response.json().catch(() => null) as { apiKey?: CreatedApiKey } | null;
    return payload?.apiKey ? { ok: true, apiKey: payload.apiKey } : { ok: true };
  } catch {
    return { ok: false, code: 'network' };
  }
}

/** Disabling never needs step-up (ADR-240 D6); unchanged from before T-2144. */
export function disableApiKey(keyId: string): Promise<Response> {
  return authenticatedFetch(`${API_KEYS_PATH}/${encodeURIComponent(keyId)}/toggle`, {
    method: 'PATCH', body: JSON.stringify({ isActive: false }),
  });
}

/** Leaves for the IdP to confirm `action`; it is resumed on this tab's return. */
export function startApiKeyOidcStepUp(action: ApiKeyAction, deps: StartDeps = {}): Promise<OidcStepUpStart> {
  return startOidcStepUp({ audience: 'api_key_mint', pendingKey: API_KEY_STEP_UP_PENDING_KEY, pending: { action } }, deps);
}

const parseAction = (raw: unknown): ApiKeyAction | null => {
  if (!raw || typeof raw !== 'object') return null;
  const { kind, keyName, keyId } = raw as Record<string, unknown>;
  if (kind === 'create' && typeof keyName === 'string' && keyName.trim() && keyName.length <= MAX_KEY_NAME) {
    return { kind, keyName };
  }
  const id = typeof keyId === 'number' ? String(keyId) : keyId;
  return kind === 'reEnable' && typeof id === 'string' && SAFE_ID.test(id) ? { kind, keyId: id } : null;
};

/**
 * True when the most recent SSO step-up this tab started (within ten
 * minutes) was for an API key, not a connector.
 */
export function apiKeyStepUpIsNewest(storage?: Storage | null, now = Date.now()): boolean {
  const apiKeyAt = pendingStepUpAt(API_KEY_STEP_UP_PENDING_KEY, storage, now);
  if (apiKeyAt === null) return false;
  const connectorAt = pendingStepUpAt(CONNECTOR_STEP_UP_PENDING_KEY, storage, now);
  return connectorAt === null || apiKeyAt >= connectorAt;
}

/** Reads and clears the API-key action to resume; `null` when absent, stale or malformed. */
export function takePendingApiKeyAction(storage?: Storage | null, now = Date.now()): ApiKeyAction | null {
  const store = sessionStore(storage);
  const fresh = pendingStepUpAt(API_KEY_STEP_UP_PENDING_KEY, storage, now) !== null;
  try {
    const raw = store?.getItem(API_KEY_STEP_UP_PENDING_KEY);
    store?.removeItem(API_KEY_STEP_UP_PENDING_KEY);
    return fresh && raw ? parseAction((JSON.parse(raw) as { action?: unknown }).action) : null;
  } catch {
    return null;
  }
}

/** What the return page hands the API-keys tab: the action and the grant, or the refusal. */
export type ApiKeyStepUpReturn = { action: ApiKeyAction } & ({ grant: string } | { errorCode: string });

// In memory only: the grant is single use and valid 60 s; it must never be
// written to storage. A reload before the tab reads it simply drops it.
let handedOff: ApiKeyStepUpReturn | null = null;

export function handOffApiKeyStepUpReturn(value: ApiKeyStepUpReturn): void {
  handedOff = value;
}

/** Reads the hand-off once. */
export function consumeApiKeyStepUpReturn(): ApiKeyStepUpReturn | null {
  const value = handedOff;
  handedOff = null;
  return value;
}
