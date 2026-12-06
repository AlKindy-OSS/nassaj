/**
 * Owner report (Android, 2026-12-02): a screenshot is attached, Send is
 * pressed, and "nothing happens". The composer must say where a send with
 * attachments stands: uploading, uploaded, or failed — and at which step.
 *
 * Run: NODE_ENV=test npx vitest run src/components/chat/hooks/useChatComposerState.attachmentSendStatus.test.tsx
 */

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const MB = 1024 * 1024;

const translation = {
  t: (key: string, options?: Record<string, unknown>) =>
    options ? `${key}:${JSON.stringify(options)}` : key,
  i18n: { language: 'en' },
};
vi.mock('react-i18next', () => ({ useTranslation: () => translation }));
vi.mock('../../auth/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'owner', role: 'owner' } }),
}));
const dropzone: { onDropRejected?: (rejections: unknown[]) => void } = {};
vi.mock('react-dropzone', () => ({
  useDropzone: (options: typeof dropzone) => {
    dropzone.onDropRejected = options.onDropRejected;
    return { getRootProps: () => ({}), getInputProps: () => ({}), isDragActive: false, open: () => {} };
  },
}));
vi.mock('./useFileMentions', () => ({
  useFileMentions: () => ({
    showFileDropdown: false,
    filteredFiles: [],
    selectedFileIndex: 0,
    renderInputWithMentions: () => null,
    selectFile: () => {},
    setCursorPosition: () => {},
    handleFileMentionsKeyDown: () => false,
  }),
}));
vi.mock('./useSlashCommands', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./useSlashCommands')>()),
  useSlashCommands: () => ({
    slashCommands: [],
    slashCommandsCount: 0,
    filteredCommands: [],
    frequentCommands: [],
    commandQuery: '',
    showCommandMenu: false,
    selectedCommandIndex: -1,
    resetCommandMenuState: () => {},
    handleCommandSelect: () => {},
    handleToggleCommandMenu: () => {},
    handleCommandInputChange: () => {},
    handleCommandMenuKeyDown: () => false,
  }),
}));
vi.mock('../utils/messageOutbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/messageOutbox')>();
  return {
    ...actual,
    // jsdom has no IndexedDB; the durable write itself is covered by outboxComposerSubmit.
    recordOutboxEntryDurably: vi.fn(async (input: Parameters<typeof actual.recordOutboxEntry>[0]) =>
      ({ ...input, images: [] })),
  };
});

type FakeResponse = { ok: boolean; status: number; json: () => Promise<unknown> };
const fetchCalls: string[] = [];
let respond: (url: string) => Promise<FakeResponse>;
vi.mock('../../../utils/api', () => ({
  authenticatedFetch: (url: string) => {
    fetchCalls.push(url);
    return respond(url);
  },
}));

import { useChatComposerState } from './useChatComposerState';

const okUpload = async (): Promise<FakeResponse> => ({
  ok: true, status: 200, json: async () => ({ images: [{ name: 'shot.png', data: 'data:image/png;base64,eA==' }], files: [] }),
});

function renderComposer(overrides: Record<string, unknown> = {}) {
  const sent: unknown[] = [];
  const props = {
    selectedProject: { projectId: 'p1', name: 'p', path: '/p', fullPath: '/p' },
    selectedSession: { id: 's1', __provider: 'claude' },
    currentSessionId: 's1',
    provider: 'claude',
    displayProvider: 'claude',
    engineProvider: null,
    permissionMode: 'default',
    cyclePermissionMode: () => {},
    cursorModel: 'cursor', claudeModel: 'claude', codexModel: 'gpt-5',
    antigravityModel: 'ag', opencodeModel: 'oc', hermesModel: 'hermes', kimiModel: 'kimi',
    deepseekModel: 'deepseek', glmModel: 'glm',
    isLoading: false,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage: (message: unknown) => { sent.push(message); return { ok: true }; },
    pendingViewSessionRef: { current: null },
    scrollToBottom: () => {},
    addMessage: () => {},
    setIsLoading: () => {},
    setCanAbortSession: () => {},
    setClaudeStatus: () => {},
    setIsUserScrolledUp: () => {},
    setPendingPermissionRequests: () => {},
    onBtwQuery: () => {},
    ...overrides,
  };
  const view = renderHook(() => useChatComposerState(props as any));
  return { view, sent };
}

const fakeEvent = { preventDefault: () => {} } as any;
/** The failure reason, or '' when the status is not a failure. */
const reasonOf = (status: { phase: string; reason?: string } | null) => status?.reason ?? '';
const screenshot = () => new File(['x'], 'shot.png', { type: 'image/png' });

beforeEach(() => {
  fetchCalls.length = 0;
  respond = okUpload;
  localStorage.clear();
});

