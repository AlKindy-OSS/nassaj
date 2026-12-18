/**
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 * B-2062: a snapshot (readOnly) blocks only Save; Download stays available.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../document-sharing/DocumentShareButton', () => ({ default: () => null }));

import CodeEditorHeader from './CodeEditorHeader';

const labels = {
  showingChanges: 'changes', editMarkdown: 'edit', previewMarkdown: 'preview',
  previewHtml: 'html', settings: 'settings', download: 'Download', save: 'Save',
  saving: 'Saving', saved: 'Saved', fullscreen: 'fs', exitFullscreen: 'xfs', close: 'close',
};
const noop = () => {};
const renderHeader = (readOnly: boolean) =>
  render(
    <CodeEditorHeader
      file={{ name: 'a.ts', path: '/p/a.ts' } as never}
      isSidebar={false} isFullscreen={false} isMarkdownFile={false} isHtmlPreviewFile={false}
      markdownPreview={false} readOnly={readOnly} saving={false} saveSuccess={false}
      onToggleMarkdownPreview={noop} onOpenHtmlPreview={noop} onOpenSettings={noop}
      onDownload={noop} onSave={noop} onToggleFullscreen={noop} onClose={noop} labels={labels}
    />,
  );

afterEach(cleanup);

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
