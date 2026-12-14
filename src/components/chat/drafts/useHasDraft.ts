import { useSyncExternalStore } from 'react';

import { hasDraft, isDraftVolatile, subscribeDrafts } from './draftStore';

/** T-2206: true while the conversation holds an unsent composer draft. */
export function useHasDraft(sessionId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribeDrafts, () => (sessionId ? hasDraft(sessionId) : false));
}

/** T-2206: true while part of the conversation's draft attachments will not survive a reload. */
export function useDraftVolatile(draftKey: string | null): boolean {
  return useSyncExternalStore(subscribeDrafts, () => (draftKey ? isDraftVolatile(draftKey) : false));
}
