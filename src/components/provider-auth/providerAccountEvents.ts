/**
 * B-2133 — "the member now runs on another account of this provider".
 *
 * Said after the server saved the change, by whichever screen made it. Every open chat of this
 * browser hears it: this tab through a window event, the other tabs through a broadcast.
 */
import type { LLMProvider } from '../../types/app';

export const PROVIDER_ACCOUNT_CHANGED_EVENT = 'nassaj:provider-account-changed';

export type ProviderAccountChange = {
  provider: LLMProvider;
  /** The server has not been told by itself: its cached list must be read past. */
  bypassCache: boolean;
};

/** Credential units named otherwise than the provider whose models they decide. */
const PROVIDER_OF_UNIT: Readonly<Record<string, LLMProvider>> = { gemini: 'antigravity', agy: 'antigravity' };

/** This tab, in a broadcast: its own window event already told its chats. */
const TAB = Math.random().toString(36).slice(2);

const openChannel = (): BroadcastChannel | null =>
  (typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(PROVIDER_ACCOUNT_CHANGED_EVENT));

/** @param unit a provider id, or the credential unit that decides its models. */
export function announceProviderAccountChanged(unit: string, { bypassCache = false } = {}): void {
  const detail: ProviderAccountChange = { provider: PROVIDER_OF_UNIT[unit] ?? (unit as LLMProvider), bypassCache };
  window.dispatchEvent(new CustomEvent(PROVIDER_ACCOUNT_CHANGED_EVENT, { detail }));
  const channel = openChannel();
  channel?.postMessage({ ...detail, from: TAB });
  channel?.close();
}

/** @returns the function that stops listening. */
export function onProviderAccountChanged(listener: (change: ProviderAccountChange) => void): () => void {
  const onEvent = (event: Event) => listener((event as CustomEvent<ProviderAccountChange>).detail);
  window.addEventListener(PROVIDER_ACCOUNT_CHANGED_EVENT, onEvent);
  const channel = openChannel();
  if (channel) {
    channel.onmessage = ({ data }: MessageEvent<ProviderAccountChange & { from: string }>) => {
      if (data.from !== TAB) listener({ provider: data.provider, bypassCache: data.bypassCache });
    };
  }
  return () => {
    window.removeEventListener(PROVIDER_ACCOUNT_CHANGED_EVENT, onEvent);
    channel?.close();
  };
}
