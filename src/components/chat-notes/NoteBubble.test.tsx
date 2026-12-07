// ADR-243 §5: a leading Latin @name in an Arabic note reads «@ayat», never «ayat@».
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => (key === 'chatNotes.bubbleLabel' ? `ملاحظة إلى ${options?.to}` : key),
    i18n: { language: 'ar' },
  }),
}));

import NoteBubble from './NoteBubble';

const note = (body: string) => ({
  id: 1, sessionId: 's1', author: { userId: 2, username: 'nawras' }, addressees: [{ userId: 3, username: 'ayat' }],
  body, clientMsgId: 'c1', createdAt: '2026-12-07T10:00:00Z',
});

afterEach(cleanup);

describe('NoteBubble person tokens', () => {
  it('wraps the leading @ayat of an Arabic body in an ltr isolate', () => {
    const { container } = render(<NoteBubble note={note('@ayat الصور كثيرة')} />);
    const body = container.querySelector('[data-note-body]')!;
    expect(body.getAttribute('dir')).toBe('rtl');
    const token = body.querySelector('bdi[dir="ltr"]')!;
    expect(token.textContent).toBe('@ayat');
    expect(token.className).toContain('[unicode-bidi:isolate]');
  });

  it('isolates several addressees, and the glued Arabic case splits at the Arabic letter', () => {
    const { container } = render(<NoteBubble note={note('@ayat @sara الصور')} />);
    const tokens = [...container.querySelectorAll('[data-note-body] bdi[dir="ltr"]')].map((n) => n.textContent);
    expect(tokens).toEqual(['@ayat', '@sara']);
    cleanup();
    const glued = render(<NoteBubble note={note('@ayatالصور كثيرة')} />).container;
    expect(glued.querySelector('[data-note-body] bdi[dir="ltr"]')!.textContent).toBe('@ayat');
    expect(glued.querySelector('[data-note-body]')!.textContent).toBe('@ayatالصور كثيرة');
  });

  it('isolates the addressees in the label the same way', () => {
    const { container } = render(<NoteBubble note={note('@ayat الصور')} />);
    const label = container.querySelector('[data-note-label] bdi[dir="ltr"]')!;
    expect(label.textContent).toBe('@ayat');
    expect(label.className).toContain('[unicode-bidi:isolate]');
  });
});
