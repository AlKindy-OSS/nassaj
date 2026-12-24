/**
 * ADR-273 §3.8 — usage surfaces outside the chat (header, collapsed rail, quick settings) describe
 * the credential the open chat runs on, not the member's default. The chat publishes it here.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import { api } from '../../utils/api';
import type { ClaudeUsage, ClaudeUsageState } from '../quick-settings-panel/claudeUsageTypes';
import { useClaudeUsageShared, type UseClaudeUsageSharedResult } from '../quick-settings-panel/hooks/useClaudeUsageShared';

import { onTurnEnded } from './credentialTurns';

export const CLAUDE_API_KEY_NO_USAGE = 'CLAUDE_API_KEY_NO_USAGE';
const REFRESH_MS = 180_000;

type ChatCredential = { provider: string; credentialId: string };
let chatCredential: ChatCredential | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = () => chatCredential;

/** Published by the open chat; null when it follows the member's default or shows no credentials. */
export function publishChatCredential(next: ChatCredential | null): void {
  if (chatCredential?.credentialId === next?.credentialId && chatCredential?.provider === next?.provider) return;
  chatCredential = next;
  listeners.forEach((listener) => listener());
}

/** The credential whose usage to read for `provider`, or null for the member's default. */
export function useChatCredentialId(provider: string | null | undefined): string | null {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  return current && current.provider === provider ? current.credentialId : null;
}

type OneCredential = {
  usage?: Omit<ClaudeUsage, 'source' | 'stale'> | null; availability?: string; code?: string | null; source?: ClaudeUsage['source'];
};

async function readClaudeUsage(credentialId: string): Promise<ClaudeUsageState> {
  const response = await api.providers.claudeUsage({ credentialId });
  const body = (await response.json()) as OneCredential;
  if (!response.ok || !body.usage) return { status: 'error', code: body.code ?? null };
  return { status: 'success', data: { ...body.usage, source: body.source, stale: body.availability === 'stale' } };
}

/** `useClaudeUsageShared` for the credential the open chat runs on. */
export function useChatClaudeUsage(enabled: boolean, userId?: string | number | null): UseClaudeUsageSharedResult {
  const credentialId = useChatCredentialId('claude');
  const shared = useClaudeUsageShared(enabled && credentialId === null, userId);
  const [loaded, setLoaded] = useState<{ credentialId: string; state: ClaudeUsageState } | null>(null);

  const refetch = useCallback(() => {
    if (!credentialId) return;
    void readClaudeUsage(credentialId)
      .catch((): ClaudeUsageState => ({ status: 'error', code: null }))
      .then((state) => { if (snapshot()?.credentialId === credentialId) setLoaded({ credentialId, state }); });
  }, [credentialId]);

  useEffect(() => {
    if (!enabled || !credentialId) return undefined;
    refetch();
    const timer = window.setInterval(refetch, REFRESH_MS);
    const stopFollowing = onTurnEnded(refetch);
    return () => { window.clearInterval(timer); stopFollowing(); };
  }, [enabled, credentialId, refetch]);

  if (!credentialId) return shared;
  const state: ClaudeUsageState = enabled && loaded?.credentialId === credentialId ? loaded.state : { status: enabled ? 'loading' : 'idle' };
  return { ...state, refetch };
}
