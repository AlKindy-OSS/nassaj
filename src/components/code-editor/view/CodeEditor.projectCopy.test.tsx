import { Blob as NodeBlob } from 'node:buffer';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fileContentUrl } from '../../../utils/api';

import CodeEditor from './CodeEditor';

const { api, authenticatedFetch } = vi.hoisted(() => ({
  api: { readFile: vi.fn(), saveFile: vi.fn() },
  authenticatedFetch: vi.fn(),
}));
vi.mock('../../../utils/api', async importOriginal => ({
  ...await importOriginal<typeof import('../../../utils/api')>(), api, authenticatedFetch,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../../../contexts/PaletteOpsContext', () => ({
  usePaletteOps: () => ({ openSettings: vi.fn() }),
}));
vi.mock('../hooks/useCodeEditorSettings', () => ({
  useCodeEditorSettings: () => ({
    isDarkMode: false, wordWrap: false, minimapEnabled: false, showLineNumbers: true, fontSize: 12,
  }),
}));
vi.mock('../../document-sharing/DocumentShareButton', () => ({ default: () => null }));
vi.mock('./subcomponents/CodeEditorSurface', () => ({
  default: ({ content, readOnly }: { content: string; readOnly?: boolean }) =>
    <textarea readOnly={readOnly} defaultValue={content} />,
}));

const html = { projectId: 'p1', sessionId: 's1', name: 'portal.html', path: 'docs/previews/portal.html' };
const pdf = { ...html, name: 'portal.pdf', path: 'docs/previews/portal.pdf' };
const projectCopy = { name: /projectCopy|نسخة المشروع|project copy/i };
const missing = () => Response.json({ error: 'File not found' }, { status: 404 });
const denialCases = [
  [404, 'Session not found'],
  [403, 'Access denied'],
] as const;

function mockPdfResponse() {
  // jsdom's Blob lacks arrayBuffer(), used to validate the PDF header.
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = () => 'blob:project-pdf';
    static revokeObjectURL = vi.fn();
  });
  authenticatedFetch.mockResolvedValueOnce(
    new Response('%PDF-1.7', { headers: { 'Content-Type': 'application/pdf' } }),
  );
}

describe('opening a project copy when a chat file is missing', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('opens HTML from the project only after an explicit click and never allows saving', async () => {
    api.readFile.mockResolvedValueOnce(missing()).mockResolvedValueOnce(Response.json({ content: '<p>Project</p>' }));
    render(<CodeEditor file={html} onClose={vi.fn()} isSidebar />);

    const open = await screen.findByRole('button', projectCopy);
    expect(api.readFile).toHaveBeenCalledOnce();
    expect(api.readFile).toHaveBeenCalledWith('p1', html.path, expect.objectContaining({ sessionId: 's1' }));
    fireEvent.click(open);

    const preview = await screen.findByTitle(html.name);
    expect(preview.tagName).toBe('IFRAME');
    expect(preview.getAttribute('sandbox')).toBe('');
    expect(preview.getAttribute('srcdoc')).toContain('<p>Project</p>');
    expect(screen.getByText('projectCopy.readOnly')).toBeTruthy();
    expect(api.readFile).toHaveBeenCalledTimes(2);
    const [project, path, options] = api.readFile.mock.calls[1];
    expect([project, path, options?.sessionId ?? null]).toEqual(['p1', html.path, null]);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByTitle('actions.save')).toBeNull();
    fireEvent.keyDown(document, { key: 's', ctrlKey: true });
    fireEvent.keyDown(document, { key: 's', metaKey: true });
    expect(api.saveFile).not.toHaveBeenCalled();
  });

  it('requests the project PDF without a session only after an explicit click', async () => {
    authenticatedFetch.mockResolvedValueOnce(missing());
    mockPdfResponse();
    render(<CodeEditor file={pdf} onClose={vi.fn()} isSidebar />);

    const open = await screen.findByRole('button', projectCopy);
    expect(authenticatedFetch.mock.calls.map(([url]) => url)).toEqual([fileContentUrl('p1', pdf.path, 's1')]);
    fireEvent.click(open);

    expect((await screen.findByTitle(pdf.name)).getAttribute('src')).toBe('blob:project-pdf');
    expect(screen.getByText('projectCopy.readOnly')).toBeTruthy();
    expect(authenticatedFetch.mock.calls.map(([url]) => url)).toEqual([
      fileContentUrl('p1', pdf.path, 's1'), fileContentUrl('p1', pdf.path),
    ]);
    fireEvent.keyDown(document, { key: 's', ctrlKey: true });
    expect(api.saveFile).not.toHaveBeenCalled();
  });

  it('shows an existing PDF from the session without requesting a project copy', async () => {
    mockPdfResponse();
    render(<CodeEditor file={pdf} onClose={vi.fn()} isSidebar />);

    expect((await screen.findByTitle(pdf.name)).getAttribute('src')).toBe('blob:project-pdf');
    expect(screen.queryByRole('button', projectCopy)).toBeNull();
    expect(authenticatedFetch.mock.calls.map(([url]) => url)).toEqual([fileContentUrl('p1', pdf.path, 's1')]);
  });

  it.each(denialCases)('does not offer a project PDF on %s %s', async (status, error) => {
    authenticatedFetch.mockResolvedValueOnce(Response.json({ error }, { status }));
    render(<CodeEditor file={pdf} onClose={vi.fn()} isSidebar />);

    await screen.findByText('filePreview.error');
    expect(screen.queryByRole('button', projectCopy)).toBeNull();
    expect(authenticatedFetch).toHaveBeenCalledOnce();
  });

  it.each(denialCases)('does not offer project HTML on %s %s', async (status, error) => {
    api.readFile.mockResolvedValueOnce(Response.json({ error }, { status }));
    render(<CodeEditor file={html} onClose={vi.fn()} isSidebar />);

    await screen.findByText('loadError.failedTitle');
    expect(screen.queryByRole('button', projectCopy)).toBeNull();
    expect(api.readFile).toHaveBeenCalledOnce();
  });
});
