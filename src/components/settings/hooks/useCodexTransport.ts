/**
 * B-2038 stage 3: owner read/write of the Codex transport switch at
 * `/api/providers/codex/transport` (App Server by default, owner 2026-12-17).
 *
 * Mirrors `usePeerRelaySettings`: the component stays presentational, and
 * responses arriving after an identity switch or a newer request are dropped
 * through the same epoch + identity-barrier guard.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  CODEX_TRANSPORT_PATH,
  isCodexTransport,
  type CodexTransport,
  type CodexTransportResponse,
} from '../../../../shared/codex-transport.contract';
import { getIdentityBarrierSnapshot, subscribeIdentityBarrier } from '../../auth/accountIdentityBarrier';
import { authenticatedFetch } from '../../../utils/api';

export type CodexTransportErrorCode = 'forbidden' | 'rate_limited' | 'save_failed';

const identityKey = () => { const s = getIdentityBarrierSnapshot(); return `${s.version}:${s.phase}`; };

/** Strict parse of the GET/PUT 200 body; anything malformed is a failed read. */
export function parseCodexTransportResponse(body: unknown): CodexTransportResponse | null {
  if (typeof body !== 'object' || body === null) return null;
  const { transport, default: fallback, isDefault } = body as Record<string, unknown>;
  if (!isCodexTransport(transport) || !isCodexTransport(fallback) || typeof isDefault !== 'boolean') return null;
  return { transport, default: fallback, isDefault };
}

function errorCodeOf(status: number): CodexTransportErrorCode {
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate_limited';
  return 'save_failed';
}

/**
 * Loads the switch for the owner and exposes `save(transport)`.
 * `status` is `idle` | `loading` | `saving` | `load_error`; `saveError` keeps the
 * last failed save's code until the next save starts.
 */
export function useCodexTransport(isOwner: boolean) {
  const [setting, setSetting] = useState<CodexTransportResponse | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'saving' | 'load_error'>('idle');
  const [saveError, setSaveError] = useState<CodexTransportErrorCode | null>(null);
  const epoch = useRef(0);
  const current = useCallback((request: number, identity: string) => (
    request === epoch.current && identity === identityKey()
  ), []);

  const load = useCallback(async () => {
    if (!isOwner) return;
    const request = ++epoch.current;
    const identity = identityKey();
    setStatus('loading');
    try {
      const response = await authenticatedFetch(CODEX_TRANSPORT_PATH);
      if (!current(request, identity)) return;
      const parsed = response.ok ? parseCodexTransportResponse(await response.json()) : null;
      if (!current(request, identity)) return;
      if (!parsed) throw new Error('read_failed');
      setSetting(parsed);
      setStatus('idle');
    } catch {
      if (current(request, identity)) setStatus('load_error');
    }
  }, [isOwner, current]);

  const save = useCallback(async (transport: CodexTransport) => {
    if (!isOwner) return;
    const request = ++epoch.current;
    const identity = identityKey();
    setStatus('saving');
    setSaveError(null);
    try {
      const response = await authenticatedFetch(CODEX_TRANSPORT_PATH, { method: 'PUT', body: JSON.stringify({ transport }) });
      if (!current(request, identity)) return;
      const parsed = response.ok ? parseCodexTransportResponse(await response.json()) : null;
      if (!current(request, identity)) return;
      if (!parsed) { setSaveError(errorCodeOf(response.status)); setStatus('idle'); return; }
      setSetting(parsed);
      setStatus('idle');
    } catch {
      if (current(request, identity)) { setSaveError('save_failed'); setStatus('idle'); }
    }
  }, [isOwner, current]);

  useEffect(() => {
    const reset = () => { epoch.current += 1; setSetting(null); setStatus('idle'); setSaveError(null); };
    if (!isOwner) { reset(); return; }
    void load();
    const unsubscribe = subscribeIdentityBarrier(() => {
      reset();
      if (getIdentityBarrierSnapshot().phase === 'stable') void load();
    });
    return () => { epoch.current += 1; unsubscribe(); };
  }, [isOwner, load]);

  return { setting, status, saveError, save, reload: load };
}
