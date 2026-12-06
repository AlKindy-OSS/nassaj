// T-2142 H1: team timestamps are UTC. Under a non-UTC zone a legacy
// 'YYYY-MM-DD HH:MM:SS' value read as local time misplaced team messages and
// showed their time 3 h off in Riyadh. TZ is set before any Date use.
import { vi } from 'vitest';

vi.hoisted(() => { process.env.TZ = 'Asia/Riyadh'; });

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-GB' } }),
}));

import { placeTeamMessages } from './interleaveTeamMessages';
import TeamMessageBubble from './TeamMessageBubble';
import type { InternalMessage } from './internalSessionChatApi';

const team = (createdAt: string): InternalMessage => ({ id: 'm1', sequence: 1, body: 'hi', authorUserId: 2, authorName: 'sara', createdAt });
afterEach(cleanup);

describe('team timestamps under Asia/Riyadh (H1)', () => {
  it('runs in a +03:00 zone', () => {
    expect(new Date('2026-12-05T00:00:00Z').getTimezoneOffset()).toBe(-180);
  });

  it.each(['2026-12-05 11:00:00', '2026-12-05T11:00:00Z'])('places %s between chat messages at 10:00Z and 12:00Z', (createdAt) => {
    const chat = [{ timestamp: '2026-12-05T10:00:00.000Z' }, { timestamp: '2026-12-05T12:00:00.000Z' }];
    const placement = placeTeamMessages(chat, [team(createdAt)], true);
    expect(placement.before[1].map((message) => message.id)).toEqual(['m1']);
    expect(placement.before[0]).toEqual([]);
  });

  it.each(['2026-12-05 11:00:00', '2026-12-05T11:00:00Z'])('the bubble shows %s as 14:00 local', (createdAt) => {
    render(<TeamMessageBubble message={team(createdAt)} />);
    const time = screen.getByText(/:/, { selector: 'time' });
    expect(time.textContent).toBe('14:00');
    expect(time.getAttribute('dateTime')).toBe('2026-12-05T11:00:00.000Z');
  });
});
