import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import CodeEditor from './CodeEditor';

const api = vi.hoisted(() => ({ readFile: vi.fn(), saveFile: vi.fn() }));
vi.mock('../../../utils/api', () => ({ api }));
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
vi.mock('../hooks/useFileChangeRevision', () => ({ useFileChangeRevision: () => 0 }));
vi.mock('../../document-sharing/DocumentShareButton', () => ({ default: () => null }));
vi.mock('./subcomponents/CodeEditorSurface', () => ({
  default: ({ content, onChange, readOnly }: { content: string; readOnly?: boolean; onChange: (value: string) => void }) =>
    <textarea readOnly={readOnly} value={content} onChange={event => onChange(event.target.value)} />,
}));

const file = { name: 'a.txt', path: 'a.txt', projectId: 'p1' };
const onClose = vi.fn();
const editor = (sessionId: string, prompt = false) => (
  <CodeEditor file={{ ...file, sessionId }} onClose={onClose} closePromptOpen={prompt} isSidebar />
);

function pendingRead() {
  let resolve!: (response: Response) => void;
  api.readFile.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
  return (content: string) => act(async () => { resolve(Response.json({ content })); });
}

describe('save only after reading the current document', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.saveFile.mockImplementation(async () => Response.json({ success: true }));
  });
  afterEach(cleanup);

  it.each(['fragment', ''])('keeps chat replacements read-only until the whole file is read (%s)', async snippet => {
    const compared = { ...file, sessionId: 's', diffInfo: { old_string: 'old fragment', new_string: snippet } };
    const finish = pendingRead();
    const view = render(<CodeEditor file={compared} onClose={onClose} isSidebar />);
    await screen.findByRole('textbox');
    fireEvent.keyDown(document, { key: 's', ctrlKey: true });
    expect(api.saveFile).not.toHaveBeenCalled();
    expect(screen.queryByTitle('actions.save')).toBeNull();
    expect(screen.getByRole('textbox').hasAttribute('readonly')).toBe(true);
    expect(api.readFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'actions.openFullFile' }));
    fireEvent.keyDown(document, { key: 's', metaKey: true });
    expect(api.saveFile).not.toHaveBeenCalled();
    expect(api.readFile).toHaveBeenCalledWith('p1', 'a.txt', { sessionId: 's', confirmSecret: false });
    await finish('full text');
    fireEvent.change(screen.getByDisplayValue('full text'), { target: { value: 'full text edited' } });
    view.rerender(<CodeEditor file={{ ...compared, diffInfo: { ...compared.diffInfo } }} onClose={onClose} closePromptOpen isSidebar />);
    fireEvent.click(screen.getByText('unsavedChanges.save'));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(api.saveFile).toHaveBeenCalledWith('p1', 'a.txt', 'full text edited', { sessionId: 's', confirmSecret: false });
  });

  it('blocks shortcuts and save-and-close during load but allows an intentional empty edit', async () => {
    const finish = pendingRead();
    const view = render(editor('a', true));
    fireEvent.keyDown(document, { key: 's', ctrlKey: true });
    fireEvent.keyDown(document, { key: 's', metaKey: true });
    expect(screen.queryByText('unsavedChanges.save')).toBeNull();
    expect(screen.queryByTitle('actions.save')).toBeNull();
    expect(api.saveFile).not.toHaveBeenCalled();

    await finish('existing text');
    view.rerender(editor('a'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
    fireEvent.click(screen.getByTitle('actions.save'));
    await waitFor(() => expect(api.saveFile).toHaveBeenCalledWith('p1', 'a.txt', '', { sessionId: 'a', confirmSecret: false }));
  });

  it('ignores a previous session response while opening the same path in a new session', async () => {
    const finishA = pendingRead();
    const finishB = pendingRead();
    const view = render(editor('a'));
    view.rerender(editor('b', true));
    await finishA('old session');
    fireEvent.keyDown(document, { key: 's', ctrlKey: true });
    expect(api.saveFile).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox')).toBeNull();
    await finishB('new session');
    fireEvent.click(screen.getByText('unsavedChanges.save'));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(api.saveFile).toHaveBeenCalledWith('p1', 'a.txt', 'new session', { sessionId: 'b', confirmSecret: false });
  });

  it('does not replace current edits with a late response for a previous session', async () => {
    const finishA = pendingRead();
    const finishB = pendingRead();
    const view = render(editor('a'));
    view.rerender(editor('b'));
    await finishB('new session');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'new edit' } });
    await finishA('old session');
    expect(screen.getByDisplayValue('new edit')).toBeTruthy();
  });
});
