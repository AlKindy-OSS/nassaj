/**
 * ADR-243 §1/§3 (client): a draft addressed to readable people is a NOTE. The
 * composer says so, posts it to the notes route (never the provider), also
 * while a reply runs (before the B-1469 guard), and never resends a refused
 * note as a model prompt.
 */

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiCalls: Array<{ url: string; init?: RequestInit }> = [];

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../auth/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'khalid' } }),
}));
vi.mock('react-dropzone', () => ({
  useDropzone: () => ({
    getRootProps: () => ({}),
    getInputProps: () => ({}),
    isDragActive: false,
    open: () => {},
  }),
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
// No custom slash entries at all — proves the steer intercept does not
// depend on `/steer` being present in the (empty, here) command list.
vi.mock('./useSlashCommands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./useSlashCommands')>();
  return {
    ...actual,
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
  };
});
let noteReply: { status: number; payload: unknown } = { status: 201, payload: {} };
vi.mock('../../../utils/api', () => ({
  authenticatedFetch: async (url: string, init?: RequestInit) => {
    apiCalls.push({ url, init });
    if (url.includes('/mentionable')) {
      const q = new URL(url, 'http://x').searchParams.get('q') ?? '';
      const items = ['ayat', 'sara'].filter((name) => name.startsWith(q.toLowerCase()))
        .map((username, index) => ({ userId: index + 3, username }));
      return { ok: true, status: 200, json: async () => ({ items }) };
    }
    if (url.endsWith('/notes') && init?.method === 'POST') {
      return { ok: noteReply.status < 300, status: noteReply.status, json: async () => noteReply.payload };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  },
}));
vi.mock('../utils/messageOutbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/messageOutbox')>();
  return {
    ...actual,
    recordOutboxEntryDurably: vi.fn(async (input: Parameters<typeof actual.recordOutboxEntry>[0]) => {
      const entry = actual.recordOutboxEntry(input);
      if (!entry) return null;
      if (await actual.verifyOutboxImagePersistence(entry, input.images ?? [])) return entry;
      await actual.removeOutboxEntryExplicit(entry.id);
      return null;
    }),
    markOutboxPendingDurably: vi.fn(async (id: string) => {
      if (!actual.markOutboxPending(id)) return null;
      return actual.getOutboxSnapshot().find((entry) => entry.id === id) ?? null;
    }),
  };
});

import { clearOutbox, setOutboxUser, setOutboxBlobStore } from '../utils/messageOutbox';
import { publishServerCapabilities, resetServerCapabilitiesForTests } from '../../../stores/serverCapabilitiesStore';
import { getSessionNotesSnapshot, resetSessionNotes, selectNotes } from '../../chat-notes/sessionNoteStore';

import { useChatComposerState } from './useChatComposerState';

const fakeSubmitEvent = { preventDefault: () => {} } as any;

function renderComposer(overrides: Record<string, unknown> = {}) {
  const sent: unknown[] = [];
  const onSteerSend = vi.fn();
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
    deepseekModel: 'deepseek', glmModel: 'glm', qwenModel: 'qwen',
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
    onSteerSend,
    steerAvailable: false, // consent/policy off or turn not active — the exact bug condition
    ...overrides,
  };
  return { ...renderHook(() => useChatComposerState(props as any)), sent, onSteerSend };
}

beforeEach(() => {
  clearOutbox();
  const images = new Map<string, File>();
  setOutboxBlobStore({
    put: async (key, file) => { images.set(key, file); },
    getMany: async (keys) => keys.flatMap((key) => { const file = images.get(key); return file ? [file] : []; }),
    deleteMany: async (keys) => { keys.forEach((key) => images.delete(key)); },
    clearAll: async () => { images.clear(); },
  });
  localStorage.clear();
  setOutboxUser(1);
  apiCalls.length = 0;
  resetSessionNotes();
  resetServerCapabilitiesForTests();
  publishServerCapabilities({ capabilities: { internalSessionChat: {
    supported: true, enabled: true, schema: 1, notifications: 1, chatMentions: 1, chatNotes: 1,
  } } });
  noteReply = {
    status: 201,
    payload: { note: {
      id: 11, sessionId: 's1', author: { userId: 1, username: 'khalid' }, addressees: [{ userId: 3, username: 'ayat' }],
      body: '@ayat الصور كثيرة', clientMsgId: 'x', createdAt: '2026-12-07T10:00:00Z',
    }, notified: 1 },
  };
});

const notePosts = () => apiCalls.filter((call) => call.url === '/api/sessions/s1/notes' && call.init?.method === 'POST');

async function typeDraft(view: ReturnType<typeof renderComposer>, text: string) {
  act(() => view.result.current.setInput(text));
  await vi.waitFor(() => expect(apiCalls.some((call) => call.url.includes('/mentionable'))).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });
}

describe('person note drafts', () => {
  it('classifies a leading readable @name as a note (the strip shows)', async () => {
    const view = renderComposer();
    await typeDraft(view, '@ayat الصور كثيرة');
    expect(view.result.current.noteAddressees).toEqual(['ayat']);
    act(() => view.result.current.setInput('راجع ما كتبته @ayat'));
    expect(view.result.current.noteAddressees).toBeNull();
  });

  it('sends a note while the agent runs: notes route, not the provider, no B-1469 hint', async () => {
    const view = renderComposer({ isLoading: true });
    await typeDraft(view, '@ayat الصور كثيرة');
    await act(async () => view.result.current.handleSubmit(fakeSubmitEvent));
    expect(notePosts()).toHaveLength(1);
    expect(JSON.parse(String(notePosts()[0].init?.body))).toMatchObject({ body: '@ayat الصور كثيرة' });
    expect(view.sent).toHaveLength(0);
    expect(view.result.current.sendError).toBeNull();
    expect(view.result.current.input).toBe('');
    expect(selectNotes(getSessionNotesSnapshot(), 's1').map((note) => note.id)).toEqual([11]);
  });

  it('422 not_a_note: shows the error, keeps the text, never resends as a prompt', async () => {
    noteReply = { status: 422, payload: { error: 'not_a_note' } };
    const view = renderComposer();
    await typeDraft(view, '@ayat الصور كثيرة');
    await act(async () => view.result.current.handleSubmit(fakeSubmitEvent));
    expect(notePosts()).toHaveLength(1);
    expect(view.sent).toHaveLength(0);
    expect(view.result.current.input).toBe('@ayat الصور كثيرة');
    expect(view.result.current.sendError).toBe('chatNotes.errors.not_a_note');
  });

  it('a mid-text mention stays a model prompt', async () => {
    const view = renderComposer();
    act(() => view.result.current.setInput('راجع ما كتبته @ayat'));
    await act(async () => view.result.current.handleSubmit(fakeSubmitEvent));
    expect(notePosts()).toHaveLength(0);
    expect(view.sent).toHaveLength(1);
  });
});