describe('send with attachments shows where it stands', () => {
  it('while uploading, the user sees an uploading indicator', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    respond = async () => { await gate; return okUpload(); };
    const { view } = renderComposer();
    act(() => view.result.current.setAttachedImages([screenshot()]));

    let pending!: Promise<void>;
    act(() => { pending = view.result.current.handleSubmit(fakeEvent) as Promise<void>; });
    expect(view.result.current.attachmentSendStatus).toEqual({ phase: 'uploading' });

    await act(async () => { release(); await pending; });
    expect(view.result.current.attachmentSendStatus).toBeNull();
    expect(view.result.current.attachedImages).toHaveLength(0);
  });

  it('when the image upload fails, the user sees an upload error with status and server text', async () => {
    respond = async () => ({ ok: false, status: 413, json: async () => ({ error: 'File too large' }) });
    const { view, sent } = renderComposer();
    act(() => view.result.current.setAttachedImages([screenshot()]));
    await act(async () => { await view.result.current.handleSubmit(fakeEvent); });

    const status = view.result.current.attachmentSendStatus;
    expect(status).toMatchObject({ phase: 'failed', step: 'upload' });
    expect(reasonOf(status)).toContain('413');
    expect(reasonOf(status)).toContain('File too large');
    expect(sent).toHaveLength(0);
    expect(view.result.current.attachedImages).toHaveLength(1);
  });

  it('a network failure during upload is named as a network error', async () => {
    respond = async () => { throw new TypeError('Failed to fetch'); };
    const { view } = renderComposer();
    act(() => view.result.current.setAttachedImages([screenshot()]));
    await act(async () => { await view.result.current.handleSubmit(fakeEvent); });
    expect(view.result.current.attachmentSendStatus).toMatchObject({
      phase: 'failed', step: 'upload',
    });
    expect(reasonOf(view.result.current.attachmentSendStatus)).toContain('composer.attachments.networkError');
  });

  it('a send blocked before upload says so instead of doing nothing', async () => {
    const { view } = renderComposer({ selectedProject: null });
    act(() => view.result.current.setAttachedImages([screenshot()]));
    await act(async () => { await view.result.current.handleSubmit(fakeEvent); });
    expect(view.result.current.attachmentSendStatus).toMatchObject({
      phase: 'failed', step: 'blocked', reason: 'composer.attachments.blockedNoProject',
    });
    expect(fetchCalls).toHaveLength(0);
  });

  it('a file attached alone (no text, no image) is sent, not silently ignored', async () => {
    respond = async (url) => (url.endsWith('/upload-attachments')
      ? { ok: true, status: 200, json: async () => ({ files: [{ name: 'a.pdf', path: '/p/a.pdf' }] }) }
      : okUpload());
    const { view, sent } = renderComposer();
    act(() => view.result.current.handleNonImageFiles([new File(['x'], 'a.pdf', { type: 'application/pdf' })]));
    await act(async () => { await view.result.current.handleSubmit(fakeEvent); });
    expect(fetchCalls.some((url) => url.endsWith('/upload-attachments'))).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('a rejected oversized image keeps a visible, localized error', () => {
    const { view } = renderComposer();
    const big = screenshot();
    Object.defineProperty(big, 'size', { value: 6 * MB });
    act(() => view.result.current.handleImageFiles([big]));
    expect(view.result.current.attachedImages).toHaveLength(0);
    expect(view.result.current.imageErrors.get('shot.png')).toBe('composer.attachments.imageTooLarge:{"maxMb":5}');
  });

  it('a file the picker refuses (type or size) shows an error instead of vanishing', () => {
    const { view } = renderComposer();
    act(() => dropzone.onDropRejected?.([
      { file: new File(['x'], 'photo.heic', { type: 'image/heic' }), errors: [{ code: 'file-invalid-type', message: '' }] },
      { file: new File(['x'], 'huge.zip', { type: 'application/zip' }), errors: [{ code: 'file-too-large', message: '' }] },
    ]));
    expect(view.result.current.imageErrors.get('photo.heic')).toBe('fileAttachment.errorType');
    expect(view.result.current.fileErrors.get('huge.zip')).toMatch(/^fileAttachment\.errorSize/);
  });

  it('dismissing clears the failure and the rejected-file errors', async () => {
    respond = async () => ({ ok: false, status: 500, json: async () => ({}) });
    const { view } = renderComposer();
    const big = screenshot();
    Object.defineProperty(big, 'size', { value: 6 * MB });
    act(() => view.result.current.handleImageFiles([big]));
    act(() => view.result.current.setAttachedImages([screenshot()]));
    await act(async () => { await view.result.current.handleSubmit(fakeEvent); });
    expect(view.result.current.attachmentSendStatus?.phase).toBe('failed');
    act(() => view.result.current.dismissAttachmentAlerts());
    expect(view.result.current.attachmentSendStatus).toBeNull();
    expect(view.result.current.imageErrors.size).toBe(0);
  });
});
