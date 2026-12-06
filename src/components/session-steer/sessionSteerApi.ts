import { authenticatedFetch } from '../../utils/api';
import type { SteerConsent, SteerConsentState, SteerPolicy } from '../../../shared/session-steer.contract';

const json = { 'Content-Type': 'application/json' };

/**
 * T-2125: every call reports what happened instead of collapsing a failure
 * into `null`, so the settings UI can tell the member why a save did not stick.
 * `status` 0 means the request never got an HTTP answer (network error).
 */
export type SteerApiResult<T> = { ok: boolean; status: number; data: T | null; code: string | null };

async function bodyOrNull(response: Response): Promise<any> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** The server error code: `{ error: { code } }` (AppError) or `{ code }` (rate limiter). */
function errorCode(body: any): string | null {
  const code = body?.error?.code ?? body?.code;
  return typeof code === 'string' && code ? code : null;
}

async function call<T>(url: string, init?: RequestInit): Promise<SteerApiResult<T>> {
  let response: Response;
  try {
    response = await authenticatedFetch(url, init);
  } catch {
    return { ok: false, status: 0, data: null, code: 'network_error' };
  }
  const body = await bodyOrNull(response);
  return response.ok
    ? { ok: true, status: response.status, data: body as T, code: null }
    : { ok: false, status: response.status, data: null, code: errorCode(body) };
}

export function getSteerPolicy(): Promise<SteerApiResult<SteerPolicy>> {
  return call<SteerPolicy>('/api/session-steer/policy');
}

export function putSteerPolicy(policy: SteerPolicy): Promise<SteerApiResult<SteerPolicy>> {
  return call<SteerPolicy>('/api/session-steer/policy', { method: 'PUT', headers: json, body: JSON.stringify(policy) });
}

export function getSteerConsent(): Promise<SteerApiResult<SteerConsentState>> {
  return call<SteerConsentState>('/api/session-steer/consent');
}

export function putSteerConsent(consent: SteerConsent): Promise<SteerApiResult<SteerConsentState>> {
  return call<SteerConsentState>('/api/session-steer/consent', {
    method: 'PUT', headers: json, body: JSON.stringify(consent),
  });
}
