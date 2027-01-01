/**
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 * B-2062: a snapshot (readOnly) blocks only Save; Download stays available.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../document-sharing/DocumentShareButton', () => ({ default: () => null }));

import CodeEditorHeader from './CodeEditorHeader';

const labels = {
  showingChanges: 'changes', showSource: 'source', showPreview: 'preview',
  openInNewTab: 'tab', settings: 'settings', download: 'Download', save: 'Save',
  saving: 'Saving', saved: 'Saved', fullscreen: 'fs', exitFullscreen: 'xfs', close: 'close',
};
const noop = () => {};
const renderHeader = (readOnly: boolean, previewActive = false) =>
  render(
    <CodeEditorHeader
      file={{ name: 'a.ts', path: '/p/a.ts' } as never}
      isSidebar={false} isFullscreen={false} hasPreview={previewActive}
      previewActive={previewActive} readOnly={readOnly} saving={false} saveSuccess={false}
      onTogglePreview={noop} onOpenSettings={noop}
      onDownload={noop} onSave={noop} onToggleFullscreen={noop} onClose={noop} labels={labels}
    />,
  );

afterEach(cleanup);

describe('CodeEditorHeader preview toggle', () => {
  it('names the next view and carries no pressed state beside the changing name', () => {
    renderHeader(false, true);
    const toggle = screen.getByRole('button', { name: 'source' });
    expect(toggle.hasAttribute('aria-pressed')).toBe(false);
  });
});

describe('CodeEditorHeader read-only snapshot (B-2062)', () => {
  it('keeps Download and hides Save when readOnly', () => {
    renderHeader(true);
    expect(screen.queryByTitle('Download')).not.toBeNull();
    expect(screen.queryByTitle('Save')).toBeNull();
  });

  it('shows both Download and Save when editable', () => {
    renderHeader(false);
    expect(screen.queryByTitle('Download')).not.toBeNull();
    expect(screen.queryByTitle('Save')).not.toBeNull();
  });
});
