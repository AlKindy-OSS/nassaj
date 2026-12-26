/**
 * B-2239 — a steer that reached a turn which had just ended stayed in the
 * composer and needed a second press. It now goes out once as a normal message.
 * Runs the real useSessionSteer, auto prefix and composer.
 */
import { useMemo } from 'react';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const uploads: string[] = [];

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../../auth/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, username: 'khalid' } }) }));
vi.mock('react-dropzone', () => ({
  useDropzone: () => ({ getRootProps: () => ({}), getInputProps: () => ({}), isDragActive: false, open: () => {} }),
}));
vi.mock('./useSlashCommands', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./useSlashCommands')>()),
  useSlashCommands: () => ({
    slashCommands: [], slashCommandsCount: 0, filteredCommands: [], frequentCommands: [],
    commandQuery: '', showCommandMenu: false, selectedCommandIndex: 0,
    resetCommandMenuState: () => {}, handleCommandSelect: () => {}, handleToggleCommandMenu: () => {},
    handleCommandInputChange: () => {}, handleCommandMenuKeyDown: () => false,
  }),
}));
vi.mock('./useFileMentions', () => ({
  useFileMentions: () => ({
    showFileDropdown: false, filteredFiles: [], selectedFileIndex: 0, renderInputWithMentions: () => null,
    selectFile: () => {}, setCursorPosition: () => {}, handleFileMentionsKeyDown: () => false,
  }),
}));
vi.mock('../../../utils/api', () => ({
  authenticatedFetch: async (url: string) => {
    uploads.push(url);
    const body = url.endsWith('/upload-images')
      ? { images: [{ name: 'shot.png', data: 'data:image/png;base64,AAAA', mimeType: 'image/png' }] } : {};
    return { ok: true, status: 200, json: async () => body };
  },
}));
const outbox = vi.hoisted(() => ({ storageFull: false }));
vi.mock('../utils/messageOutbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/messageOutbox')>();
  return {
    ...actual,
    recordOutboxEntryDurably: async (entry: Parameters<typeof actual.recordOutboxEntry>[0]) =>
      (outbox.storageFull ? null : actual.recordOutboxEntry(entry)),
  };
});

import { useSessionSteer } from '../../session-steer/useSessionSteer';
import { resetDraftMemoryForTests, setDraftBlobStore } from '../drafts/draftStore';
import { clearOutbox, setOutboxBlobStore, setOutboxUser } from '../utils/messageOutbox';

import { useAutoSteerPrefix } from './useAutoSteerPrefix';
import { useChatComposerState } from './useChatComposerState';

const fakeEvent = { preventDefault: () => {} } as any;
const TURN = { type: 'steer-turn-state', sessionId: 's1', turnId: 't1', starterUserId: 1,
  steerable: true, starterSteerable: true, capability: { midTurnInjection: true } };

type View = { sessionId: string; isLoading: boolean; frames: unknown[] };

