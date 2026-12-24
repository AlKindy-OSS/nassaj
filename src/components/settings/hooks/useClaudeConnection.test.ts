/** B-2133 — `refresh` answers whether the member is signed in, from the read it just made. */
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { useClaudeConnection } from './useClaudeConnection';

const claudeConnection = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/api', () => ({ api: { user: { claudeConnection } } }));

it.each([
  ['signed in', async () => ({ ok: true, json: async () => ({ connected: true }) }), true],
  ['not signed in', async () => ({ ok: true, json: async () => ({ connected: false }) }), false],
  ['a refused check', async () => ({ ok: false }), false],
  ['a check that never arrived', async () => { throw new Error('offline'); }, false],
])('refresh: %s', async (_, answer, expected) => {
  claudeConnection.mockImplementation(answer);
  const { result } = renderHook(() => useClaudeConnection(false));
  let signedIn: boolean | undefined;
  await act(async () => { signedIn = await result.current.refresh(); });
  expect(signedIn).toBe(expected);
});
