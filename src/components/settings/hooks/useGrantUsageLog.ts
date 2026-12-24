import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '../../../utils/api';

/** One grantee's use of the caller's grant: counts and a date, never content. */
export type GrantUsageEntry = {
  granteeUserId: number;
  granteeUsername: string;
  sessions: number;
  lastUsedAt: string | null;
};

const PAGE = 20;

function readItems(value: unknown): GrantUsageEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row) => {
    const r = row as Partial<GrantUsageEntry> | null;
    if (!r || typeof r.granteeUserId !== 'number' || typeof r.granteeUsername !== 'string') return [];
    return [{
      granteeUserId: r.granteeUserId,
      granteeUsername: r.granteeUsername,
      sessions: typeof r.sessions === 'number' ? r.sessions : 0,
      lastUsedAt: typeof r.lastUsedAt === 'string' ? r.lastUsedAt : null,
    }];
  });
}

/**
 * T-2159: who used the caller's grant of one provider (GET
 * /api/credential-grants/:provider/usage-log), one page at a time. Grantor-facing
 * and self-scoped on the server; with `credentialId`, the log of that one named
 * credential (GET /api/credentials/:id/usage-log, ADR-273); `loadMore` appends the next page.
 */
export function useGrantUsageLog(provider: string | null, enabled: boolean, credentialId?: string) {
  const [items, setItems] = useState<GrantUsageEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const requestRef = useRef(0);

  const load = useCallback(async (offset: number) => {
    if (!provider) return;
    const id = ++requestRef.current;
    setLoading(true);
    setError(false);
    try {
      const page = { limit: PAGE, offset };
      const res = credentialId
        ? await api.credentials.usageLog(credentialId, page)
        : await api.credentialGrants.usageLog(provider, page);
      if (id !== requestRef.current) return;
      if (!res.ok) { setError(true); return; }
      const payload = (await res.json()) as { data?: { items?: unknown; total?: unknown } };
      if (id !== requestRef.current) return;
      const rows = readItems(payload?.data?.items);
      setItems((prev) => (offset === 0 ? rows : [...prev, ...rows]));
      setTotal(typeof payload?.data?.total === 'number' ? payload.data.total : rows.length);
    } catch {
      if (id === requestRef.current) setError(true);
    } finally {
      if (id === requestRef.current) setLoading(false);
    }
  }, [provider, credentialId]);

  useEffect(() => {
    if (enabled) void load(0);
  }, [enabled, load]);

  const loadMore = useCallback(() => load(items.length), [load, items.length]);

  return { items, total, loading, error, loadMore };
}
