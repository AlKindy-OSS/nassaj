// B-1878 (a): an @name for someone outside the room is not notified; the
// composer says so under the input, checked against the room's member list.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) => (options?.name !== undefined ? `${key}|${options.name}` : key),
  }),
}));

import type { InternalMember } from './internalSessionChatApi';
import { mentionsOutsideRoom } from './mentionToken';
import { TeamMentionHint } from './TeamComposerPanel';

const members: InternalMember[] = [
  { userId: 1, username: 'Ibrahim', role: 'owner' },
  { userId: 2, username: 'sara', role: 'viewer' },
];

afterEach(cleanup);

describe('mentionsOutsideRoom', () => {
  it('names a token that matches no member, once', () => {
    expect(mentionsOutsideRoom('hi @omar and @omar again', members)).toEqual(['omar']);
  });

  it('accepts members case-insensitively and with trailing punctuation, viewers included', () => {
    expect(mentionsOutsideRoom('@ibrahim, @sara؟ see this', members)).toEqual([]);
  });

  it('ignores mail@host and a token still being typed that may complete to a member', () => {
    expect(mentionsOutsideRoom('mail@host @sa', members)).toEqual([]);
  });

  it('flags the token at the end once it matches no member prefix', () => {
    expect(mentionsOutsideRoom('ping @omar', members)).toEqual(['omar']);
  });
});

describe('TeamMentionHint', () => {
  it('shows one polite line per outside name with the name isolated', () => {
    render(<TeamMentionHint draft="@omar @ali hi" members={members} />);
    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    const lines = status.querySelectorAll('li');
    expect(lines).toHaveLength(2);
    expect(lines[0].textContent).toBe('internalChat.mentionNotMember|omar');
  });

  it('renders an empty live region when every mention is a member', () => {
    render(<TeamMentionHint draft="@sara hi" members={members} />);
    expect(screen.getByRole('status').textContent).toBe('');
  });
});
