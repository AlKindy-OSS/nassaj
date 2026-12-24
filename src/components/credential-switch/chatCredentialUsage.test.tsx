/** ADR-273 §3.8 — usage outside the chat follows the credential the open chat runs on. RUNNER: vitest (jsdom). */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const claudeUsage = vi.hoisted(() => vi.fn());
vi.mock('../../utils/api', () => ({ api: { providers: { claudeUsage } }, authenticatedFetch: vi.fn() }));

import { publishChatCredential, useChatClaudeUsage } from './chatCredentialUsage';

const reply = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
afterEach(() => { act(() => publishChatCredential(null)); claudeUsage.mockReset(); });

it('reads the named credential, then the default again when the chat follows it', async () => {
  claudeUsage.mockImplementation(async (options?: { credentialId?: string }) => (options?.credentialId
    ? reply({ credentialId: options.credentialId, availability: 'fresh', source: { kind: 'own' }, usage: { session: { utilization: 7, resetsAt: null } } })
    : reply({ session: { utilization: 90, resetsAt: null } })));
  publishChatCredential({ provider: 'claude', credentialId: 'c2' });
  const { result } = renderHook(() => useChatClaudeUsage(true, 1));
  await waitFor(() => expect(result.current).toMatchObject({ status: 'success', data: { session: { utilization: 7 } } }));
  expect(claudeUsage.mock.calls).toEqual([[{ credentialId: 'c2' }]]);
  act(() => publishChatCredential(null));
  await waitFor(() => expect(result.current).toMatchObject({ status: 'success', data: { session: { utilization: 90 } } }));
});

it('an API key answers with its own code and never another credential\'s figures', async () => {
  claudeUsage.mockResolvedValue(reply({ credentialId: 'ckey', availability: 'unknown', code: 'CLAUDE_API_KEY_NO_USAGE', usage: null }));
  publishChatCredential({ provider: 'claude', credentialId: 'ckey' });
  const { result } = renderHook(() => useChatClaudeUsage(true, 1));
  await waitFor(() => expect(result.current).toMatchObject({ status: 'error', code: 'CLAUDE_API_KEY_NO_USAGE' }));
});
