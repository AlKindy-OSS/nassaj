/**
 * B-1967 (I-3): the quick-settings drawer is a modal dialog for keyboard and
 * screen-reader users, not only a translated box.
 *
 *  - closed: out of the Tab order and the accessibility tree (`inert`);
 *  - open: `role="dialog"`, labelled by its title, focus moves inside;
 *  - Escape closes it and returns focus to the edge handle.
 *
 * RUNNER: vitest — jsdom.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'ar' } }),
}));
vi.mock('../../../contexts/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));
vi.mock('./QuickSettingsContent', () => ({
  default: () => <button type="button">inner-control</button>,
}));

import QuickSettingsPanelView from './QuickSettingsPanelView';

const openName = 'quickSettings.dragHandle.openPanel';

afterEach(cleanup);

const drawer = () => screen.getByTestId('quick-settings-drawer');

describe('QuickSettingsPanelView drawer accessibility', () => {
  it('keeps the closed drawer inert and out of the accessibility tree', () => {
    render(<QuickSettingsPanelView />);
    expect(drawer().hasAttribute('inert')).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens as a labelled dialog and moves focus inside', () => {
    render(<QuickSettingsPanelView />);
    fireEvent.click(screen.getByRole('button', { name: openName }));

    const dialog = screen.getByRole('dialog', { name: 'quickSettings.title' });
    expect(dialog.hasAttribute('inert')).toBe(false);
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('closes on Escape and returns focus to the handle', () => {
    render(<QuickSettingsPanelView />);
    fireEvent.click(screen.getByRole('button', { name: openName }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(drawer().hasAttribute('inert')).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: openName }));
  });

  it('returns focus to the handle when the backdrop closes the drawer', () => {
    const { container } = render(<QuickSettingsPanelView />);
    fireEvent.click(screen.getByRole('button', { name: openName }));
    const backdrop = container.querySelector('[data-quick-settings-backdrop]');
    expect(backdrop).not.toBeNull();
    fireEvent.click(backdrop as Element);

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: openName }));
  });
});
