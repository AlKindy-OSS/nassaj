import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';

import en from '../../../i18n/locales/en/common.json';
import ar from '../../../i18n/locales/ar/common.json';
import FileTreeBody from './FileTreeBody';

afterEach(cleanup);

function setup(language: 'en' | 'ar' = 'en') {
  const i18n = createInstance();
  void i18n.init({
    lng: language,
    fallbackLng: 'en',
    ns: ['common'],
    defaultNS: 'common',
    resources: { en: { common: en }, ar: { common: ar } },
    initImmediate: false,
  });
  return i18n;
}

const noop = () => {};

describe('FileTreeBody', () => {
  it('shows the limit in the too-large warning when a limit is known', () => {
    render(
      <I18nextProvider i18n={setup()}>
        <FileTreeBody
          files={[]}
          filteredFiles={[]}
          searchQuery=""
          viewMode="simple"
          error="tooLarge"
          limit={10000}
          expandedDirs={new Set()}
          onItemClick={noop}
          renderFileIcon={() => null}
          formatFileSize={() => ''}
          formatRelativeTime={() => ''}
        />
      </I18nextProvider>,
    );

    expect(screen.getByText(/10000/)).toBeTruthy();
  });

  it('falls back to the no-limit warning copy when limit is null (no "over  entries" gap)', () => {
    render(
      <I18nextProvider i18n={setup()}>
        <FileTreeBody
          files={[]}
          filteredFiles={[]}
          searchQuery=""
          viewMode="simple"
          error="tooLarge"
          limit={null}
          expandedDirs={new Set()}
          onItemClick={noop}
          renderFileIcon={() => null}
          formatFileSize={() => ''}
          formatRelativeTime={() => ''}
        />
      </I18nextProvider>,
    );

    expect(screen.queryByText(/over\s+entries/i)).toBeNull();
    expect(screen.getByText(en.fileTree.tooLargeNoLimit)).toBeTruthy();
  });

  it('renders the Arabic no-limit warning copy under ar locale', () => {
    render(
      <I18nextProvider i18n={setup('ar')}>
        <FileTreeBody
          files={[]}
          filteredFiles={[]}
          searchQuery=""
          viewMode="simple"
          error="tooLarge"
          limit={null}
          expandedDirs={new Set()}
          onItemClick={noop}
          renderFileIcon={() => null}
          formatFileSize={() => ''}
          formatRelativeTime={() => ''}
        />
      </I18nextProvider>,
    );

    expect(screen.getByText(ar.fileTree.tooLargeNoLimit)).toBeTruthy();
  });

  it('shows the generic load-failed warning when error is "loadFailed"', () => {
    render(
      <I18nextProvider i18n={setup()}>
        <FileTreeBody
          files={[]}
          filteredFiles={[]}
          searchQuery=""
          viewMode="simple"
          error="loadFailed"
          expandedDirs={new Set()}
          onItemClick={noop}
          renderFileIcon={() => null}
          formatFileSize={() => ''}
          formatRelativeTime={() => ''}
        />
      </I18nextProvider>,
    );

    expect(screen.getByText(en.fileTree.loadFailed)).toBeTruthy();
  });

  it.each([
    ['en', 'forbiddenSecret'],
    ['ar', 'forbiddenSecret'],
    ['en', 'forbiddenHome'],
    ['ar', 'forbiddenHome'],
  ] as const)('shows the protected-folder message (%s, %s) instead of the generic one', (lng, error) => {
    const copy = lng === 'ar' ? ar : en;
    const detail = error === 'forbiddenSecret'
      ? copy.fileTree.forbiddenRootSecret
      : copy.fileTree.forbiddenRootHome;
    render(
      <I18nextProvider i18n={setup(lng)}>
        <FileTreeBody
          files={[]}
          filteredFiles={[]}
          searchQuery=""
          viewMode="simple"
          error={error}
          expandedDirs={new Set()}
          onItemClick={noop}
          renderFileIcon={() => null}
          formatFileSize={() => ''}
          formatRelativeTime={() => ''}
        />
      </I18nextProvider>,
    );

    expect(screen.getByText(copy.fileTree.forbiddenRootTitle)).toBeTruthy();
    expect(screen.getByText(detail)).toBeTruthy();
    expect(screen.queryByText(copy.fileTree.loadFailed)).toBeNull();
    expect(screen.queryByText(copy.fileTree.checkProjectPath)).toBeNull();
  });

  describe('protected-root unlock (ADR-244)', () => {
    const until = Date.parse('2026-12-09T10:10:00.000Z');
    const unlock = (overrides: Partial<Parameters<typeof FileTreeBody>[0]['protectedRoot'] & object> = {}) => ({
      unlockable: true, busy: false, unlockedUntil: null, errorMessage: null,
      onUnlock: vi.fn(), onLock: vi.fn(), ...overrides,
    });
    const renderBody = (lng: 'en' | 'ar', props: Partial<Parameters<typeof FileTreeBody>[0]>) => render(
      <I18nextProvider i18n={setup(lng)}>
        <FileTreeBody
          files={[]}
          filteredFiles={[]}
          searchQuery=""
          viewMode="simple"
          expandedDirs={new Set()}
          onItemClick={noop}
          renderFileIcon={() => null}
          formatFileSize={() => ''}
          formatRelativeTime={() => ''}
          {...props}
        />
      </I18nextProvider>,
    );

    it.each(['en', 'ar'] as const)('offers the identity check when the root is unlockable (%s)', (lng) => {
      const copy = lng === 'ar' ? ar : en;
      const protectedRoot = unlock();
      renderBody(lng, { error: 'forbiddenSecret', protectedRoot });
      fireEvent.click(screen.getByRole('button', { name: copy.fileTree.unlockAction }));
      expect(protectedRoot.onUnlock).toHaveBeenCalledTimes(1);
      expect(screen.getByText(copy.fileTree.forbiddenRootSecret)).toBeTruthy();
    });

    it('shows only the message when the root is not unlockable', () => {
      renderBody('en', { error: 'forbiddenHome', protectedRoot: unlock({ unlockable: false }) });
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.getByText(en.fileTree.forbiddenRootHome)).toBeTruthy();
    });

    it('shows an unlock refusal next to the button', () => {
      renderBody('en', { error: 'forbiddenSecret', protectedRoot: unlock({ errorMessage: 'Only an administrator can open it.' }) });
      expect(screen.getByRole('alert').textContent).toBe('Only an administrator can open it.');
    });

    it.each(['en', 'ar'] as const)('shows the read-only banner with Western digits and a lock action (%s)', (lng) => {
      const copy = lng === 'ar' ? ar : en;
      const protectedRoot = unlock({ unlockedUntil: until });
      const item = { name: 'CLAUDE.md', path: '/core/CLAUDE.md', type: 'file' as const };
      renderBody(lng, { files: [item], filteredFiles: [item], protectedRoot });

      const time = new Intl.DateTimeFormat(lng, { hour: '2-digit', minute: '2-digit', numberingSystem: 'latn' }).format(until);
      const banner = screen.getByRole('status');
      expect(banner.textContent).toContain(time);
      expect(banner.textContent).toMatch(/[0-9]{2}:[0-9]{2}/);
      expect(screen.getByText('CLAUDE.md')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: copy.fileTree.lockNow }));
      expect(protectedRoot.onLock).toHaveBeenCalledTimes(1);
    });
  });
});
