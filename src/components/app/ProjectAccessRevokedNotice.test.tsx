/**
 * T-2123 / ADR-233: the shell notice shown after an access revoke names the
 * project(s) and can be dismissed. Strings ship in Arabic and English.
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import arCommon from '../../i18n/locales/ar/common.json';
import enCommon from '../../i18n/locales/en/common.json';

const translate = (key: string, opts?: Record<string, unknown>) => {
  const value = key.split('.').reduce<unknown>(
    (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
    enCommon,
  );
  return (typeof value === 'string' ? value : key).replace(/\{\{(\w+)\}\}/g, (whole, name: string) =>
    opts?.[name] === undefined ? whole : String(opts[name]));
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate, i18n: { language: 'en' } }),
}));

import ProjectAccessRevokedNotice from './ProjectAccessRevokedNotice';

afterEach(() => cleanup());

describe('ProjectAccessRevokedNotice', () => {
  it('names the single project in a polite status region and dismisses', () => {
    const onDismiss = vi.fn();
    render(<ProjectAccessRevokedNotice names={['Nassaj']} onDismiss={onDismiss} />);
    expect(screen.getByRole('status').textContent).toContain(
      'You no longer have access to the project "Nassaj". It was removed from your list.',
    );
    fireEvent.click(screen.getByRole('button', { name: enCommon.projectAccessRevoked.dismiss }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('lists several projects with the plural wording', () => {
    render(<ProjectAccessRevokedNotice names={['A', 'B']} onDismiss={() => {}} />);
    expect(screen.getByRole('status').textContent).toContain(
      'You no longer have access to these projects: "A", "B". They were removed from your list.',
    );
  });

  it('ships the Arabic wording the owner asked for', () => {
    expect(arCommon.projectAccessRevoked.single.replace('{{name}}', 'X'))
      .toBe('لم يعد لديك وصول إلى المشروع "X". أُزيل من قائمتك.');
    expect(Object.keys(arCommon.projectAccessRevoked).sort())
      .toEqual(Object.keys(enCommon.projectAccessRevoked).sort());
  });

  it('gives the close button a 44px touch target without enlarging the icon (B-1833b)', () => {
    render(<ProjectAccessRevokedNotice names={['Nassaj']} onDismiss={() => {}} />);
    const button = screen.getByRole('button', { name: enCommon.projectAccessRevoked.dismiss });
    // Visible box stays 32px inside the card; an invisible ::after extends the
    // hit area by 6px on each side to 44px (B-1836: no hover/ring overflow).
    expect(button.className).toMatch(/\bh-8\b/);
    expect(button.className).toMatch(/\bw-8\b/);
    expect(button.className).toMatch(/\bafter:-inset-1\.5\b/);
    expect(button.className).not.toMatch(/\bh-11\b/);
    expect(button.querySelector('svg')?.getAttribute('class')).toContain('h-3.5 w-3.5');
  });
});
