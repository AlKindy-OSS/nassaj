/**
 * B-2026: a turn whose effort or coordination level the provider does not
 * support is refused before it reaches the socket. That refusal must not be
 * reported as "connection lost", and the outbox must not offer a transport
 * retry that can never succeed.
 *
 * Run: NODE_ENV=test npx vitest run src/components/chat/hooks/useChatComposerState.unsupportedDispatch.test.tsx
 */

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const translation = { t: (key: string) => key, i18n: { language: 'en' } };
vi.mock('react-i18next', () => ({ useTranslation: () => translation }));
vi.mock('../../auth/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'owner', role: 'owner' } }),
}));
vi.mock('react-dropzone', () => ({
  useDropzone: () => ({ getRootProps: () => ({}), getInputProps: () => ({}), isDragActive: false, open: () => {} }),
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

const outbox = vi.hoisted(() => ({ failed: [] as Array<{ id: string; code: unknown }> }));
vi.mock('../utils/messageOutbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/messageOutbox')>();
  return {
    ...actual,
    // jsdom has no IndexedDB; the durable write itself is covered by outboxComposerSubmit.
    recordOutboxEntryDurably: vi.fn(async (input: Parameters<typeof actual.recordOutboxEntry>[0]) =>
      ({ ...input, images: [] })),
    markOutboxFailed: vi.fn((id: string, reason: { code?: unknown } = {}) => {
      outbox.failed.push({ id, code: reason.code });
      return true;
    }),
  };
});

const turnGate = vi.hoisted(() => ({ refuse: false }));
vi.mock('../../../../shared/coordinationDirectives', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../shared/coordinationDirectives')>();
  return {
    ...actual,
    resolveTurnOptions: (...args: Parameters<typeof actual.resolveTurnOptions>) => (
      turnGate.refuse ? { ok: false, code: 'unsupported_effort' } : actual.resolveTurnOptions(...args)),
  };
});

import { useChatComposerState } from './useChatComposerState';

function renderComposer() {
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
  };
  const view = renderHook(() => useChatComposerState(props as any));
  return { view, sent };
}

const fakeEvent = { preventDefault: () => {} } as any;

beforeEach(() => {
  outbox.failed.length = 0;
  turnGate.refuse = false;
  localStorage.clear();
});

describe('an unsupported dispatch is not a lost connection (B-2026)', () => {
  it('shows the unsupported-options message, keeps the draft, and records no transport failure', async () => {
    const { view, sent } = renderComposer();
    act(() => view.result.current.setInput('hello'));
    turnGate.refuse = true;

    await act(async () => { await view.result.current.handleSubmit(fakeEvent); });

    expect(sent).toHaveLength(0);
    expect(view.result.current.sendError).toBe('coordinationLevel.retryUnsupported');
    expect(outbox.failed.filter(entry => entry.code === 'transport')).toEqual([]);
    expect(view.result.current.input).toBe('hello');
  });

  it('a supported dispatch still sends normally', async () => {
    const { view, sent } = renderComposer();
    act(() => view.result.current.setInput('hello'));

    await act(async () => { await view.result.current.handleSubmit(fakeEvent); });

    expect(sent).toHaveLength(1);
    expect(view.result.current.sendError).toBeNull();
  });
});
