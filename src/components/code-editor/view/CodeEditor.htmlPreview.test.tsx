/**
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 * Acceptance: the eye button on an HTML file shows the styled page inside Nassaj.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import CodeEditor from './CodeEditor';

const { api } = vi.hoisted(() => ({ api: { readFile: vi.fn(), readFileBlob: vi.fn(), saveFile: vi.fn() } }));
vi.mock('../../../utils/api', async importOriginal => ({
  ...await importOriginal<typeof import('../../../utils/api')>(), api,
}));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t, i18n: { language: 'en' } }) };
});
vi.mock('../../../contexts/PaletteOpsContext', () => ({ usePaletteOps: () => ({ openSettings: vi.fn() }) }));
vi.mock('../hooks/useCodeEditorSettings', () => ({
  useCodeEditorSettings: () => ({
    isDarkMode: false, wordWrap: false, minimapEnabled: false, showLineNumbers: true, fontSize: 12,
  }),
}));
vi.mock('../hooks/useFileChangeRevision', () => ({ useFileChangeRevision: () => 0 }));
vi.mock('../../document-sharing/DocumentShareButton', () => ({ default: () => null }));
vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange }: { value: string; onChange?: (next: string) => void }) =>
    <textarea aria-label="source" value={value} onChange={event => onChange?.(event.target.value)} />,
}));

const page = '<!doctype html><html lang="ar" dir="rtl"><head><link rel="stylesheet" href="index.assets/css/page.css"></head><body><button>Go</button></body></html>';
const file = { projectId: 'p1', sessionId: 's1', name: 'index.html', path: 'docs/index.html' };
const showPreview = { name: 'actions.previewHtml' };
const showSource = { name: 'actions.editHtml' };
const newTab = { name: 'actions.openHtmlInNewTab' };

describe('viewing an HTML file inside Nassaj', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.readFile.mockImplementation(async () => Response.json({ content: page }));
    api.readFileBlob.mockImplementation(async () => new Response('button{color:rgb(1,2,3)}'));
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows the styled page in the pane from the eye button, without a new window', async () => {
    const open = vi.spyOn(window, 'open');
    render(<CodeEditor file={file} onClose={vi.fn()} isSidebar />);
    fireEvent.click(await screen.findByRole('button', showPreview));

    const frame = await screen.findByTitle('htmlPreview.frameTitle');
    expect(frame.tagName).toBe('IFRAME');
    expect(frame.getAttribute('srcdoc')).toContain('button{color:rgb(1,2,3)}');
    expect(frame.getAttribute('srcdoc')).toContain('<button>Go</button>');
    expect(frame.getAttribute('sandbox')?.split(' ')).toContain('allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toMatch(/same-origin|top-navigation/);
    expect(open).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(api.readFileBlob).toHaveBeenCalledWith(
      'p1', 'docs/index.assets/css/page.css', expect.objectContaining({ sessionId: 's1' }),
    );

    fireEvent.click(screen.getByRole('button', showSource));
    expect(screen.getByRole('textbox')).toBeTruthy();
  });

  it('previews unsaved edits and prepares nothing while the source is shown', async () => {
    render(<CodeEditor file={file} onClose={vi.fn()} isSidebar />);
    const source = await screen.findByRole('textbox');
    fireEvent.change(source, { target: { value: '<p>Unsaved</p><img src="a.png">' } });
    expect(api.readFileBlob).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', showPreview));
    expect((await screen.findByTitle('htmlPreview.frameTitle')).getAttribute('srcdoc')).toContain('<p>Unsaved</p>');
  });

  it('opens rendered when asked to, and keeps an edit snapshot on its source', async () => {
    const { unmount } = render(<CodeEditor file={{ ...file, openPreview: true }} onClose={vi.fn()} isSidebar />);
    expect(await screen.findByTitle('htmlPreview.frameTitle')).toBeTruthy();
    unmount();
    const diffInfo = { old_string: '<p>a</p>', new_string: '<p>b</p>' };
    render(<CodeEditor file={{ ...file, diffInfo }} onClose={vi.fn()} isSidebar />);
    expect(await screen.findByRole('textbox')).toBeTruthy();
  });

  it('opens the same styled page in a new tab, claiming the window during the click', async () => {
    const messages = new EventTarget();
    const popup = Object.assign(messages, { document: document.implementation.createHTMLDocument(''), opener: window as Window | null });
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    render(<CodeEditor file={{ ...file, openPreview: true }} onClose={vi.fn()} isSidebar />);
    fireEvent.click(await screen.findByRole('button', newTab));
    expect(open).toHaveBeenCalledWith('', '_blank');
    expect(popup.opener).toBeNull();
    await waitFor(() => expect(popup.document.querySelector('iframe')?.getAttribute('srcdoc')).toContain('rgb(1,2,3)'));
    expect(popup.document.querySelector('iframe')?.getAttribute('sandbox')).not.toMatch(/same-origin|top-navigation/);
  });

  it('shows the page without the files past the limit, and says so', async () => {
    api.readFile.mockImplementation(async () => Response.json({
      content: `<p>Text</p>${Array.from({ length: 300 }, (_, index) => `<img src="${index}.png">`).join('')}`,
    }));
    render(<CodeEditor file={{ ...file, openPreview: true }} onClose={vi.fn()} isSidebar />);
    expect((await screen.findByTitle('htmlPreview.frameTitle')).getAttribute('srcdoc')).toContain('<p>Text</p>');
    expect(screen.getByText('htmlPreview.incomplete')).toBeTruthy();
  });

  it('explains an empty page and offers the source instead of a blank pane', async () => {
    api.readFile.mockImplementation(async () => Response.json({ content: ' ' }));
    render(<CodeEditor file={{ ...file, openPreview: true }} onClose={vi.fn()} isSidebar />);
    expect((await screen.findByRole('alert')).textContent).toBe('htmlPreview.empty');
    fireEvent.click(screen.getByRole('button', { name: 'htmlPreview.showSource' }));
    expect(screen.getByRole('textbox')).toBeTruthy();
  });

  it('never opens a window for a page message; it only offers the address', async () => {
    const open = vi.spyOn(window, 'open');
    render(<CodeEditor file={{ ...file, openPreview: true }} onClose={vi.fn()} isSidebar />);
    const frame = await screen.findByTitle<HTMLIFrameElement>('htmlPreview.frameTitle');
    const ask = (url: string) => act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { type: 'nassaj-html-preview-link', url }, source: frame.contentWindow,
      }));
    });
    ask('https://site.test/a?b=<i>');
    const link = screen.getByRole('link', { name: 'htmlPreview.openLink' });
    expect([link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel')])
      .toEqual(['https://site.test/a?b=%3Ci%3E', '_blank', 'noopener noreferrer']);
    expect(screen.getByText('https://site.test/a?b=%3Ci%3E').closest('[dir="ltr"]')).not.toBeNull();
    ask('https://other.test/');
    expect(screen.queryByText('https://other.test/')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'htmlPreview.dismiss' }));
    expect(screen.queryByRole('link')).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('says that a link to another project file does not open', async () => {
    render(<CodeEditor file={{ ...file, openPreview: true }} onClose={vi.fn()} isSidebar />);
    const frame = await screen.findByTitle<HTMLIFrameElement>('htmlPreview.frameTitle');
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { type: 'nassaj-html-preview-link', url: 'other.html' }, source: frame.contentWindow,
      }));
    });
    expect(screen.getByText('htmlPreview.unsupportedLink')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('replaces a page that navigated its frame away with a way back', async () => {
    render(<CodeEditor file={{ ...file, openPreview: true }} onClose={vi.fn()} isSidebar />);
    const frame = await screen.findByTitle('htmlPreview.frameTitle');
    // The page's own load, then the one its navigation causes.
    fireEvent.load(frame);
    fireEvent.load(frame);
    expect(screen.getByRole('alert').textContent).toContain('htmlPreview.leftPage');
    fireEvent.click(screen.getByRole('button', { name: 'htmlPreview.reload' }));
    expect(await screen.findByTitle('htmlPreview.frameTitle')).toBeTruthy();
  });
});
