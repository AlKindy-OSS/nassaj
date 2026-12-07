import { useSyncExternalStore } from 'react';

export type LightHistoryCapability = Readonly<{
  resolved: boolean;
  enabled: boolean;
}>;
/**
 * `notifications` (ADR-238 §4): mention notifications; only with `enabled` and `notifications: 1`.
 * `chatMentions` (ADR-239): people in the main composer's `@` list; only with `notifications` too.
 * `chatNotes` (ADR-243): person notes (strip, notes route, timeline); only with `enabled` and `chatNotes: 1`.
 */
export type InternalSessionChatCapability = Readonly<{
  resolved: boolean; enabled: boolean; notifications: boolean; chatMentions: boolean; chatNotes: boolean;
}>;

// Existing hook tests mount the chat without the application shell that owns
// `/health`; keep those isolated harnesses on the legacy path. Production waits
// for the real shared health receipt before choosing a payload.
let lightHistory: LightHistoryCapability = {
  resolved: import.meta.env.MODE === 'test',
  enabled: false,
};
let internalSessionChat: InternalSessionChatCapability = {
  resolved: import.meta.env.MODE === 'test', enabled: false, notifications: false, chatMentions: false, chatNotes: false,
};
const listeners = new Set<() => void>();
const SERVER_SNAPSHOT: InternalSessionChatCapability = {
  resolved: true, enabled: false, notifications: false, chatMentions: false, chatNotes: false,
};

function emit(next: LightHistoryCapability) {
  if (next.resolved === lightHistory.resolved && next.enabled === lightHistory.enabled) return;
  lightHistory = next;
  listeners.forEach((listener) => listener());
}

/** Publish the capability from the application's existing `/health` read. */
export function publishServerCapabilities(health: unknown): void {
  const candidate = (health as { capabilities?: { lightHistory?: unknown } } | null)
    ?.capabilities?.lightHistory as Record<string, unknown> | undefined;
  emit({
    resolved: true,
    enabled: candidate?.supported === true && candidate.enabled === true && candidate.schema === 1,
  });
  const internal = (health as { capabilities?: { internalSessionChat?: unknown } } | null)
    ?.capabilities?.internalSessionChat as Record<string, unknown> | undefined;
  const enabled = internal?.supported === true && internal?.enabled === true && internal?.schema === 1;
  const notifications = enabled && internal?.notifications === 1;
  const next = {
    resolved: true, enabled, notifications,
    chatMentions: notifications && internal?.chatMentions === 1,
    chatNotes: enabled && internal?.chatNotes === 1,
  };
  if (next.resolved !== internalSessionChat.resolved || next.enabled !== internalSessionChat.enabled
    || next.notifications !== internalSessionChat.notifications
    || next.chatMentions !== internalSessionChat.chatMentions
    || next.chatNotes !== internalSessionChat.chatNotes) {
    internalSessionChat = next;
    listeners.forEach((listener) => listener());
  }
}

/** Resolve an unavailable first health read to the legacy/full path. */
export function resolveServerCapabilitiesUnavailable(): void {
  if (!lightHistory.resolved) emit({ resolved: true, enabled: false });
  if (!internalSessionChat.resolved) {
    internalSessionChat = { resolved: true, enabled: false, notifications: false, chatMentions: false, chatNotes: false };
    listeners.forEach((listener) => listener());
  }
}

/** The current capability outside React (tests, non-hook callers). */
export function getInternalSessionChatCapability(): InternalSessionChatCapability {
  return internalSessionChat;
}

export function useInternalSessionChatCapability(): InternalSessionChatCapability {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => internalSessionChat,
    () => SERVER_SNAPSHOT,
  );
}

export function useLightHistoryCapability(): LightHistoryCapability {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => lightHistory,
    () => ({ resolved: true, enabled: false }),
  );
}

/** Test-only reset; production never needs to forget an advertised capability. */
export function resetServerCapabilitiesForTests(): void {
  lightHistory = { resolved: false, enabled: false };
  internalSessionChat = { resolved: false, enabled: false, notifications: false, chatMentions: false, chatNotes: false };
  listeners.forEach((listener) => listener());
}
