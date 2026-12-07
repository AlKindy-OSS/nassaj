import { useEffect, useMemo, useState } from 'react';

import { authenticatedFetch } from '../../utils/api';

import { leadingHandles, noteAddressees } from './leadingHandles';

const LOOKUP_DEBOUNCE_MS = 150;

/** Lower-cased usernames the session's `@` list returns for `handle` (ADR-239 §1 route, no new one). */
async function lookUp(sessionId: string, handle: string, signal: AbortSignal): Promise<string[]> {
  try {
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/mentionable?q=${encodeURIComponent(handle)}`;
    const response = await authenticatedFetch(url, { signal });
    if (!response.ok) return [];
    const payload = await response.json() as { items?: Array<{ username?: unknown }> };
    return (Array.isArray(payload?.items) ? payload.items : [])
      .map((item) => (typeof item?.username === 'string' ? item.username.toLowerCase() : ''))
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * ADR-243 §1 "Before send": the addressees when every leading `@handle` of the
 * draft is in the session's mentionable list, else null. Lookups are cached per
 * session; the server still classifies every send.
 */
export function useNoteAddressees(draft: string, sessionId: string | null, enabled: boolean): string[] | null {
  const [known, setKnown] = useState<{ sessionId: string | null; names: ReadonlySet<string>; asked: ReadonlySet<string> }>(
    () => ({ sessionId, names: new Set(), asked: new Set() }),
  );
  const scoped = known.sessionId === sessionId ? known : { sessionId, names: new Set<string>(), asked: new Set<string>() };
  const handles = enabled && sessionId ? leadingHandles(draft) : [];
  const missing = handles.map((handle) => handle.toLowerCase()).filter((handle) => !scoped.asked.has(handle));
  const missingKey = missing.join(' ');

  useEffect(() => {
    if (!sessionId || !missingKey) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const wanted = missingKey.split(' ');
      void Promise.all(wanted.map((handle) => lookUp(sessionId, handle, controller.signal))).then((found) => {
        if (controller.signal.aborted) return;
        setKnown((previous) => {
          const base = previous.sessionId === sessionId ? previous : { sessionId, names: new Set<string>(), asked: new Set<string>() };
          return { sessionId, names: new Set([...base.names, ...found.flat()]), asked: new Set([...base.asked, ...wanted]) };
        });
      });
    }, LOOKUP_DEBOUNCE_MS);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [sessionId, missingKey]);

  return useMemo(
    () => (handles.length > 0 ? noteAddressees(draft, scoped.names) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handles derive from draft/enabled/sessionId.
    [draft, scoped.names, enabled, sessionId],
  );
}
