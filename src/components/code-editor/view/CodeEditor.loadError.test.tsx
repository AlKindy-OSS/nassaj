/**
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 * B-1644: when the text could not be loaded the editor shows a read-only
 * screen with a download action, never an editable surface.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CodeEditorLoadError } from '../hooks/useCodeEditorDocument';
import type { CodeEditorFile } from '../types/types';
import CodeEditor from './CodeEditor';

const doc = vi.hoisted(() => ({ loadError: null as CodeEditorLoadError | null }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../../contexts/PaletteOpsContext', () => ({
  usePaletteOps: () => ({ openSettings: vi.fn() }),
}));
vi.mock('../hooks/useCodeEditorSettings', () => ({
  useCodeEditorSettings: () => ({
    isDarkMode: false, wordWrap: false, minimapEnabled: false, showLineNumbers: true, fontSize: 12,
  }),
}));
vi.mock('../hooks/useCodeEditorDocument', () => ({
  useCodeEditorDocument: () => ({
    content: '', setContent: vi.fn(), loading: false, saving: false, saveSuccess: false,
    saveError: null, isBinary: false, secretDeclined: false, secretAdminOnly: false,
    loadError: doc.loadError, previewKind: null, fileProjectId: 'p1', isDirty: false,
    handleSave: vi.fn(), handleDownload: vi.fn(),
  }),
}));
vi.mock('../../document-sharing/DocumentShareButton', () => ({ default: () => null }));
vi.mock('./subcomponents/CodeEditorSurface', () => ({ default: () => <div data-testid="editor-surface" /> }));

const file = { name: 'big.log', path: 'big.log', projectId: 'p1' } as CodeEditorFile;

describe('CodeEditor after a failed load (B-1644)', () => {
  afterEach(() => cleanup());

  it('a too-large file shows a read-only screen with its limit and a download', () => {
    doc.loadError = { kind: 'tooLarge', maxBytes: 4 * 1024 * 1024 };
    render(<CodeEditor file={file} onClose={vi.fn()} isSidebar />);

    expect(screen.queryByTestId('editor-surface')).toBeNull();
    expect(screen.getByText('loadError.tooLargeTitle')).toBeTruthy();
    expect(screen.getByText(/loadError\.tooLargeMessage .*"maxSize":"4"/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /binaryFile\.download/ })).toBeTruthy();
  });

  it('any other failure shows the generic read-only screen', () => {
    doc.loadError = { kind: 'failed' };
    render(<CodeEditor file={file} onClose={vi.fn()} isSidebar />);

    expect(screen.queryByTestId('editor-surface')).toBeNull();
    expect(screen.getByText('loadError.failedTitle')).toBeTruthy();
  });

  it('without a load error the editable surface is shown', () => {
    doc.loadError = null;
    render(<CodeEditor file={file} onClose={vi.fn()} isSidebar />);

    expect(screen.getByTestId('editor-surface')).toBeTruthy();
  });
});
