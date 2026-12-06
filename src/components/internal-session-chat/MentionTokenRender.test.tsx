// Acceptance T-2142: a leading mention in an Arabic line rendered as «sara@».
// Every @token is its own isolated LTR run, in the bubble and in the panel excerpt.
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'ar' } }) }));

import TeamMessageBubble from './TeamMessageBubble';
import MentionText from './MentionText';

afterEach(cleanup);

const isolatedLtr = (el: Element) => el.tagName === 'BDI' && el.getAttribute('dir') === 'ltr' && el.className.includes('[unicode-bidi:isolate]');

describe('mention tokens render as isolated LTR runs', () => {
  it('in the team bubble, for a leading mention in an Arabic line', () => {
    const { container } = render(<TeamMessageBubble message={{ id: 'm', sequence: 1, body: '@sara مرحباً، راجع هذا', authorUserId: 2, createdAt: '2026-12-05T10:00:00Z' }} />);
    const token = [...container.querySelectorAll('bdi')].find((el) => el.textContent === '@sara');
    expect(token && isolatedLtr(token)).toBe(true);
    expect(container.querySelector('[dir="rtl"]')?.textContent).toBe('@sara مرحباً، راجع هذا');
  });

  it('in plain text (the panel excerpt), keeping it text-only', () => {
    const { container } = render(<p><MentionText text={'@sara <b>x</b> شكراً @omar'} /></p>);
    const tokens = [...container.querySelectorAll('bdi')];
    expect(tokens.map((el) => el.textContent)).toEqual(['@sara', '@omar']);
    expect(tokens.every(isolatedLtr)).toBe(true);
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).toBe('@sara <b>x</b> شكراً @omar');
    expect(container.querySelector('[dir="auto"]')).toBeNull();
  });
});
