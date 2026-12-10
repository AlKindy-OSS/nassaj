import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider, useTheme } from './ThemeContext';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' } }),
}));

vi.mock('../preferences/preferencesSync', () => ({
  onApplyServerPreference: () => () => {},
}));

/**
 * A controllable `prefers-color-scheme: dark` query. `silentlySet` changes what
 * the query reports WITHOUT dispatching `change` — the state a page is left in
 * when the browser flipped its scheme while the tab was frozen or backgrounded
 * (Firefox for Android, bug 1871015) and never delivered the event.
 */
function installMediaQuery(initial: boolean) {
  let matches = initial;
  const listeners = new Set<(event: { matches: boolean }) => void>();
  window.matchMedia = vi.fn(() => ({
    get matches() { return matches; },
    addEventListener: (_: string, fn: (event: { matches: boolean }) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (event: { matches: boolean }) => void) => listeners.delete(fn),
  })) as unknown as typeof window.matchMedia;
  return {
    silentlySet: (next: boolean) => { matches = next; },
    dispatch: (next: boolean) => { matches = next; listeners.forEach((fn) => fn({ matches: next })); },
  };
}

function Probe() {
  const { isDarkMode, themeMode } = useTheme();
  return <output data-testid="probe">{`${themeMode}|${String(isDarkMode)}`}</output>;
}

const probe = () => screen.getByTestId('probe').textContent;
const rootIsDark = () => document.documentElement.classList.contains('dark');

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.className = '';
  document.documentElement.style.colorScheme = '';
  setVisibility('visible');
});

afterEach(cleanup);

describe('ThemeProvider system mode re-sync', () => {
  it('follows a live OS change delivered as a change event', () => {
    localStorage.setItem('theme', 'system');
    const mq = installMediaQuery(false);
    render(<ThemeProvider><Probe /></ThemeProvider>);
    act(() => mq.dispatch(true));
    expect(probe()).toBe('system|true');
    expect(rootIsDark()).toBe(true);
  });

  it('catches up when the tab becomes visible after a missed change event', () => {
    localStorage.setItem('theme', 'system');
    const mq = installMediaQuery(false);
    render(<ThemeProvider><Probe /></ThemeProvider>);
    expect(probe()).toBe('system|false');

    setVisibility('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    mq.silentlySet(true);
    setVisibility('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });

    expect(probe()).toBe('system|true');
    expect(rootIsDark()).toBe(true);
  });

  it('catches up when the page is restored from the back/forward cache', () => {
    localStorage.setItem('theme', 'system');
    const mq = installMediaQuery(true);
    render(<ThemeProvider><Probe /></ThemeProvider>);
    mq.silentlySet(false);
    act(() => { window.dispatchEvent(new Event('pageshow')); });
    expect(probe()).toBe('system|false');
    expect(rootIsDark()).toBe(false);
  });

  it('ignores the OS preference on resume when the user picked an explicit mode', () => {
    localStorage.setItem('theme', 'light');
    const mq = installMediaQuery(false);
    render(<ThemeProvider><Probe /></ThemeProvider>);
    mq.silentlySet(true);
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(probe()).toBe('light|false');
    expect(rootIsDark()).toBe(false);
  });

  it('declares a root color-scheme that matches the chosen mode', () => {
    localStorage.setItem('theme', 'system');
    installMediaQuery(true);
    render(<ThemeProvider><Probe /></ThemeProvider>);
    // System must not pin a single scheme: the UA follows the user preference.
    expect(document.documentElement.style.colorScheme).toBe('light dark');
    cleanup();
    localStorage.setItem('theme', 'dark');
    render(<ThemeProvider><Probe /></ThemeProvider>);
    expect(document.documentElement.style.colorScheme).toBe('dark');
    cleanup();
    localStorage.setItem('theme', 'light');
    render(<ThemeProvider><Probe /></ThemeProvider>);
    expect(document.documentElement.style.colorScheme).toBe('light');
  });
});
