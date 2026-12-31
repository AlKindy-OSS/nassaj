/**
 * The composer's per-file attachment cap follows the owner's storage policy
 * (`attachmentMaxMb`), not a hardcoded number: both the size check and the
 * dropzone's `maxSize` use it, and the error names the real limit.
 *
 * Run: NODE_ENV=test npx vitest run src/components/chat/hooks/useChatComposerState.attachmentLimit.test.tsx
 */

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const MB = 1024 * 1024;
let policyMaxMb = 50;
const dropzoneOptions: Array<{ maxSize?: number; maxFiles?: number; onDrop?: (files: File[]) => void }> = [];

const translation = {
  t: (key: string, options?: Record<string, unknown>) =>
    options?.maxMb !== undefined ? `${key}:${String(options.maxMb)}` : key,
  i18n: { language: 'en' },
};
vi.mock('react-i18next', () => ({ useTranslation: () => translation }));
vi.mock('../../auth/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'owner', role: 'owner' } }),
}));
vi.mock('react-dropzone', () => ({
  useDropzone: (options: { maxSize?: number; maxFiles?: number; onDrop?: (files: File[]) => void }) => {
    dropzoneOptions.push(options);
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
vi.mock('../../../hooks/useAttachmentMaxMb', () => ({
  useAttachmentMaxMb: () => policyMaxMb,
}));
vi.mock('../../../utils/api', () => ({
  authenticatedFetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
}));

import { publishStoragePolicy, resetStoragePolicyForTests } from '../../../utils/storagePolicy';

import { resetDraftMemoryForTests } from '../drafts/draftStore';
import { useChatComposerState } from './useChatComposerState';

function renderComposer() {
  const props = {
    selectedProject: { projectId: 'p1', name: 'p', path: '/p', fullPath: '/p' },
    selectedSession: { id: 's1', __provider: 'claude' },
    currentSessionId: 's1',
    provider: 'claude',
    displayProvider: 'claude',
    engineProvider: null,
    permissionMode: 'default',
    cyclePermissionMode: () => {},
    claudeModel: 'claude', codexModel: 'gpt-5',
    antigravityModel: 'ag', opencodeModel: 'oc', hermesModel: 'hermes', kimiModel: 'kimi',
    deepseekModel: 'deepseek', glmModel: 'glm',
    isLoading: false,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage: () => ({ ok: true }),
    pendingViewSessionRef: { current: null },
    scrollToBottom: () => {},
    addMessage: () => {},
    setIsLoading: () => {},
    setCanAbortSession: () => {},
    setClaudeStatus: () => {},
    setIsUserScrolledUp: () => {},
    setPendingPermissionRequests: () => {},
    onBtwQuery: () => {},
  };
  return renderHook(() => useChatComposerState(props as any));
}

function pdfOfSize(name: string, bytes: number): File {
  const file = new File(['x'], name, { type: 'application/pdf' });
  Object.defineProperty(file, 'size', { value: bytes });
  return file;
}

beforeEach(() => {
  resetStoragePolicyForTests();
  policyMaxMb = 50;
  dropzoneOptions.length = 0;
  localStorage.clear();
  resetDraftMemoryForTests();
});

describe('composer attachment size limit follows the storage policy', () => {
  it('by default (50 MB) refuses a 60 MB file early, naming the limit', () => {
    const view = renderComposer();
    act(() => view.result.current.handleNonImageFiles([pdfOfSize('mid.pdf', 60 * MB)]));
    expect(view.result.current.attachedFiles).toHaveLength(0);
    expect(view.result.current.fileErrors.get('mid.pdf')).toBe('fileAttachment.errorSize:50');
  });

  it('owner set 120: a 100 MB file is accepted', () => {
    policyMaxMb = 120;
    const view = renderComposer();
    act(() => view.result.current.handleNonImageFiles([pdfOfSize('big.pdf', 100 * MB)]));
    expect(view.result.current.attachedFiles.map((f: File) => f.name)).toEqual(['big.pdf']);
    expect(view.result.current.fileErrors.size).toBe(0);
  });

  it('owner set 120: a 130 MB file is refused, naming 120', () => {
    policyMaxMb = 120;
    const view = renderComposer();
    act(() => view.result.current.handleNonImageFiles([pdfOfSize('huge.pdf', 130 * MB)]));
    expect(view.result.current.attachedFiles).toHaveLength(0);
    expect(view.result.current.fileErrors.get('huge.pdf')).toBe('fileAttachment.errorSize:120');
  });

  it('the dropzone maxSize uses the policy value', () => {
    policyMaxMb = 120;
    renderComposer();
    expect(dropzoneOptions.at(-1)?.maxSize).toBe(120 * MB);
  });
});

function image(name: string, bytes: number): File {
  const file = new File(['x'], name, { type: 'image/png' });
  Object.defineProperty(file, 'size', { value: bytes });
  return file;
}

describe('owner image policy in a running composer', () => {
  it('changes the image drop and paste size without raising the document limit', () => {
    policyMaxMb = 1;
    const view = renderComposer();
    act(() => view.result.current.handleImageFiles([image('before.png', 5 * MB + 1)]));
    expect(view.result.current.imageErrors.get('before.png')).toContain(':5');
    act(() => publishStoragePolicy({ imageMaxMb: 25, imageMaxCount: 50 }));
    expect(dropzoneOptions.at(-1)?.maxSize).toBe(25 * MB);
    act(() => dropzoneOptions.at(-1)?.onDrop?.([image('exact.png', 25 * MB), pdfOfSize('doc.pdf', 2 * MB)]));
    act(() => view.result.current.handlePaste({
      clipboardData: { items: [{ type: 'image/png', getAsFile: () => image('overflow.png', 25 * MB + 1) }] },
    } as never));
    expect(view.result.current.attachedImages.map(f => f.name)).toEqual(['exact.png']);
    expect(view.result.current.attachedFiles).toHaveLength(0);
    expect(view.result.current.imageErrors.get('overflow.png')).toContain(':25');
  });

  it('keeps 15 images by default, then 50 after save, and reports the 51st', () => {
    const view = renderComposer();
    const batch = Array.from({ length: 51 }, (_, i) => image(i + '.png', 1));
    act(() => view.result.current.handleImageFiles(batch.slice(0, 16)));
    expect(view.result.current.attachedImages).toHaveLength(15);
    act(() => publishStoragePolicy({ imageMaxCount: 50 }));
    act(() => view.result.current.handleImageFiles(batch.slice(15)));
    expect(view.result.current.attachedImages).toHaveLength(50);
    expect(view.result.current.imageErrors.get('49.png')).toContain('tooManyImages');
  });

  it('refuses an over-budget batch before upload and preserves the draft', async () => {
    const view = renderComposer();
    act(() => publishStoragePolicy({ imageMaxTotalBytes: 2 * MB }));
    act(() => view.result.current.handleImageFiles([image('one.png', MB), image('two.png', MB + 1)]));
    await act(async () => { await view.result.current.handleSubmit({ preventDefault() {} } as never); });
    expect(view.result.current.attachmentSendStatus).toMatchObject({
      phase: 'failed', reason: 'composer.attachments.imageTotalTooLarge:2',
    });
    expect(view.result.current.attachedImages).toHaveLength(2);
  });
});

it('keeps the existing draft if the owner lowers the count before the next selection', () => {
  const view = renderComposer();
  act(() => view.result.current.handleImageFiles([image('a.png', 1), image('b.png', 1)]));
  act(() => publishStoragePolicy({ imageMaxCount: 1 }));
  act(() => view.result.current.handleImageFiles([image('c.png', 1)]));
  expect(view.result.current.attachedImages.map(f => f.name)).toEqual(['a.png', 'b.png']);
});
