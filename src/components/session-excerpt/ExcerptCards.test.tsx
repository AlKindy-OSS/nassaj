import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ExcerptCards from './ExcerptCards';
import { readExcerptRefs } from './excerptRefs';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (
      values ? `${key}:${JSON.stringify(values)}` : key
    ),
  }),
}));

afterEach(cleanup);

const REF = { sourceSessionId: 'ses_abc123', title: 'خطة الإطلاق', turns: 4, omitted: 2 };

function Opened() {
  return <p>opened:{useParams().sessionId}</p>;
}

describe('a sent message that carried a session excerpt', () => {
  it('shows one collapsed card per source, never the excerpt text', () => {
    render(<MemoryRouter><ExcerptCards refs={[REF]} /></MemoryRouter>);
    const card = screen.getByRole('link');
    expect(card.textContent).toContain('خطة الإطلاق');
    expect(card.textContent).toContain('sessionExcerpt.card.turns:{"count":4}');
    expect(card.getAttribute('href')).toBe('/session/ses_abc123');
  });

  it('opens the source conversation on click', () => {
    render(
      <MemoryRouter initialEntries={['/session/here']}>
        <Routes>
          <Route path="/session/:sessionId" element={<><ExcerptCards refs={[REF]} /><Opened /></>} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('link'));
    expect(screen.getByText('opened:ses_abc123')).toBeTruthy();
  });

  it('renders outside a router as a plain link', () => {
    render(<ExcerptCards refs={[REF]} />);
    expect(screen.getByRole('link').getAttribute('href')).toBe('/session/ses_abc123');
  });

  it('accepts only well-formed refs from history', () => {
    expect(readExcerptRefs(undefined)).toBeUndefined();
    expect(readExcerptRefs([{ sourceSessionId: 1 }, REF, 'x'])).toEqual([REF]);
    expect(readExcerptRefs([])).toBeUndefined();
  });
});
