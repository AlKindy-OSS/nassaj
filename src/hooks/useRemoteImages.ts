import { useMemo, useSyncExternalStore } from 'react';

import { useAuth } from '../components/auth';
import { remoteImageUrl } from '../components/chat/utils/remoteImageUrl';

type Mode = 'off' | 'ask' | 'always';
type Policy = { mode: Mode; origins: readonly string[] };
const blocked: Policy = { mode: 'off', origins: [] };
const failedWrites = new Set<string>();
const changed = 'nassaj:remote-images';

function isOrigin(value: unknown): value is string {
  return typeof value === 'string' && remoteImageUrl(value)?.origin === value;
}

function parse(raw: string | null): Policy {
  if (!raw) return blocked;
  try {
    const { mode, origins } = JSON.parse(raw);
    if (!['off', 'ask', 'always'].includes(mode)) return blocked;
    if (!Array.isArray(origins) || !origins.every(isOrigin)) return blocked;
    return { mode, origins: [...new Set(origins)] };
  } catch {
    return blocked;
  }
}

function read(key: string) {
  if (!key || failedWrites.has(key)) return null;
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return null;
  }
}

function subscribe(update: () => void) {
  window.addEventListener(changed, update);
  window.addEventListener('storage', update);
  return () => {
    window.removeEventListener(changed, update);
    window.removeEventListener('storage', update);
  };
}

function save(key: string, value: Policy) {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
    failedWrites.delete(key);
  } catch {
    failedWrites.add(key);
    // On quota errors discard older grants, including in other tabs.
    try { localStorage.removeItem(key); } catch { /* Storage is inaccessible. */ }
  }
  window.dispatchEvent(new Event(changed));
}

/** Per-account policy shared by the security panel and both chat image paths. */
export function useRemoteImages() {
  const id = useAuth()?.user?.id;
  const accountKey = id != null && String(id).trim() ? 'nassaj:remote-images:v1:' + id : '';
  const raw = useSyncExternalStore(subscribe, () => read(accountKey), () => null);
  const policy = useMemo(() => parse(raw), [raw]);
  return {
    ...policy,
    accountKey,
    failed: raw === null,
    setMode(mode: Mode) {
      save(accountKey, { ...parse(read(accountKey)), mode });
    },
    allow(origin: string) {
      const current = parse(read(accountKey));
      if (current.mode !== 'ask' || !isOrigin(origin) || current.origins.includes(origin)) return;
      save(accountKey, { mode: 'ask', origins: [...current.origins, origin] });
    },
    revoke(origin: string) {
      const current = parse(read(accountKey));
      save(accountKey, { ...current, origins: current.origins.filter(site => site !== origin) });
    },
  };
}
