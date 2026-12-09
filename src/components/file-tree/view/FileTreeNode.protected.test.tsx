/**
 * ADR-244 (T-2162): a service-secret entry inside an unlocked root is listed
 * as `protected: true` — shown locked, never expanded or opened.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';

import en from '../../../i18n/locales/en/common.json';
import FileTreeNode from './FileTreeNode';
import type { FileTreeNode as Node } from '../types/types';

afterEach(() => { cleanup(); vi.useRealTimers(); });

function i18n() {
  const instance = createInstance();
  void instance.init({ lng: 'en', ns: ['common'], defaultNS: 'common', resources: { en: { common: en } }, initImmediate: false });
  return instance;
}

function renderNode(item: Node, onItemClick = vi.fn()) {
  render(
    <I18nextProvider i18n={i18n()}>
      <FileTreeNode
        item={item}
        level={0}
        viewMode="simple"
        expandedDirs={new Set([item.path])}
        onItemClick={onItemClick}
        renderFileIcon={() => <span data-testid="file-icon" />}
        formatFileSize={() => ''}
        formatRelativeTime={() => ''}
        onRename={vi.fn()}
        onDelete={vi.fn()}
      />
    </I18nextProvider>,
  );
  return onItemClick;
}

describe('FileTreeNode protected entries', () => {
  it.each([
    { name: 'projects', path: '/core/projects', type: 'directory' as const, protected: true },
    { name: '.credentials.json', path: '/core/.credentials.json', type: 'file' as const, protected: true },
  ])('shows $name locked and does not open it on click', (item) => {
    vi.useFakeTimers();
    const onItemClick = renderNode(item);
    expect(screen.getByRole('img', { name: en.fileTree.protectedItemLabel })).toBeTruthy();
    expect(screen.queryByTestId('file-icon')).toBeNull();

    fireEvent.click(screen.getByText(item.name));
    expect(onItemClick).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toBe(en.fileTree.protectedItemHint);

    act(() => { vi.advanceTimersByTime(4000); });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('still opens an ordinary file', () => {
    const onItemClick = renderNode({ name: 'CLAUDE.md', path: '/core/CLAUDE.md', type: 'file' });
    fireEvent.click(screen.getByText('CLAUDE.md'));
    expect(onItemClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('img', { name: en.fileTree.protectedItemLabel })).toBeNull();
  });
});
