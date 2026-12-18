import { useEffect, useState } from 'react';

import { api } from '../../../utils/api';
import { parseClaudeCredentialOptions } from '../../credential-switch/claudeCredentialOptions';
import { resolveWindowLength } from '../../quick-settings-panel/providerQuotaHelpers';

import type { GrantProvider, ReceivedGrant } from './useCredentialGrants';

export type GrantQuota = { weekly?: number; session?: number; stale?: boolean };
type Quotas = Map<number, GrantQuota>;
const EMPTY: ReadonlyMap<number, GrantQuota> = new Map();

function claudeQuotas(payload: unknown): Quotas {
  const quotas: Quotas = new Map();
  for (const { source, usage, availability } of parseClaudeCredentialOptions(payload).options) {
    if (source.kind !== 'grant' || !usage || availability === 'unknown') continue;
    quotas.set(source.ownerUserId, {
      weekly: usage.weeklyAllModels?.utilization,
      session: usage.session?.utilization,
      stale: availability === 'stale',
    });
  }
  return quotas;
}

function providerQuotas(payload: unknown): Quotas {
  const quotas: Quotas = new Map();
  if (!payload || typeof payload !== 'object' || !('options' in payload) || !Array.isArray(payload.options)) {
    return quotas;
  }
  for (const row of payload.options) {
    if (!Number.isSafeInteger(row?.ownerUserId) || row.ownerUserId <= 0 || !Array.isArray(row.windows)) continue;
    const quota: GrantQuota = {};
    for (const window of row.windows) {
      const letter = resolveWindowLength(window?.windowSeconds)?.letter;
      if (letter === 'W') quota.weekly = window.usedPercent;
      if (letter === 'C') quota.session = window.usedPercent;
    }
    quotas.set(row.ownerUserId, quota);
  }
  return quotas;
}

async function fetchQuotas(provider: GrantProvider, signal: AbortSignal) {
  const response = provider === 'claude'
    ? await api.providers.claudeUsageOptions({ signal })
    : await api.providers.providerQuotaOptions(provider, { signal });
  if (!response.ok) return EMPTY;
  const payload: unknown = await response.json();
  return provider === 'claude' ? claudeQuotas(payload) : providerQuotas(payload);
}

/** One request per visible grant list. Never carry a result across users, providers or grants. */
export function useGrantQuotas(provider: GrantProvider | null, userId: number | string | undefined, received: ReceivedGrant[]) {
  const [snapshot, setSnapshot] = useState<{ key: string; quotas: ReadonlyMap<number, GrantQuota> }>();
  const key = JSON.stringify([userId, provider, received.map(g => [g.ownerUserId, g.createdAt])]);
  const enabled = Boolean(userId && received.length && (provider === 'claude' || provider === 'codex'));

  useEffect(() => {
    if (!enabled || !provider) return;
    const controller = new AbortController();
    const { signal } = controller;
    const save = (quotas: ReadonlyMap<number, GrantQuota>) => {
      if (!signal.aborted) setSnapshot({ key, quotas });
    };
    void fetchQuotas(provider, signal).then(save, () => save(EMPTY));
    return () => controller.abort();
  }, [enabled, key, provider]);

  return enabled && snapshot?.key === key ? snapshot.quotas : EMPTY;
}
