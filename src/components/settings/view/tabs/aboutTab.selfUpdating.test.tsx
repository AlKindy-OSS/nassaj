import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { ThemeProvider } from '../../../../contexts/ThemeContext';
import '../../../../i18n/config.js';

import AboutTab from './AboutTab';

vi.mock('../../../../utils/api', () => ({ authenticatedFetch: vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })) }));

afterEach(() => vi.unstubAllGlobals());

function openOn(updateMode?: string) {
  const health = { sourceVersion: '2.4.0.8', installMode: 'npm', updateMode, restartRequired: false, hasPendingActions: false };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => health })));
  return render(<ThemeProvider><AboutTab /></ThemeProvider>);
}

/** ADR-276 D8: the desktop edition has no update button here, so the panel says who updates it. */
it('says that the desktop edition updates itself, and says it nowhere else', async () => {
  const desktop = openOn('desktop');
  expect(await screen.findByText(/This edition updates itself|تُحدَّث هذه النسخة تلقائياً/)).toBeTruthy();
  desktop.unmount();
  openOn();
  await screen.findByText('v2.4.0.8');
  expect(screen.queryByText(/This edition updates itself|تُحدَّث هذه النسخة تلقائياً/)).toBeNull();
});
