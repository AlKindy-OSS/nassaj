/**
 * Hook for the programmatic-access master switch (ADR-102 / T-1242).
 *
 * `POST /api/agent` is disabled by default; this reads and flips the app-wide
 * flag that opens it. The write is owner-only — `canManage` mirrors what the
 * server will accept so the control can render read-only instead of failing on
 * click, but the server's `requireRole('owner')` is what actually enforces it.
 */
import { useCallback, useEffect, useState } from 'react';

import { authenticatedFetch } from '../../../utils/api';

type ExternalApiState = {
  enabled: boolean;
  canManage: boolean;
};

type ExternalApiResponse = Partial<ExternalApiState> & { error?: string };

export function useExternalApiAccess() {
  const [loadFailed, setLoadFailed] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchState = useCallback(async () => {
    try {
      setLoading(true);
      const response = await authenticatedFetch('/api/settings/external-api');
      const payload = await response.json() as ExternalApiResponse;
      if (!response.ok || typeof payload?.enabled !== 'boolean' || typeof payload.canManage !== 'boolean') {
        throw new Error('Invalid access state');
      }
      setEnabled(payload.enabled);
      setCanManage(payload.canManage);
      setLoadFailed(false);
      setError(null);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  const setExternalApiEnabled = useCallback(async (next: boolean) => {
    setSaving(true);
    setError(null);
    try {
      const response = await authenticatedFetch('/api/settings/external-api', {
        method: 'PUT',
        body: JSON.stringify({ enabled: next }),
      });
      const payload = await response.json() as ExternalApiResponse;

      if (!response.ok && response.status < 500) {
        setError(payload.error || 'Failed to update programmatic access');
        return;
      }

      if (!response.ok || payload?.enabled !== next) {
        setLoadFailed(true);
        return;
      }
      setEnabled(payload.enabled);
    } catch {
      // The server may have applied a change before the response was lost.
      setLoadFailed(true);
    } finally {
      setSaving(false);
    }
  }, []);

  useEffect(() => {
    void fetchState();
  }, [fetchState]);

  return { loadFailed, retry: fetchState, enabled, canManage, loading, saving, error, setExternalApiEnabled };
}
