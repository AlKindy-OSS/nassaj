/**
 * B-1973: the language select is named by its visible label, and the compact
 * Quick Settings row shares the surface of its sibling rows.
 *
 * RUNNER: vitest — jsdom.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'ar', changeLanguage: vi.fn() },
  }),
}));

import { SETTING_ROW_CLASS } from '../../../components/quick-settings-panel/constants';

import LanguageSelector from './LanguageSelector';

afterEach(cleanup);

describe('LanguageSelector (B-1973)', () => {
  it('compact: the select is labelled by the visible row label', () => {
    render(<LanguageSelector compact />);
    expect(screen.getByLabelText('account.language').tagName).toBe('SELECT');
  });

  it('compact: the row takes the surface its host passes (Quick Settings row class)', () => {
    const { container } = render(<LanguageSelector compact rowClassName={SETTING_ROW_CLASS} />);
    const row = container.firstElementChild as HTMLElement;
    expect(row.className).toBe(SETTING_ROW_CLASS);
  });

  it('full: the select is labelled by its visible label', () => {
    render(<LanguageSelector />);
    expect(screen.getByLabelText('account.languageLabel').tagName).toBe('SELECT');
  });
});
