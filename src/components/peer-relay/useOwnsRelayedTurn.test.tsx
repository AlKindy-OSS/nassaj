// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import { applyPeerMessage, parsePeerMessageView, resetPeerMessages } from './peerMessageStore';
import { useOwnsRelayedTurn } from './useOwnsRelayedTurn';

const OWNER = 1;
const SENDER = 2;
let at = 1;
const message = (state: string, deliveryPath: string | null, toSessionId = 'mine') => applyPeerMessage(parsePeerMessageView({
  id: 'pm_1', fromSessionId: 'theirs', toSessionId, state, deliveryPath, body: 'x', createdAt: 1, updatedAt: at += 1,
})!);

afterEach(() => act(resetPeerMessages));

it('the session\'s owner may stop a turn another session\'s message started there, while it runs', () => {
  const { result } = renderHook(() => useOwnsRelayedTurn('mine', OWNER, OWNER));
  expect(result.current).toBe(false);
  act(() => message('delivering', 'resume'));
  expect(result.current).toBe(true);
  act(() => message('delivered', 'resume'));
  expect(result.current).toBe(false);
});

it.each([
  ['a message that joined a turn he did not start', OWNER, OWNER, 'steer', 'mine'],
  ['a message running in another session', OWNER, OWNER, 'resume', 'other'],
  ['another member', OWNER, SENDER, 'resume', 'mine'],
  ['an unknown owner', undefined, OWNER, 'resume', 'mine'],
  ['an unknown viewer', undefined, null, 'resume', 'mine'],
])('gives nothing for %s', (_case, owner, viewer, path, to) => {
  message('delivering', path, to);
  expect(renderHook(() => useOwnsRelayedTurn('mine', owner, viewer)).result.current).toBe(false);
});
