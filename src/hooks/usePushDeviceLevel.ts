import { useCallback, useEffect, useState } from 'react';

import { authenticatedFetch } from '../utils/api';

/** Which pushes this device receives (T-2202); mirrors the server's PUSH_EVENT_LEVELS. */
export const PUSH_DEVICE_LEVELS = ['all', 'important', 'none'] as const;
export type PushDeviceLevel = (typeof PUSH_DEVICE_LEVELS)[number];

const isLevel = (value: unknown): value is PushDeviceLevel =>
  typeof value === 'string' && (PUSH_DEVICE_LEVELS as readonly string[]).includes(value);

/** The push endpoint of this browser, or null when it has none. */
async function currentEndpoint(): Promise<string | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  return subscription?.endpoint ?? null;
}

async function readLevel(endpoint: string): Promise<PushDeviceLevel | null> {
  const response = await authenticatedFetch('/api/settings/push/device-level/lookup', {
    method: 'POST',
    body: JSON.stringify({ endpoint }),
  });
  if (!response.ok) return null;
  const { level } = await response.json();
  return isLevel(level) ? level : null;
}

/**
 * The event level of THIS device's push subscription. `level` is null while
 * unknown (not subscribed, still loading, or the server does not know it);
 * `setLevel` saves optimistically and reverts when the server refuses.
 */
export function usePushDeviceLevel(isSubscribed: boolean) {
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [level, setLevelState] = useState<PushDeviceLevel | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLevelState(null);
    if (!isSubscribed) return undefined;
    (async () => {
      const found = await currentEndpoint();
      if (cancelled || !found) return;
      setEndpoint(found);
      const stored = await readLevel(found);
      if (!cancelled) setLevelState(stored);
    })().catch(() => { /* level stays unknown; the row stays hidden */ });
    return () => { cancelled = true; };
  }, [isSubscribed]);

  const setLevel = useCallback(async (next: PushDeviceLevel) => {
    if (!endpoint || next === level) return;
    const previous = level;
    setLevelState(next);
    setIsSaving(true);
    try {
      const response = await authenticatedFetch('/api/settings/push/device-level', {
        method: 'PUT',
        body: JSON.stringify({ endpoint, level: next }),
      });
      if (!response.ok) setLevelState(previous);
    } catch {
      setLevelState(previous);
    } finally {
      setIsSaving(false);
    }
  }, [endpoint, level]);

  return { level, isSaving, setLevel };
}
