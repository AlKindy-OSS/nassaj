import { useEffect, useSyncExternalStore } from 'react';

import {
  getPreferencesHydratedSnapshot, getServerPreferencesSnapshot, subscribePreferencesHydrated,
} from '../../preferences/preferencesSync';
import { authenticatedFetch } from '../../utils/api';

/**
 * Tells the account which time zone this browser is in, so "tomorrow at 9" means the
 * member's morning (ADR-281 §2). A direct write, once hydration settled: an earlier one
 * would make a new account look configured and skip the one-time seed of local settings.
 */
export function useTimeZonePreference() {
  const hydrated = useSyncExternalStore(subscribePreferencesHydrated, getPreferencesHydratedSnapshot);
  useEffect(() => {
    const stored = hydrated ? getServerPreferencesSnapshot() : null;
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!stored || !timeZone || stored.timeZone === timeZone) return;
    void authenticatedFetch('/api/settings/ui-preferences', {
      method: 'PUT', body: JSON.stringify({ timeZone }),
    }).catch(() => undefined);
  }, [hydrated]);
}
