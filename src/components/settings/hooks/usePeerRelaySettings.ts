/**
 * T-2214 (ADR-219 ح-1): owner-only read/write of the USD cap for one turn woken
 * by a message from another session, at `/api/peer-relay/settings`.
 *
 * Mirrors `usePrestageSettings`: the component stays presentational, and
 * responses arriving after an identity switch or a newer request are dropped
 * through the same epoch + identity-barrier guard.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { PeerRelaySettings, PeerRelaySettingsUpdate } from '../../../../shared/peer-relay-settings.contract';
import { getIdentityBarrierSnapshot, subscribeIdentityBarrier } from '../../auth/accountIdentityBarrier';
import { authenticatedFetch } from '../../../utils/api';

export const PEER_RELAY_SETTINGS_URL = '/api/peer-relay/settings';

export type PeerRelayErrorCode = 'invalid' | 'rate_limited' | 'forbidden' | 'save_failed';

const identityKey = () => { const s = getIdentityBarrierSnapshot(); return `${s.version}:${s.phase}`; };
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Strict parse of the GET/PUT 200 body; anything malformed is treated as a failed read. */
export function parsePeerRelaySettings(body: unknown): PeerRelaySettings | null {
  if (typeof body !== 'object' || body === null) return null;
  const { turnBudgetUsd, defaultUsd, minUsd, maxUsd } = body as Record<string, unknown>;
  if (!isNum(turnBudgetUsd) || !isNum(defaultUsd) || !isNum(minUsd) || !isNum(maxUsd)) return null;
  return { turnBudgetUsd, defaultUsd, minUsd, maxUsd };
}

/** Client-side mirror of the server bound: a finite number within the advertised range. */
export function isValidTurnBudget(value: number, settings: Pick<PeerRelaySettings, 'minUsd' | 'maxUsd'>): boolean {
  return Number.isFinite(value) && value >= settings.minUsd && value <= settings.maxUsd;
}

async function readErrorCode(response: Response): Promise<PeerRelayErrorCode> {
  if (response.status === 403) return 'forbidden';
  if (response.status === 429) return 'rate_limited';
  const body = await response.json().catch(() => null) as { code?: unknown } | null;
  return body?.code === 'INVALID_PEER_RELAY_SETTINGS' ? 'invalid' : 'save_failed';
}

/**
 * Loads the cap for the owner and exposes `save(turnBudgetUsd)`.
 * `status` is `loading` | `saving` | `idle` | `load_error`; `saveError` keeps the
 * last failed save's code until the next save starts.
 */
export function usePeerRelaySettings(isOwner: boolean) {
  const [settings, setSettings] = useState<PeerRelaySettings | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'saving' | 'load_error'>('idle');
  const [saveError, setSaveError] = useState<PeerRelayErrorCode | null>(null);
  const [savedAt, setSavedAt] = useState(0);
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
      const response = await authenticatedFetch(PEER_RELAY_SETTINGS_URL);
      if (!current(request, identity)) return;
      if (!response.ok) throw new Error('read_failed');
      const parsed = parsePeerRelaySettings(await response.json());
      if (!current(request, identity)) return;
      if (!parsed) throw new Error('invalid_settings');
      setSettings(parsed);
      setStatus('idle');
    } catch {
      if (current(request, identity)) setStatus('load_error');
    }
  }, [isOwner, current]);

  const save = useCallback(async (turnBudgetUsd: number) => {
    if (!isOwner || !settings) return;
    if (!isValidTurnBudget(turnBudgetUsd, settings)) { setSaveError('invalid'); return; }
    const request = ++epoch.current;
    const identity = identityKey();
    setStatus('saving');
    setSaveError(null);
    try {
      const update: PeerRelaySettingsUpdate = { turnBudgetUsd };
      const response = await authenticatedFetch(PEER_RELAY_SETTINGS_URL, {
        method: 'PUT',
        body: JSON.stringify(update),
      });
      if (!current(request, identity)) return;
      if (!response.ok) {
        const code = await readErrorCode(response);
        if (current(request, identity)) { setSaveError(code); setStatus('idle'); }
        return;
      }
      const parsed = parsePeerRelaySettings(await response.json());
      if (!current(request, identity)) return;
      if (!parsed) throw new Error('invalid_settings');
      setSettings(parsed);
      setSavedAt(Date.now());
      setStatus('idle');
    } catch {
      if (current(request, identity)) { setSaveError('save_failed'); setStatus('idle'); }
    }
  }, [isOwner, settings, current]);

  useEffect(() => {
    const reset = () => { epoch.current += 1; setSettings(null); setStatus('idle'); setSaveError(null); };
    if (!isOwner) { reset(); return; }
    void load();
    const unsubscribe = subscribeIdentityBarrier(() => {
      reset();
      if (getIdentityBarrierSnapshot().phase === 'stable') void load();
    });
    return () => { epoch.current += 1; unsubscribe(); };
  }, [isOwner, load]);

  return { settings, status, saveError, savedAt, save, reload: load };
}
