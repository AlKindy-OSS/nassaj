/**
 * ADR-273 — the account a new chat of each harness would run on: the one picked for it on this
 * page, else the member's default. Empty while the feature is off or the answer is not in.
 */
import { useEffect, useMemo, useState } from 'react';

import { api } from '../../utils/api';
import { parseNamedCredentials, type NamedCredentialsOverview } from '../settings/hooks/namedCredentials';

import { onTurnEnded, pickedCredentialId } from './credentialTurns';

export type AccountsInUse = Partial<Record<string, { kind: 'subscription' | 'api_key' | null; isShared: boolean }>>;

export function accountsInUse(overview: NamedCredentialsOverview, pickedFor: (provider: string) => string | null): AccountsInUse {
  if (!overview.enabled) return {};
  const rows = [...overview.own.map((row) => ({ row, isShared: false })), ...overview.shared.map((row) => ({ row, isShared: true }))];
  const result: AccountsInUse = {};
  for (const provider of new Set(rows.map(({ row }) => row.requirementUnit))) {
    const picked = pickedFor(provider);
    const group = rows.filter(({ row }) => row.requirementUnit === provider);
    const used = group.find(({ row }) => row.id === picked) ?? group.find(({ row }) => row.inUse);
    if (used) result[provider] = { kind: used.row.kind, isShared: used.isShared };
  }
  return result;
}

const pickedFor = (provider: string) => pickedCredentialId({ sessionId: null, provider, engine: null });

export function useAccountsInUse(): AccountsInUse {
  const [overview, setOverview] = useState<NamedCredentialsOverview | null>(null);
  useEffect(() => {
    let current = true;
    const read = async () => {
      try {
        const response = await api.credentials.overview();
        const body = response.ok ? (await response.json()) as { data?: unknown } : null;
        if (current && body) setOverview(parseNamedCredentials(body.data));
      } catch { /* offline, or a server without the route: the rows keep their usual line */ }
    };
    void read();
    const stop = onTurnEnded((end) => { if (end.sessionId === null) void read(); });
    return () => { current = false; stop(); };
  }, []);
  const accounts = overview ? accountsInUse(overview, pickedFor) : {};
  // A pick is kept outside React; the content, not the object, says whether the rows change.
  const key = JSON.stringify(accounts);
  return useMemo(() => JSON.parse(key) as AccountsInUse, [key]);
}
