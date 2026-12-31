/**
 * T-2206 — the composer draft (text, images, files) belongs to its conversation.
 * Acceptance tests in the owner's terms: switching projects or sessions swaps
 * the whole draft, the new-session button carries it, a reload keeps the image,
 * a confirmed send clears it, and the old per-project text drafts migrate.
 *
 * Run: NODE_ENV=test npx vitest run src/components/chat/hooks/useChatComposerState.drafts.test.tsx
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string, opts?: any) => opts?.defaultValue ?? key, i18n: { language: 'en' } }),
}));
vi.mock('../../auth/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, username: 'owner' } }),
}));
vi.mock('./useSlashCommands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./useSlashCommands')>();
  return {
    ...actual,
    useSlashCommands: () => ({
      slashCommands: [], slashCommandsCount: 0, filteredCommands: [], frequentCommands: [],
      commandQuery: '', showCommandMenu: false, selectedCommandIndex: 0,
      resetCommandMenuState: () => {}, handleCommandSelect: () => {}, handleToggleCommandMenu: () => {},
      handleCommandInputChange: () => {}, handleCommandMenuKeyDown: () => false,
    }),
  };
});
vi.mock('./useFileMentions', () => ({
  useFileMentions: () => ({
    showFileDropdown: false, filteredFiles: [], selectedFileIndex: 0, renderInputWithMentions: () => null,
    selectFile: () => {}, setCursorPosition: () => {}, handleFileMentionsKeyDown: () => false,
  }),
}));
vi.mock('../../../utils/api', () => ({
  authenticatedFetch: async () => ({ ok: true, json: async () => ({ images: [], files: [] }) }),
}));
// jsdom has no IndexedDB or Web Locks: the same legacy-writer adapter as the other composer tests.
vi.mock('../utils/messageOutbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/messageOutbox')>();
  return {
    ...actual,
    recordOutboxEntryDurably: vi.fn(async (input: Parameters<typeof actual.recordOutboxEntry>[0]) =>
      actual.recordOutboxEntry(input)),
    markOutboxPendingDurably: vi.fn(async (id: string) =>
      (actual.markOutboxPending(id) ? actual.getOutboxSnapshot().find((entry) => entry.id === id) ?? null : null)),
  };
});

import { clearOutbox, recordOutboxEntry, recordOutboxEntryDurably, setOutboxBlobStore, setOutboxUser } from '../utils/messageOutbox';
import { hasDraft, resetDraftMemoryForTests, setDraftBlobStore } from '../drafts/draftStore';
import type { DraftBlobStore } from '../drafts/draftBlobStore';
import { beginSessionProcessConnectionEpoch, resetSessionProcessStates, setSessionProcessState } from '../../../stores/sessionProcessStateStore';

import { useChatComposerState } from './useChatComposerState';

const projectA = { projectId: 'proj-a', name: 'a', path: '/a', fullPath: '/a' };
const projectB = { projectId: 'proj-b', name: 'b', path: '/b', fullPath: '/b' };
const fakeEvent = { preventDefault: () => {} } as any;

type View = { project: typeof projectA; sessionId: string | null; trigger: number };

/** Reads after a macrotask, like a real IndexedDB open, so a racing delete would win. */
function memoryDraftBlobs(): DraftBlobStore {
  const map = new Map<string, File>();
  return {
    put: async (key, file) => { map.set(key, file); },
    getMany: async (keys) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return new Map(keys.flatMap((key) => (map.has(key) ? [[key, map.get(key)!] as const] : [])));
    },
    deleteMany: async (keys) => { keys.forEach((key) => map.delete(key)); },
    listKeys: async () => [...map.keys()],
  };
}

function propsFor(view: View, sent: unknown[]) {
  return {
    selectedProject: view.project,
    selectedSession: view.sessionId ? { id: view.sessionId } : null,
    currentSessionId: view.sessionId,
    newSessionTrigger: view.trigger,
    provider: 'claude', displayProvider: 'claude', engineProvider: null,
    permissionMode: 'default', cyclePermissionMode: () => {},
    claudeModel: 'c', codexModel: 'x', antigravityModel: 'a', opencodeModel: 'o', deepseekModel: 'd', glmModel: 'g',
    isLoading: false, canAbortSession: false, tokenBudget: null,
    sendMessage: (message: unknown) => { sent.push(message); return { ok: true }; },
    pendingViewSessionRef: { current: null },
    scrollToBottom: () => {}, addMessage: () => view.sessionId, setIsLoading: () => {},
    setCanAbortSession: () => {}, setClaudeStatus: () => {}, setIsUserScrolledUp: () => {},
    setPendingPermissionRequests: () => {},
    verifyMessageDelivered: async () => false,
  } as any;
}

function openComposer(initial: View) {
  const sent: unknown[] = [];
  const rendered = renderHook((view: View) => useChatComposerState(propsFor(view, sent)), { initialProps: initial });
  return { ...rendered, sent, go: (view: View) => act(() => rendered.rerender(view)) };
}

