import { useCallback, useEffect, useRef, useState } from 'react';

import { authenticatedFetch } from '../../../utils/api';

export type LocalModel = { id: string; name?: string; contextWindow?: number; maxOutput?: number };
export type LocalRuntime = 'ollama' | 'lmstudio' | 'llamacpp' | 'vllm' | 'other';
export const LOCAL_RUNTIMES = { ollama: 'Ollama', lmstudio: 'LM Studio', llamacpp: 'llama.cpp', vllm: 'vLLM', other: 'OpenAI-compatible' };
export type LocalServer = {
  id: string; providerId: string; name: string; baseUrl: string; runtime: LocalRuntime;
  models: LocalModel[]; hasApiKey: boolean; owned: boolean; ownerId: number;
  createdAt: string; updatedAt: string;
};
export type LocalServerInput = {
  name: string; baseUrl: string; runtime: LocalRuntime; models: LocalModel[];
  apiKey?: string; removeApiKey?: boolean;
};
/** ADR-227 / T-2107, T-2108: the coding agents with their own local switch. */
export const LOCAL_BODIES = ['claude', 'codex', 'dsh'] as const;
export type LocalBody = (typeof LOCAL_BODIES)[number];
export type LocalModelsFeature = {
  enabled: boolean; consentVersion: string | null; requiredConsentVersion: string; canManage: boolean;
  bodies: Record<LocalBody, boolean>;
};
type Overview = { servers: LocalServer[]; total: number; limit: number; offset: number; feature: LocalModelsFeature };
const ROOT = '/api/providers/local';

/** Reads authenticated local-model responses without displaying backend/network details. */
export async function requestLocalModels<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await authenticatedFetch(`${ROOT}${path}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  // B-1298 (qa-critic correction, commit 169dc8bfd): `authenticatedFetch` itself
  // intercepts a genuine 401 for session recovery/logout — branching on
  // `response.status === 401` here never sees a wrong-key failure (it was
  // already consumed) and can misfire on a real session expiry. The server
  // reports a wrong local-model API key as HTTP 422 with a structured body
  // (`{ success:false, error:{ code: 'LOCAL_MODELS_AUTH_FAILED' } }`), so parse
  // the body and branch on that code, not on the transport status.
  if (!response.ok) {
    if (response.status !== 401) {
      const result = await response.json().catch(() => null);
      if (result?.error?.code === 'LOCAL_MODELS_AUTH_FAILED') throw new Error('localModels.authFailed');
    }
    throw new Error('localModels.requestFailed');
  }
  const result = await response.json();
  if (result.success !== true || !result.data) throw new Error('localModels.requestFailed');
  return result.data as T;
}

/** Keeps the local server list current; saving never starts a connection probe. */
export function useLocalModels() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [offset, setOffset] = useState(0);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++generation.current;
    setLoading(true);
    try {
      const next = await requestLocalModels<Overview>(`/servers?limit=50&offset=${offset}`);
      if (current === generation.current) { setOverview(next); setError(''); }
    } catch { if (current === generation.current) setError('loadFailed'); }
    finally { if (current === generation.current) setLoading(false); }
  }, [offset]);
  useEffect(() => { void refresh(); return () => { generation.current += 1; }; }, [refresh]);
  const act = async (
    operation: () => Promise<unknown>, success: string, failure: string,
    authFailure?: string,
  ) => {
    setBusy(true); setError(''); setMessage('');
    try {
      await operation();
      await refresh();
      setMessage(success);
      window.dispatchEvent(new CustomEvent('local-models-changed'));
      return true;
    } catch (err) {
      // B-1298: propagate auth failures with a distinct i18n key so the user
      // sees a specific message ("wrong key") instead of a generic failure.
      const isAuthError = err instanceof Error && err.message === 'localModels.authFailed';
      setError(isAuthError && authFailure ? authFailure : failure);
      return false;
    } finally { setBusy(false); }
  };
  return { overview, loading, busy, message, error, offset, setOffset, refresh,
    save: (input: LocalServerInput, id?: string) => act(
      () => requestLocalModels(id ? `/servers/${encodeURIComponent(id)}` : '/servers',
        id ? 'PATCH' : 'POST', input), 'saved', 'saveFailed'),
    remove: (id: string) => act(
      () => requestLocalModels(`/servers/${encodeURIComponent(id)}`, 'DELETE'), 'removed', 'removeFailed'),
    connect: (id: string) => act(
      () => requestLocalModels(`/servers/${encodeURIComponent(id)}/catalog`, 'POST'),
      'connected', 'connectionFailed', 'authFailed'),
    setEnabled: (enabled: boolean) => act(
      () => requestLocalModels('/settings', 'PUT',
        { enabled, consentVersion: overview?.feature.requiredConsentVersion }),
      'settingsSaved', 'settingsFailed'),
    setBodyEnabled: (body: LocalBody, enabled: boolean) => act(
      () => requestLocalModels('/settings/body', 'PUT', { body, enabled }), 'settingsSaved', 'settingsFailed'),
  };
}