function open(initial: Partial<View> = {}) {
  let view: View = { sessionId: 's1', isLoading: true, frames: [TURN], ...initial };
  const wire: any[] = [];
  const onSteerTurnEnded = vi.fn();
  const sendMessage = (message: unknown) => { wire.push(message); return { ok: true }; };
  const noop = () => {};
  const reconnect = async () => true;
  const selectedProject = { projectId: 'p1', name: 'p', path: '/p', fullPath: '/p' };
  const pendingViewSessionRef = { current: null };
  const rendered = renderHook((props: View) => {
    const controlEvents = useMemo(() => ({
      events: props.frames.map((frame, index) => ({ seq: index + 1, frame })), droppedBeforeSeq: 0,
    }), [props.frames]);
    const selectedSession = useMemo(() => ({ id: props.sessionId, __provider: 'claude' }), [props.sessionId]);
    const steer = useSessionSteer({
      sessionId: props.sessionId, currentUserId: 1, sendMessage, controlEvents, reconnect,
    });
    const composer = useChatComposerState({
      selectedProject, selectedSession, currentSessionId: props.sessionId,
      provider: 'claude', displayProvider: 'claude', engineProvider: null, permissionMode: 'default',
      cyclePermissionMode: noop, claudeModel: 'claude', isLoading: props.isLoading, canAbortSession: false,
      tokenBudget: null, sendMessage, pendingViewSessionRef, scrollToBottom: noop,
      addMessage: noop, setIsLoading: noop, setCanAbortSession: noop, setClaudeStatus: noop,
      setIsUserScrolledUp: noop, setPendingPermissionRequests: noop,
      onSteerSend: async (text: string, images?: unknown[], files?: any[]) => {
        const outcome = await steer.sendSteer(text, images, files);
        return outcome.ok || outcome.code === 'turn_not_active' ? (outcome.ok || 'turn_not_active') : false;
      },
      onSteerTurnEnded, steerAvailable: steer.canSteer,
    } as any);
    useAutoSteerPrefix({ input: composer.input, setInput: composer.setInput, canSteer: steer.canSteer,
      hasAttachments: composer.attachedImages.length > 0, textareaRef: composer.textareaRef as any });
    return composer;
  }, { initialProps: view });
  const go = async (next: Partial<View>) => {
    view = { ...view, ...next };
    await act(async () => { rendered.rerender(view); });
  };
  const answer = (code: string, turnId = 't1') => go({ frames: [...view.frames, {
    type: 'session-steer-result', sessionId: 's1', turnId, ok: false, status: 409, code,
    clientMsgId: wire.filter((m) => m.type === 'session-steer').at(-1).clientMsgId,
  }] });
  const endRun = () => go({ isLoading: false, frames: [...view.frames, { kind: 'complete', sessionId: 's1' }] });
  const type = (text: string) => act(async () => { rendered.result.current.setInput(text); });
  const press = () => act(async () => { void rendered.result.current.handleSubmit(fakeEvent); });
  const normal = () => wire.filter((m) => m.type !== 'session-steer');
  const steers = () => wire.filter((m) => m.type === 'session-steer');
  return { result: rendered.result, go, answer, endRun, type, press, normal, steers, onSteerTurnEnded };
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  resetDraftMemoryForTests();
  setDraftBlobStore(null);
  setOutboxBlobStore(null);
  clearOutbox();
  setOutboxUser(1);
  uploads.length = 0;
  outbox.storageFull = false;
});
afterEach(() => vi.useRealTimers());

