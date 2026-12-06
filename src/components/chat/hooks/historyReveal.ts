import type { MutableRefObject, RefObject } from 'react';

import { parseServerTime } from '../../internal-session-chat/serverTime';
import type { DeepLinkHistory, RevealResult } from '../../mention-notifications/useMentionDeepLink';
import type { ChatMessage } from '../types/types';

type HistoryView = {
  chatMessages: ChatMessage[];
  visibleMessageCount: number;
  hasMoreMessages: boolean;
  loadOlderMessages: (container: HTMLDivElement, manual?: boolean) => Promise<boolean>;
};

type Deps = {
  /** Refreshed on every render of useChatSessionState. */
  view: MutableRefObject<HistoryView>;
  epochRef: MutableRefObject<number>;
  loadingMoreRef: MutableRefObject<boolean>;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  showMore: (count: number) => void;
  pageSize: number;
};

const SETTLE_POLL_MS = 20;
const SETTLE_LIMIT_MS = 5000;

const timeOf = (message: ChatMessage): number | null => {
  const raw = (message as { timestamp?: string | number | Date }).timestamp;
  if (raw == null) return null;
  // Strings go through the one server-time parser, as team times do (UTC SQLite form).
  const ms = raw instanceof Date ? raw.getTime() : typeof raw === 'number' ? raw : parseServerTime(raw);
  return Number.isNaN(ms) ? null : ms;
};

async function waitFor(predicate: () => boolean): Promise<boolean> {
  const deadline = Date.now() + SETTLE_LIMIT_MS;
  while (!predicate()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
  }
  return true;
}

/**
 * ADR-238 §6 (M5): pages chat history backwards one step at a time, raising
 * the visible window only as far as is loaded — never `limit: null` and never
 * `setVisibleMessageCount(Infinity)`.
 */
export function createHistoryReveal(deps: Deps): DeepLinkHistory {
  const visible = () => {
    const { chatMessages, visibleMessageCount } = deps.view.current;
    return chatMessages.length <= visibleMessageCount ? chatMessages : chatMessages.slice(-visibleMessageCount);
  };
  return {
    epoch: () => deps.epochRef.current,
    firstVisibleMs: () => {
      for (const message of visible()) {
        const ms = timeOf(message);
        if (ms !== null) return ms;
      }
      return null;
    },
    olderHidden: () => {
      const { chatMessages, visibleMessageCount, hasMoreMessages } = deps.view.current;
      return hasMoreMessages || chatMessages.length > visibleMessageCount;
    },
    revealOlder: () => revealOlder(deps),
  };
}

/**
 * One step back. `busy` (qa M3) covers every refusal that is not the end of
 * history: a page already in flight, the error retry window, a render lag.
 */
async function revealOlder(deps: Deps): Promise<RevealResult> {
  const settled = (ok: boolean): RevealResult => (ok ? 'revealed' : 'busy');
  const { chatMessages, visibleMessageCount } = deps.view.current;
  if (chatMessages.length > visibleMessageCount) {
    deps.showMore(deps.pageSize);
    return settled(await waitFor(() => deps.view.current.visibleMessageCount > visibleMessageCount));
  }
  // A scroll-triggered page may be in flight; wait for it instead of failing.
  if (!await waitFor(() => !deps.loadingMoreRef.current)) return 'busy';
  if (!deps.view.current.hasMoreMessages) return 'exhausted';
  const container = deps.scrollContainerRef.current;
  if (!container) return 'busy';
  const loadedBefore = deps.view.current.chatMessages.length;
  if (!await deps.view.current.loadOlderMessages(container, true)) {
    return deps.view.current.hasMoreMessages ? 'busy' : 'exhausted';
  }
  return settled(await waitFor(() => deps.view.current.chatMessages.length > loadedBefore));
}
