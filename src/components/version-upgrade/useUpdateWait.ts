import { useEffect, useState } from 'react';

import { authenticatedFetch } from '../../utils/api';

import { normalizeUpdateJob, safeStatusPath } from './updateJobClient';
import { resolveUpdateWait, type UpdateWait } from './updateWait';

/** The sidebar's own /health cadence; the update dialog keeps its faster poll. */
const REFRESH_MS = 60_000;

/**
 * What the owner's prepared update waits for, or null (B-2284). Reads the job only while
 * `watching`, i.e. for an owner with a queued restart; the endpoints are owner-only. A tab in
 * the background asks nothing and refreshes when it is shown again. A failed read clears the
 * reason, so an outdated one never stays on screen.
 */
export function useUpdateWait(watching: boolean): UpdateWait | null {
  const [wait, setWait] = useState<UpdateWait | null>(null);

  useEffect(() => {
    if (!watching) return undefined;
    let latest = 0;
    let statusPath: string | null = null;

    const readWait = async (): Promise<UpdateWait | null> => {
      if (!statusPath) {
        const active: Response = await authenticatedFetch('/api/system/update/jobs/active');
        if (!active.ok) return null;
        statusPath = safeStatusPath((await active.json())?.job?.statusUrl);
        if (!statusPath) return null;
      }
      const response: Response = await authenticatedFetch(statusPath);
      return response.ok ? resolveUpdateWait(normalizeUpdateJob(await response.json(), statusPath)) : null;
    };

    const refresh = async () => {
      if (document.visibilityState === 'hidden') return;
      latest += 1;
      const mine = latest;
      const next = await readWait().catch(() => null);
      if (mine !== latest) return;
      // The job may have been replaced by one for a newer release: look it up again.
      if (!next) statusPath = null;
      setWait(next);
    };

    const onVisible = () => { void refresh(); };
    onVisible();
    const timer = setInterval(onVisible, REFRESH_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      latest = -1;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      setWait(null);
    };
  }, [watching]);

  return wait;
}