describe('a steer to a turn that just ended (B-2239)', () => {
  it('goes out once as a normal message when the run ends, and the composer clears', async () => {
    const chat = open();
    await chat.type('and the tests');
    expect(chat.result.current.input).toBe('/steer and the tests');
    await chat.press();
    await chat.answer('turn_not_active');
    expect(chat.normal()).toHaveLength(0); // the client still believes the reply runs
    await chat.endRun();
    expect(chat.normal()).toHaveLength(1);
    expect(chat.normal()[0]).toMatchObject({ command: 'and the tests' });
    expect(chat.result.current.input).toBe('');
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect([chat.normal().length, chat.steers().length]).toEqual([1, 1]);
    expect(chat.onSteerTurnEnded).not.toHaveBeenCalled();
  });

  it('also when the end of the run was known before the answer', async () => {
    const chat = open();
    await chat.type('and the tests');
    await chat.press();
    await chat.endRun();
    await chat.answer('turn_not_active');
    expect(chat.normal()).toHaveLength(1);
    expect(chat.result.current.input).toBe('');
  });

  it('also for a typed /steer that never left the browser because no turn runs', async () => {
    const chat = open({ isLoading: false, frames: [] });
    await chat.type('/steer look here');
    await chat.press();
    expect(chat.steers()).toHaveLength(0);
    expect(chat.normal()).toHaveLength(1);
    expect(chat.normal()[0]).toMatchObject({ command: 'look here' });
    expect(chat.result.current.input).toBe('');
  });

  it.each([false, true])('carries the image too; nothing is lost if that send is refused (%s)', async (refusedToo) => {
    const chat = open();
    await act(async () => { chat.result.current.setAttachedImages([new File(['x'], 'shot.png', { type: 'image/png' })]); });
    await chat.type('/steer this one');
    await chat.press();
    await chat.answer('turn_not_active');
    outbox.storageFull = refusedToo;
    await chat.endRun();
    if (!refusedToo) {
      expect(chat.normal()).toHaveLength(1);
      expect(chat.normal()[0].options.images).toHaveLength(1);
      expect([chat.result.current.input, chat.result.current.attachedImages.length]).toEqual(['', 0]);
      return;
    }
    expect(chat.normal()).toHaveLength(0);
    expect(uploads.filter((url) => url.endsWith('/upload-images'))).toHaveLength(2);
    expect(chat.result.current.input).toBe('this one');
    expect(chat.result.current.attachedImages).toHaveLength(1);
  });

  it.each(['steer_rate_limited', 'steer_not_consented', 'internal_error'])('never after %s', async (code) => {
    const chat = open();
    await chat.type('and the tests');
    await chat.press();
    await chat.answer(code);
    await chat.endRun();
    expect(chat.normal()).toHaveLength(0);
    expect(chat.result.current.input).toBe('and the tests');
  });

  it('never when the first try got no answer: the server may have recorded it', async () => {
    const chat = open();
    await chat.type('and the tests');
    await chat.press();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_100); });
    expect(chat.steers()).toHaveLength(2);
    await chat.answer('turn_not_active');
    await chat.endRun();
    expect(chat.normal()).toHaveLength(0);
    expect(chat.result.current.input).toBe('and the tests');
  });

  it('never into another conversation; the text waits in its own', async () => {
    const chat = open();
    await chat.type('and the tests');
    await chat.press();
    await chat.answer('turn_not_active');
    await chat.go({ sessionId: 's2', isLoading: false });
    expect(chat.normal()).toHaveLength(0);
    expect(chat.result.current.input).toBe('');
    await chat.go({ sessionId: 's1' });
    expect(chat.normal()).toHaveLength(0);
    expect(chat.result.current.input).toContain('and the tests');
  });

  it('nor when the answer arrives after the switch', async () => {
    const chat = open();
    await chat.type('and the tests');
    await chat.press();
    await chat.go({ sessionId: 's2', isLoading: false });
    await chat.answer('turn_not_active');
    expect(chat.normal()).toHaveLength(0);
    expect(chat.result.current.input).toBe('');
  });

  it('a run that does not end gives the notice, keeps the text and sends nothing later', async () => {
    const chat = open();
    await chat.type('and the tests');
    await chat.press();
    await chat.answer('turn_not_active');
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(chat.onSteerTurnEnded).toHaveBeenCalledTimes(1);
    expect(chat.onSteerTurnEnded).toHaveBeenCalledWith('and the tests');
    expect(chat.result.current.input).toBe('/steer and the tests');
    await chat.endRun();
    expect(chat.normal()).toHaveLength(0);
  });

  it('text rewritten during the wait stays, and the steer text goes to the notice', async () => {
    const chat = open();
    await chat.type('and the tests');
    await chat.press();
    await chat.type('/steer something else');
    await chat.answer('turn_not_active');
    await chat.endRun();
    expect(chat.normal()).toHaveLength(0);
    expect(chat.onSteerTurnEnded).toHaveBeenCalledWith('and the tests');
    expect(chat.result.current.input).toBe('something else');
  });

  it('a slash command inside a steer is never run by itself', async () => {
    const chat = open();
    await chat.type('/steer /clear');
    await chat.press();
    await chat.answer('turn_not_active');
    await chat.endRun();
    expect(chat.normal()).toHaveLength(0);
    expect(chat.onSteerTurnEnded).toHaveBeenCalledWith('/clear');
    expect(chat.result.current.input).toBe('/clear');
  });
});
