// T-2142 H1, the reviewer's scenario: in Asia/Riyadh, a recent mention in a long
// session whose first visible chat message is less than 3 h before it. The deep
// link stops paging (first visible ≤ target) and must find the bubble rendered
// by the same placement the timeline uses.
import { vi } from 'vitest';

vi.hoisted(() => { process.env.TZ = 'Asia/Riyadh'; });

import { useRef } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { placeTeamMessages } from '../internal-session-chat/interleaveTeamMessages';
import type { InternalMessage } from '../internal-session-chat/internalSessionChatApi';

import { useMentionDeepLink, type DeepLinkHistory, type DeepLinkRoom } from './useMentionDeepLink';

const ID = '00000000-0000-4000-8000-000000000042';
const target: InternalMessage = { id: ID, sequence: 42, body: '@me', authorUserId: 2, createdAt: '2026-12-05 11:00:00' };
// Long session: older history exists; the first visible chat message is 10:00Z (1 h before).
const chat = [{ timestamp: '2026-12-05T10:00:00.000Z' }, { timestamp: '2026-12-05T12:00:00.000Z' }];

const room: DeepLinkRoom = {
  whenLoaded: async () => true, fetchMessage: async () => target, floor: () => 1, floorEpoch: () => 0, loadOlder: async () => 0,
};
const history: DeepLinkHistory = {
  epoch: () => 0, firstVisibleMs: () => Date.parse(chat[0].timestamp), olderHidden: () => true, revealOlder: async () => 'revealed',
};

function Timeline() {
  const location = useLocation();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const searchScrollActiveRef = useRef(false);
  const searchScrollTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { failure, statusRef } = useMentionDeepLink({
    sessionId: 's1', enabled: true, ready: true, room, history, scrollContainerRef, searchScrollActiveRef, searchScrollTimeoutRef,
  });
  const placement = placeTeamMessages(chat, [target], true);
  const rendered = [...placement.before.flat(), ...placement.trailing];
  return (
    <div>
      <span data-testid="url">{`${location.pathname}${location.search}`}</span>
      {failure && <div role="status" tabIndex={-1} ref={statusRef}>{failure}</div>}
      <div ref={scrollContainerRef}>
        {rendered.map((m) => <article key={m.id} data-internal-message-id={m.id} tabIndex={-1}>{m.body}</article>)}
      </div>
    </div>
  );
}

Element.prototype.scrollIntoView = vi.fn();
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('deep link in Asia/Riyadh (H1)', () => {
  it('finds a recent mention whose first visible message is under 3 h earlier', async () => {
    vi.useFakeTimers();
    render(<MemoryRouter initialEntries={[`/session/s1?im=${ID}`]}><Timeline /></MemoryRouter>);
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(screen.queryByRole('status')).toBeNull();
    expect(document.activeElement?.getAttribute('data-internal-message-id')).toBe(ID);
    expect(screen.getByTestId('url').textContent).toBe('/session/s1');
  });
});