const image = (name = 'shot.png', size = 10) => new File([new Uint8Array(size)], name, { type: 'image/png' });

/** Start with a stored image and delay the first read until the composer has changed. */
function deferFirstImageRead(at: View) {
  const store = memoryDraftBlobs();
  setDraftBlobStore(store);
  const first = openComposer(at);
  act(() => first.result.current.setAttachedImages([image()]));
  first.unmount();
  resetDraftMemoryForTests();
  let finish!: () => void;
  vi.spyOn(store, 'getMany').mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve(new Map());
  }));
  return () => finish();
}

beforeEach(() => {
  localStorage.clear();
  resetDraftMemoryForTests();
  setDraftBlobStore(memoryDraftBlobs());
  setOutboxBlobStore(null);
  clearOutbox();
  setOutboxUser(2);
  resetSessionProcessStates();
  const epoch = beginSessionProcessConnectionEpoch();
  ['s-1', 's-2'].forEach((id) => setSessionProcessState(id, 'idle', { epoch, authoritative: true }));
  localStorage.setItem('claude-settings', JSON.stringify({ allowedTools: [], disallowedTools: [], skipPermissions: true }));
});

describe('the draft belongs to its conversation (T-2206)', () => {
  it('an image attached in project A is not in project B, and is back in A', () => {
    const shot = image();
    const view = openComposer({ project: projectA, sessionId: null, trigger: 0 });
    act(() => { view.result.current.setInput('for A'); view.result.current.setAttachedImages([shot]); });
    view.go({ project: projectB, sessionId: null, trigger: 0 });
    expect(view.result.current.input).toBe('');
    expect(view.result.current.attachedImages).toEqual([]);
    view.go({ project: projectA, sessionId: null, trigger: 0 });
    expect(view.result.current.input).toBe('for A');
    expect(view.result.current.attachedImages).toEqual([shot]);
  });

  it('moving between existing sessions keeps each draft in its own session', () => {
    const view = openComposer({ project: projectA, sessionId: 's-1', trigger: 0 });
    act(() => view.result.current.setInput('only for S1'));
    view.go({ project: projectA, sessionId: 's-2', trigger: 0 });
    expect(view.result.current.input).toBe('');
    view.go({ project: projectA, sessionId: 's-1', trigger: 0 });
    expect(view.result.current.input).toBe('only for S1');
  });

  it('the new-session button carries the draft and empties the session it left', () => {
    const shot = image();
    const view = openComposer({ project: projectA, sessionId: 's-1', trigger: 0 });
    act(() => { view.result.current.setInput('take me along'); view.result.current.setAttachedImages([shot]); });
    view.go({ project: projectB, sessionId: null, trigger: 1 });
    expect(view.result.current.input).toBe('take me along');
    expect(view.result.current.attachedImages).toEqual([shot]);
    expect(hasDraft('s-1')).toBe(false);
    expect(hasDraft('new:proj-b')).toBe(true);
    view.go({ project: projectA, sessionId: 's-1', trigger: 1 });
    expect(view.result.current.input).toBe('');
  });

  it('switching project from a session (no new-session click) does not carry', () => {
    const view = openComposer({ project: projectA, sessionId: 's-1', trigger: 0 });
    act(() => view.result.current.setInput('stay in S1'));
    view.go({ project: projectB, sessionId: null, trigger: 0 });
    expect(view.result.current.input).toBe('');
    expect(hasDraft('s-1')).toBe(true);
  });

  it.each(['s-1', null])('B-2291: remounting keeps unsent images and files in their own conversation (%s)', async (sessionId) => {
    const at = { project: projectA, sessionId, trigger: 0 };
    const shot = image();
    const file = new File(['مسودة'], 'ملاحظات.txt');
    const first = openComposer(at);
    act(() => {
      first.result.current.setAttachedImages([shot]);
      first.result.current.setAttachedFiles([file]);
    });
    first.unmount();

    const second = openComposer(at);
    expect(second.result.current.attachedImages[0]).toBe(shot);
    expect(second.result.current.attachedFiles[0]).toBe(file);
    second.go({ ...at, sessionId: 's-2' });
    expect(second.result.current.attachedImages).toEqual([]);
    expect(second.result.current.attachedFiles).toEqual([]);
    second.unmount();

    resetDraftMemoryForTests();
    const reloaded = openComposer(at);
    const extra = image('extra.png');
    act(() => {
      reloaded.result.current.setInput('تعليق جديد');
      reloaded.result.current.setAttachedImages([extra]);
    });
    await waitFor(() => expect(reloaded.result.current.attachedImages.map(f => f.name)).toEqual(['shot.png', 'extra.png']));
    expect(reloaded.result.current.attachedFiles[0]).toBe(file);
    expect(reloaded.result.current.input).toBe('تعليق جديد');
  });

  it('B-2291: a late empty read after unmount cannot erase edits from the reopened composer', async () => {
    const at = { project: projectA, sessionId: 's-1', trigger: 0 };
    const finish = deferFirstImageRead(at);
    openComposer(at).unmount();
    const reopened = openComposer(at);
    await waitFor(() => expect(reopened.result.current.attachedImages).toHaveLength(1));
    act(() => reopened.result.current.setInput('تعليق جديد'));
    await act(async () => finish());
    reopened.unmount();
    const next = openComposer(at);
    expect(next.result.current.input).toBe('تعليق جديد');
    expect(next.result.current.attachedImages).toHaveLength(1);
  });

  it('B-2291: leaving and reopening a chat before its images load ignores the stale read', async () => {
    const at = { project: projectA, sessionId: 's-1', trigger: 0 };
    const finish = deferFirstImageRead(at);
    const view = openComposer(at);
    view.go({ ...at, sessionId: 's-2' });
    view.go(at);
    await act(async () => finish());
    await waitFor(() => expect(view.result.current.attachedImages).toHaveLength(1));
  });

  it('after a reload the text and the attached image come back', async () => {
    const shot = image();
    const first = openComposer({ project: projectA, sessionId: 's-1', trigger: 0 });
    act(() => { first.result.current.setInput('survive'); first.result.current.setAttachedImages([shot]); });
    await act(async () => { await Promise.resolve(); });
    first.unmount();
    resetDraftMemoryForTests();
    const second = openComposer({ project: projectA, sessionId: 's-1', trigger: 0 });
    expect(second.result.current.input).toBe('survive');
    await waitFor(() => expect(second.result.current.attachedImages.map((file) => file.name)).toEqual(['shot.png']));
  });

  it('a file over the 25 MB draft cap is kept but flagged as not surviving reload', () => {
    const view = openComposer({ project: projectA, sessionId: null, trigger: 0 });
    act(() => view.result.current.setAttachedImages([image('huge.png', 26 * 1024 * 1024)]));
    expect(view.result.current.draftAttachmentsVolatile).toBe(true);
    expect(view.result.current.attachedImages).toHaveLength(1);
  });

  it('a confirmed send clears the draft of that conversation', async () => {
    const view = openComposer({ project: projectA, sessionId: 's-1', trigger: 0 });
    act(() => view.result.current.setInput('send me'));
    expect(hasDraft('s-1')).toBe(true);
    await act(async () => { await view.result.current.handleSubmit(fakeEvent); });
    expect(view.sent).toHaveLength(1);
    expect(hasDraft('s-1')).toBe(false);
  });

  it('a send that creates a session leaves no draft in the new slot nor under the new session', async () => {
    const view = openComposer({ project: projectA, sessionId: null, trigger: 0 });
    act(() => view.result.current.setInput('first message'));
    await act(async () => { await view.result.current.handleSubmit(fakeEvent); });
    view.go({ project: projectA, sessionId: 's-1', trigger: 0 });
    expect(hasDraft('new:proj-a')).toBe(false);
    expect(hasDraft('s-1')).toBe(false);
    expect(view.result.current.input).toBe('');
  });

  it('text typed while the new session is being created stays with that session', async () => {
    const view = openComposer({ project: projectA, sessionId: null, trigger: 0 });
    act(() => view.result.current.setInput('first message'));
    await act(async () => { await view.result.current.handleSubmit(fakeEvent); });
    act(() => view.result.current.setInput('follow-up'));
    view.go({ project: projectA, sessionId: 's-1', trigger: 0 });
    expect(view.result.current.input).toBe('follow-up');
    expect(hasDraft('s-1')).toBe(true);
    expect(hasDraft('new:proj-a')).toBe(false);
  });

  it.each(['s-1', null])('B-2162: text typed while the send waits survives a reload (session %s)', async (sessionId) => {
    const at: View = { project: projectA, sessionId, trigger: 0 };
    const view = openComposer(at);
    act(() => view.result.current.setInput('first'));
    let release: () => void = () => {};
    vi.mocked(recordOutboxEntryDurably).mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return recordOutboxEntry(input);
    });
    let submitted: Promise<void> = Promise.resolve();
    await act(async () => { submitted = view.result.current.handleSubmit(fakeEvent) as Promise<void>; });
    act(() => view.result.current.setInput('next thought'));
    await act(async () => { release(); await submitted; });
    expect(view.sent).toHaveLength(1);
    expect(view.result.current.input).toBe('next thought');
    view.unmount();
    resetDraftMemoryForTests();
    expect(openComposer(at).result.current.input).toBe('next thought');
  });

  it('migrates the old per-project text draft into the new-conversation slot once', () => {
    localStorage.setItem('draft_input_proj-a', 'legacy words');
    const view = openComposer({ project: projectA, sessionId: null, trigger: 0 });
    expect(view.result.current.input).toBe('legacy words');
    expect(localStorage.getItem('draft_input_proj-a')).toBeNull();
  });
});
