/**
 * B-1996 — a copy installed without the release runtime (installMode "npm")
 * cannot update from the dialog. Updates ship only as releases, so the dialog
 * points to the install/update guide instead of offering an install command
 * for another package or naming an "update now" button it does not show.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import arCommon from '../../../i18n/locales/ar/common.json';
import { SOURCE_REPO_URL } from '../../../constants/sourceRepo';

function lookup(obj: unknown, key: string): string | undefined {
  const value = key.split('.').reduce<unknown>(
    (node, part) => node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined,
    obj,
  );
  return typeof value === 'string' ? value : undefined;
}
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => lookup(arCommon, key) ?? key, i18n: { language: 'ar' } }),
}));
vi.mock('../../../utils/api', () => ({
  authenticatedFetch: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ job: null }) })),
}));
vi.mock('../../auth/context/AuthContext', () => ({
  useOptionalAuth: () => ({ user: { id: 1, username: 'owner', role: 'owner' } }),
}));

const { VersionUpgradeModal } = await import('./VersionUpgradeModal');

afterEach(cleanup);

describe('a copy with no release update path', () => {
  it('links to the install and update guide and offers no install command', () => {
    render(<VersionUpgradeModal
      isOpen onClose={vi.fn()} releaseInfo={null} currentVersion="2.3.3.18"
      latestVersion="2.3.3.19" installMode="npm" prestage={null}
    />);
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('npm install');
    expect(text).not.toContain('cloudcli');
    expect(screen.queryByRole('button', { name: arCommon.versionUpdate.buttons.updateNow })).toBeNull();
    expect(text).not.toContain(arCommon.versionUpdate.buttons.updateNow);
    const guide = screen.getByRole('link', { name: /طريقة التثبيت والتحديث/ });
    expect(guide.getAttribute('href')).toBe(`${SOURCE_REPO_URL}#install-and-update`);
    expect(text).toContain('التحديث يصل بالإصدارات فقط');
  });
});
