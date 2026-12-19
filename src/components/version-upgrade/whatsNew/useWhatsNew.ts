/**
 * useWhatsNew — show a version's curated highlights once per user.
 *
 * Keyed on the running version reported by `useVersionCheck`, so it fires for
 * every signed-in user after the node updates, not only for whoever pressed
 * the update button, and also right after an update job activates and the
 * version poll catches up.
 *
 * "Seen" is the localStorage key `WHATS_NEW_SEEN_KEY`, synced to the account as
 * its own top-level preference (`preferencesSync`), so no unrelated preference
 * write can reset it and a new device or browser does not show it again.
 * Rules:
 *  - Nothing shows until this tab has settled the account preferences
 *    (`getPreferencesHydratedSnapshot`), so a fresh device never flashes the
 *    popup before sync confirms it was already seen.
 *  - The marker only moves forward: "seen" is the newest of every record
 *    (browser key, account key, and the legacy `uiPreferences` field written by
 *    2.3.3.x clients), and a version at or below it counts as seen.
 *  - The account copy is read from the hydration payload itself, so a queued
 *    local write that kept the server value out of localStorage cannot make an
 *    already-seen version look unseen.
 *  - When the newest record is ahead of the account key (legacy field, or a
 *    dismissal whose sync was lost offline), it is pushed to the account.
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { useUiPreferences } from '../../../hooks/useUiPreferences';
import {
  getPreferencesHydratedSnapshot,
  getServerPreferencesSnapshot,
  onApplyServerPreference,
  queuePreferenceSync,
  subscribePreferencesHydrated,
} from '../../../preferences/preferencesSync';
import { compareVersions } from '../../../utils/versionCompare';

import { getReleaseWhatsNew } from './releaseWhatsNew';

/** Seen marker: per-browser value, mirrored to the account as a top-level key. */
export const WHATS_NEW_SEEN_KEY = 'nassaj:whatsNew:lastSeenVersion';

type VersionRecord = string | null | undefined;

function readLastSeen(): string | null {
  try {
    return window.localStorage.getItem(WHATS_NEW_SEEN_KEY);
  } catch {
    return null;
  }
}

/** Newest non-empty version among the records, or null when none exists. */
export function newestVersion(records: readonly VersionRecord[]): string | null {
  let newest: string | null = null;
  for (const record of records) {
    if (record && (!newest || compareVersions(record, newest) > 0)) newest = record;
  }
  return newest;
}

/**
 * Pure decision: which version's highlights to show now, or null for none.
 * `seenVersions` holds every record that may mark it seen; the running version
 * is seen when the newest record is at or above it.
 */
export function resolveWhatsNewVersion(
  currentVersion: string | null | undefined,
  seenVersions: readonly VersionRecord[],
  language: string,
): string | null {
  if (!currentVersion) return null;
  const seen = newestVersion(seenVersions);
  if (seen && compareVersions(seen, currentVersion) >= 0) return null;
  return getReleaseWhatsNew(currentVersion, language) ? currentVersion : null;
}

/** String field of an untyped record, or null. */
function stringField(record: unknown, key: string): string | null {
  if (!record || typeof record !== 'object') return null;
  const value = (record as Record<string, unknown>)[key];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : null;
}

/** Records the account holds: its own key and the legacy uiPreferences field. */
function accountRecords(): { own: string | null; legacy: string | null } {
  const server = getServerPreferencesSnapshot();
  return {
    own: stringField(server, WHATS_NEW_SEEN_KEY),
    legacy: stringField(server?.uiPreferences, 'whatsNewLastSeenVersion'),
  };
}

/** Raise the browser record to `version` (never lower it) and mirror it to the account. */
function recordSeen(version: string): void {
  try {
    const local = window.localStorage.getItem(WHATS_NEW_SEEN_KEY);
    if (!local || compareVersions(version, local) > 0) {
      window.localStorage.setItem(WHATS_NEW_SEEN_KEY, version);
    }
  } catch {
    return; // Storage unavailable (private mode, quota): nothing to mirror.
  }
  queuePreferenceSync(WHATS_NEW_SEEN_KEY);
}

/** The browser record, kept current when hydration or sign-out rewrites it. */
function useBrowserSeen(): [string | null, (value: string | null) => void] {
  const [browserSeen, setBrowserSeen] = useState<string | null>(readLastSeen);
  useEffect(() => onApplyServerPreference(WHATS_NEW_SEEN_KEY, setBrowserSeen), []);
  return [browserSeen, setBrowserSeen];
}

export function useWhatsNew(currentVersion: string | null | undefined, language: string): {
  version: string | null;
  items: readonly string[] | null;
  dismiss: () => void;
  /** The account preferences are loaded, so `version` is a decision, not a wait. */
  settled: boolean;
} {
  const hydrated = useSyncExternalStore(
    subscribePreferencesHydrated,
    getPreferencesHydratedSnapshot,
    getPreferencesHydratedSnapshot,
  );
  const legacyLocal = useUiPreferences().preferences.whatsNewLastSeenVersion || null;
  const [browserSeen, setBrowserSeen] = useBrowserSeen();
  const account = useMemo(() => (hydrated ? accountRecords() : null), [hydrated]);
  const seen = newestVersion([browserSeen, legacyLocal, account?.own, account?.legacy]);

  useEffect(() => {
    if (!hydrated || !seen) return;
    if (account?.own && compareVersions(account.own, seen) >= 0) return;
    recordSeen(seen);
    setBrowserSeen(readLastSeen());
  }, [hydrated, seen, account, setBrowserSeen]);

  const version = hydrated ? resolveWhatsNewVersion(currentVersion, [seen], language) : null;

  const dismiss = useCallback(() => {
    if (!version) return;
    recordSeen(version);
    setBrowserSeen(readLastSeen());
  }, [version, setBrowserSeen]);

  return { version, items: version ? getReleaseWhatsNew(version, language) : null, dismiss, settled: hydrated };
}
