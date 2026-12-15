/**
 * B-1994: outbound peer cards stacked at the top of a running session.
 *
 * Owner report 2026-12-15: four cards sent on 2026-12-14
 * (14:47, 14:49, 22:37, 23:07 Riyadh) sat back to back above the first row,
 * before the "today" divider. The view held only the live run, from its first
 * frame (00:10 on the 15th), with no "load earlier" bar: no history page had
 * reached the view, so `hasMoreMessages` kept its empty-slot `false` and the
 * pane took the list for the start of the conversation. Every card older than
 * that first row landed in `before[0]`.
 *
 * Row and card times below reproduce that report; the session id is synthetic.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../../../participants', () => ({ useSessionParticipants: () => ({ participants: [] }) }));
vi.mock('./MessageComponent', () => ({
  default: ({ message }: any) => <p data-testid="row">{message.content}</p>,
}));
vi.mock('./ProviderSelectionEmptyState', () => ({ default: () => null }));
vi.mock('../../../peer-relay/PeerMessageCard', () => ({
  default: ({ message }: any) => <p data-testid="peer">{message.summary}</p>,
}));

const SESSION = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const card = (id: string, toSessionId: string, summary: string, createdAt: number) => ({
  kind: 'message' as const, id: `peer-${id}`, createdAt,
  message: { id, fromSessionId: SESSION, toSessionId, summary, createdAt, state: 'delivered' },
});
const CARDS = [
  card('pm_dbe2600c', '0a994a05', 'Owner order: stop release-tool change', 1797248839583),
  card('pm_104ca60f', '0a994a05', "Architect's add-on fix for contacts", 1797248994798),
  card('pm_9b853804', '6876b64e', 'Ask trips session to speed up tests', 1797277038507),
  card('pm_6ca61df5', 'f73ee850', 'Owner rule for riyal add-on install', 1797278837151),
];

vi.mock('../../../peer-relay/usePeerTimeline', () => ({
  usePeerTimeline: () => ({
    items: CARDS,
    inboundIds: new Set<string>(),
    nameOf: () => undefined,
    isReadable: () => false,
  }),
}));

import ChatMessagesPane from './ChatMessagesPane';

const row = (id: string, content: string, at: string) => ({ id, type: 'assistant', content, timestamp: at });
/** The live run the view held: its first frame is newer than every card. */
const LIVE_RUN = [
  row('a0e90c83_0', 'progress 0%', '2026-12-14T21:10:58.477Z'),
  row('df11364a', 'steer: how long is left?', '2026-12-14T22:01:58.691Z'),
  row('33322992_0', 'progress 40%', '2026-12-14T22:02:15.583Z'),
];

const props = (extra: Record<string, unknown>) => ({
  scrollContainerRef: { current: null }, onWheel: () => {}, onTouchMove: () => {},
  isLoadingSessionMessages: false, chatMessages: LIVE_RUN, visibleMessages: LIVE_RUN, internalMessages: [],
  selectedSession: { id: SESSION }, currentSessionId: SESSION, visibleMessageCount: 100,
  selectedProject: {}, isLoadingMoreMessages: false, isLoadingAllMessages: false,
  hasMoreMessages: false, ...extra,
}) as any;

const timeline = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-testid="row"], [data-testid="peer"]')].map((node) => node.textContent);

afterEach(cleanup);

describe('B-1994: peer cards older than the rows the view holds', () => {
  it('are not stacked above the first row while no history page has arrived', () => {
    const { container } = render(<ChatMessagesPane {...props({ totalMessages: 0 })} />);
    expect(timeline(container)).toEqual(['progress 0%', 'steer: how long is left?', 'progress 40%']);
  });

  it('still lead the list once a loaded history page shows it is the conversation start', () => {
    const { container } = render(<ChatMessagesPane {...props({ totalMessages: LIVE_RUN.length })} />);
    expect(timeline(container).slice(0, 4)).toEqual(CARDS.map((entry) => entry.message.summary));
  });
});
