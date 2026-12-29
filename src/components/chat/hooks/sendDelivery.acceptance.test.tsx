/**
 * B-2278 — what the owner sees when he presses send: his text never vanishes,
 * never comes back once it was delivered, and never hangs silently.
 *
 * Runs the real WebSocketProvider, session store, steer, auto prefix, realtime
 * handlers and composer; only the socket, HTTP and the slash/file menus are faked.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const net = vi.hoisted(() => ({
  userId: 1,
  /** Server ledger answer per message id; anything else is "unknown". */
  ledger: 'recorded' as string,
  delivered: new Set<string>(),
  uploadHangs: false,
  saveHangs: false,
  receiptHangs: false,
  imageData: 'AAAA',
  lookups: 0,
}));
const auth = vi.hoisted(() => ({ value: { token: 'test-token', user: { id: 1, username: 'khalid' } } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../../auth/context/AuthContext', () => ({ useAuth: () => auth.value }));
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
vi.mock('../../../utils/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/api')>()),
  authenticatedFetch: async (url: string, init?: { signal?: AbortSignal }) => {
    if (url.includes('/message-delivery/')) {
      net.lookups += 1;
      if (net.ledger === 'offline') throw new TypeError('Failed to fetch');
      return { ok: true, status: 200, json: async () => ({ status: net.ledger }) };
    }
    if (net.uploadHangs && url.includes('/upload-')) {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }
    const body = url.endsWith('/upload-images')
      ? { images: [{ name: 'shot.png', data: `data:image/png;base64,${net.imageData}`, mimeType: 'image/png' }] }
      : { files: [{ name: 'plan.pdf', path: '/p/plan.pdf' }] };
    return { ok: true, status: 200, json: async () => body };
  },
}));
vi.mock('../utils/messageOutbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/messageOutbox')>();
  return {
    ...actual,
    recordOutboxEntryDurably: async (entry: Parameters<typeof actual.recordOutboxEntry>[0]) => (
      net.saveHangs ? new Promise(() => {}) : actual.recordOutboxEntry(entry)),
  };
});

import { useWebSocket, WebSocketProvider } from '../../../contexts/WebSocketContext';
import { useSessionStore } from '../../../stores/useSessionStore';
import { useSessionSteer } from '../../session-steer/useSessionSteer';
import { resetDraftMemoryForTests, setDraftBlobStore } from '../drafts/draftStore';
import { clearOutbox, getOutboxSnapshot, outboxRetryMode, setOutboxBlobStore, setOutboxUser } from '../utils/messageOutbox';

import { useAutoSteerPrefix } from './useAutoSteerPrefix';
import { useChatComposerState } from './useChatComposerState';
import { useChatRealtimeHandlers } from './useChatRealtimeHandlers';

type Wire = Record<string, any>;
class FakeWebSocket {
  static OPEN = 1;
  static all: FakeWebSocket[] = [];
  static get last(): FakeWebSocket { return FakeWebSocket.all.at(-1)!; }
  static get wire(): Wire[] { return FakeWebSocket.all.flatMap((socket) => socket.sent); }
  onopen: (() => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  readyState = FakeWebSocket.OPEN;
  sent: Wire[] = [];
  constructor() { FakeWebSocket.all.push(this); }
  send(raw: string): void { this.sent.push(JSON.parse(raw)); }
  bufferedAmount = 0;
  closed = false;
  close(): void { this.closed = true; }
  deliver(payload: unknown): void { this.onmessage?.({ data: JSON.stringify(payload) }); }
}

const noop = () => {};
const fakeEvent = { preventDefault: noop } as any;
const PROJECT = { projectId: 'p1', name: 'p', path: '/p', fullPath: '/p' };
let composer: ReturnType<typeof useChatComposerState> & Record<string, any>;
let store: ReturnType<typeof useSessionStore>;
let shownErrors: string[] = [];
let unproven: string[] = [];
let loading = false;
let setLoading: (loading: boolean) => void;

type PageProps = { sessionId: string | null; provider?: string; busy?: boolean; newSession?: number; wait?: () => Promise<boolean> };

/** The parts of ChatInterface a send passes through, wired as they are there. */
function Page({ sessionId, provider = 'claude', busy = false, newSession = 0, wait }: PageProps) {
  const socket = useWebSocket();
  store = useSessionStore();
  const [isLoading, setIsLoading] = useState(busy);
  setLoading = setIsLoading;
  loading = isLoading;
  const selectedSession = useMemo(() => (sessionId ? { id: sessionId, __provider: provider } : null), [sessionId, provider]);
  const pendingViewSessionRef = useRef<any>(null);
  const steer = useSessionSteer({ sessionId, currentUserId: net.userId, controlEvents: socket.controlEvents,
    controlFrames: socket.controlFrames, sendMessage: socket.sendMessage, reconnect: socket.reconnect, bufferedAmount: socket.bufferedAmount });
  const { appendRealtime } = store;
  const addMessage = useCallback((row: { id: string; content: string; type: string }) => {
    if (row.type !== 'user' || !sessionId) return null;
    appendRealtime(sessionId, { id: row.id, sessionId, provider, kind: 'text', role: 'user',
      content: row.content, timestamp: new Date().toISOString() } as any);
    return sessionId;
  }, [appendRealtime, provider, sessionId]);
  composer = useChatComposerState({
    newSessionTrigger: newSession, onSteerUnproven: (_text: string, code: string) => { unproven.push(code); },
    selectedProject: PROJECT, selectedSession, currentSessionId: sessionId,
    provider, displayProvider: provider, engineProvider: null, permissionMode: 'default', cyclePermissionMode: noop,
    claudeModel: 'claude', codexModel: 'gpt', isLoading, canAbortSession: isLoading, tokenBudget: null,
    sendMessage: socket.sendMessage, reconnect: socket.reconnect,
    bufferedAmount: socket.bufferedAmount, connectionEpoch: socket.connectionEpoch, pendingViewSessionRef, scrollToBottom: noop, addMessage,
    withdrawOptimisticUserMessage: store.withdrawOptimisticUserRow,
    setIsLoading, setCanAbortSession: noop, setClaudeStatus: noop, setIsUserScrolledUp: noop,
    setPendingPermissionRequests: noop, waitForModelChange: wait,
    steerContext: { controlEvents: socket.controlEvents, controlFrames: socket.controlFrames,
      turnId: steer.turnState?.turnId, connected: socket.isConnected, epoch: socket.reconnectEpoch,
      foreignRun: steer.turnState != null && !steer.isStarter },
    onSteerSend: async (text: string, images?: unknown[], files?: any[], autoSteer?: true) => {
      const outcome = await steer.sendSteer(text, images, files, autoSteer) as any;
      if (outcome.ok) return true;
      if (outcome.peerTurn) return outcome.peerTurn;
      if (outcome.code === 'turn_not_active') return outcome.code;
      return outcome.code === 'detached' || outcome.code === 'timeout' ? 'unproven' : false;
    },
    steerAvailable: steer.canSteer,
    verifyMessageDelivered: async (_session: string, id: string) => (
      net.receiptHangs ? new Promise(() => {}) : net.delivered.has(id) ? 'accepted' : 'unknown'),
  } as any) as any;
  useAutoSteerPrefix({ input: composer.input, setInput: composer.setInput, canSteer: steer.canSteer,
    autoSteerRef: composer.autoSteerRef, steerOptOutRef: composer.steerOptOutRef,
    hasAttachments: composer.attachedImages.length + composer.attachedFiles.length > 0,
    textareaRef: composer.textareaRef } as any);
  const { setInput } = composer;
  // Before B-2278 the page only refilled an empty composer.
  const refill = useCallback((text: string) => { setInput((current) => (current.trim() ? current : text)); }, [setInput]);
  useChatRealtimeHandlers({
    latestMessage: socket.latestMessage, reconnectEpoch: socket.reconnectEpoch, controlFrames: socket.controlFrames,
    controlEvents: socket.controlEvents, streamFrames: socket.streamFrames, provider, selectedSession,
    currentSessionId: sessionId, setCurrentSessionId: noop, setIsLoading, setCanAbortSession: noop,
    setClaudeStatus: noop, setTokenBudget: noop, setPendingPermissionRequests: noop, pendingViewSessionRef,
    streamTimerRef: { current: null }, accumulatedStreamRef: { current: new Map() },
    onServerError: (message: string) => { shownErrors.push(message); },
    onRejectedSendRestore: composer.restoreRejectedSend ?? refill, currentUserId: net.userId,
    onSharedWritingNotice: noop, sessionStore: store,
  } as any);
  return null;
}

const TURN = { type: 'steer-turn-state', sessionId: 's1', turnId: 't1', starterUserId: 1, forViewerUserId: null,
  steerable: true, starterSteerable: true, capability: { midTurnInjection: true } };

function openPage(props: Partial<PageProps> = {}) {
  let view: PageProps & { mount: number } = { sessionId: 's1', mount: 0, ...props };
  const tree = () => <WebSocketProvider><Page key={view.mount} {...view} /></WebSocketProvider>;
  const page = render(tree());
  act(() => { FakeWebSocket.last.onopen?.(); });
  const show = (next: Partial<typeof view>) => act(async () => { view = { ...view, ...next }; page.rerender(tree()); });
  const server = (...frames: unknown[]) => act(async () => { frames.forEach((frame) => FakeWebSocket.last.deliver(frame)); });
  const steers = () => FakeWebSocket.wire.filter((message) => message.type === 'session-steer');
  const normals = () => FakeWebSocket.wire.filter((message) => String(message.type).endsWith('-command'));
  const result = (extra: Record<string, unknown> = {}, sent = steers().at(-1)!) => server({
    type: 'session-steer-result', sessionId: sent.sessionId, turnId: sent.turnId, clientMsgId: sent.clientMsgId,
    ok: true, status: 202, deliveryStatus: 'queued', ...extra });
  const busy = (extra: Record<string, unknown> = {}) => server({ kind: 'error', code: 'session_busy', sessionId: 's1',
    provider: view.provider ?? 'claude', clientMsgId: normals().at(-1)!.options.clientMsgId, ...extra });
  return {
    show, server, steers, normals, result, busy,
    remount: () => show({ mount: view.mount + 1 }),
    reload: async () => { page.unmount(); resetDraftMemoryForTests(); return openPage({ ...view }); },
    type: (text: string) => act(async () => { composer.setInput(text); }),
    attach: (file = new File(['x'], 'shot.png', { type: 'image/png' })) =>
      act(async () => { composer.setAttachedImages((files) => [...files, file]); }),
    press: () => act(async () => { void composer.handleSubmit(fakeEvent); }),
    after: (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); }),
    complete: (extra: Record<string, unknown> = {}) => server({ kind: 'complete', sessionId: 's1', success: true, exitCode: 0, ...extra }),
  };
}

const cards = () => getOutboxSnapshot().filter((entry) => entry.status !== 'delivered');
const originalWebSocket = globalThis.WebSocket;
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  (globalThis as any).WebSocket = FakeWebSocket;
  FakeWebSocket.all = [];
  localStorage.clear();
  localStorage.setItem('auth-token', 'test-token');
  resetDraftMemoryForTests();
  setDraftBlobStore(null);
  setOutboxBlobStore(null);
  clearOutbox();
  setOutboxUser(1);
  Object.assign(net, { userId: 1, ledger: 'recorded', uploadHangs: false, saveHangs: false, receiptHangs: false, imageData: 'AAAA', lookups: 0 });
  net.delivered.clear();
  shownErrors = [];
  unproven = [];
  auth.value = { token: 'test-token', user: { id: 1, username: 'khalid' } };
});
afterEach(() => {
  cleanup();
  globalThis.WebSocket = originalWebSocket;
  vi.useRealTimers();
});

describe('delivered text never comes back to the composer', () => {
  async function steerSent(text = 'and the tests') {
    const page = openPage({ busy: true });
    await page.server(TURN);
    await page.type(text);
    await page.press();
    expect(page.steers()).toHaveLength(1);
    return page;
  }

  it('a steer accepted while another conversation is open', async () => {
    const page = await steerSent();
    await page.show({ sessionId: 's2' });
    await page.type('a note for s2');
    await page.result();
    expect(composer.input).toBe('a note for s2');
    await page.show({ sessionId: 's1' });
    expect(composer.input).toBe('');
  });

  it('another conversation holding the same words keeps them', async () => {
    const page = await steerSent('go on');
    await page.show({ sessionId: 's2' });
    await page.type('go on');
    await page.result();
    expect(composer.input).toBe('go on');
  });

  it('a steer accepted after the chat page was mounted again', async () => {
    const page = await steerSent();
    await page.remount();
    expect(composer.input).toContain('and the tests');
    await page.press(); // still waiting for the answer: not a second steer
    await page.result();
    expect(composer.input).toBe('');
    expect(page.steers()).toHaveLength(1);
    expect(page.normals()).toHaveLength(0);
  });

  it('a steer accepted while no page was mounted on its conversation', async () => {
    const page = await steerSent();
    await page.show({ sessionId: 's2', mount: 7 } as any);
    await page.result();
    await page.show({ sessionId: 's1', mount: 8 } as any);
    expect(composer.input).toBe('');
  });

  it('a steer the server had accepted when the page was reloaded during the wait', async () => {
    const page = await steerSent();
    net.delivered.add(page.steers()[0].clientMsgId);
    const reloaded = await page.reload();
    await reloaded.after(3_000);
    expect(composer.input).toBe('');
    expect(cards()).toHaveLength(0);
  });

  it('but an unproven one stays, and can be sent again after a bounded wait', async () => {
    const page = await steerSent();
    const reloaded = await page.reload();
    await reloaded.after(60_000);
    expect(composer.input).toContain('and the tests');
    await reloaded.server(TURN);
    await reloaded.press();
    expect(reloaded.steers()).toHaveLength(2);
  });

  it('a steer the server took although its answer never came', async () => {
    const page = await steerSent();
    net.delivered.add(page.steers()[0].clientMsgId);
    await page.after(15_100);
    await act(async () => { FakeWebSocket.last.onopen?.(); });
    expect(page.steers()).toHaveLength(2); // one same-id copy, as before
    await page.after(15_100);
    await page.after(500);
    expect([composer.input, unproven]).toEqual(['', []]);
  });

  it('while one without any proof is reported once and kept', async () => {
    const page = await steerSent();
    await page.after(15_100);
    await act(async () => { FakeWebSocket.last.onopen?.(); });
    await page.after(16_000);
    expect([composer.peerSendStatus, unproven]).toEqual(['sending', []]);
    await page.after(40_000);
    expect(unproven).toEqual(['timeout']);
    expect(composer.input).toContain('and the tests');
  });

  it.each(['turn_not_active', 'peer_turn_active'])(
    'a steer the server took, whose copy it then refused with %s because the reply had ended', async (code) => {
      const page = await steerSent();
      await page.after(15_100);
      await act(async () => { FakeWebSocket.last.onopen?.(); });
      expect(page.steers()).toHaveLength(2);
      net.delivered.add(page.steers()[0].clientMsgId);
      await page.complete();
      await page.result({ ok: false, status: 409, deliveryStatus: 'rejected', code });
      expect(composer.peerSendStatus).toBe('sending');
      await page.after(500);
      expect([composer.input, unproven, page.normals().length]).toEqual(['', [], 0]);
    });

  it('a page mounted again while the files of a steer upload keeps the text, without a sending line', async () => {
    net.uploadHangs = true;
    const page = openPage({ busy: true });
    await page.server(TURN);
    await page.type('and the tests');
    await page.attach();
    await page.press();
    await page.remount();
    await page.after(1_000);
    expect(composer.input).toContain('and the tests');
    expect([composer.peerSendStatus, page.steers().length]).toEqual([null, 0]);
    await page.after(130_000);
    expect(composer.input).toContain('and the tests');
    expect([composer.peerSendStatus, page.steers().length]).toEqual([null, 0]);
  });

  it('a receipt lookup that never answers does not keep the sending line', async () => {
    net.receiptHangs = true;
    const page = await steerSent();
    await page.remount();
    await page.after(1_000);
    expect(composer.peerSendStatus).toBe('sending');
    for (let i = 0; i < 10; i += 1) await page.after(10_000);
    expect([composer.peerSendStatus, unproven]).toEqual([null, ['timeout']]);
    expect(composer.input).toContain('and the tests');
  });

  it('a waiting steer is not carried into a new conversation', async () => {
    const page = await steerSent();
    await page.show({ sessionId: null, newSession: 1 });
    expect(composer.input).toBe('');
    await page.result();
    await page.show({ sessionId: 's1' });
    expect(composer.input).toBe('');
  });

  it('text and attachments added during the wait are kept', async () => {
    const page = await steerSent();
    await page.remount();
    await page.type('/steer something new');
    await page.attach();
    await page.result();
    expect(composer.input).toBe('/steer something new');
    expect(composer.attachedImages).toHaveLength(1);
  });

  it('a normal message whose page was mounted again before it left', async () => {
    let saved!: (ok: boolean) => void;
    const page = openPage({ wait: () => new Promise<boolean>((resolve) => { saved = resolve; }) });
    await page.type('hello');
    await page.press();
    await page.remount();
    await act(async () => { saved(true); });
    expect(page.normals()).toHaveLength(1);
    expect(composer.input).toBe('');
  });

  it('newer text typed in the first conversation survives its earlier send', async () => {
    let saved!: (ok: boolean) => void;
    const page = openPage({ wait: () => new Promise<boolean>((resolve) => { saved = resolve; }) });
    await page.type('first');
    await page.press();
    await page.type('second');
    await page.show({ sessionId: 's2' });
    await act(async () => { saved(true); });
    await page.show({ sessionId: 's1' });
    expect(page.normals().map((m) => m.command)).toEqual(['first']);
    expect(composer.input).toBe('second');
  });
});

describe('a refused message is never lost', () => {
  it('stays as a card when newer text is already in the composer', async () => {
    const page = openPage({ provider: 'opencode' });
    await page.type('first');
    await page.press();
    await page.type('second');
    await page.busy();
    expect(composer.input).toBe('second');
    expect(cards()).toMatchObject([{ text: 'first', status: 'failed' }]);
  });

  it('stays as a card too when a note refusal finds newer text', async () => {
    const page = openPage();
    await page.type('@salem first');
    await page.press();
    await page.type('second');
    await page.server({ kind: 'complete', success: false, exitCode: 1, notStarted: true, sessionId: 's1',
      code: 'addressee_cannot_read', names: ['salem'], clientMsgId: page.normals()[0].options.clientMsgId });
    expect(composer.input).toBe('second');
    expect(cards()).toMatchObject([{ text: '@salem first', status: 'failed' }]);
  });

  it('comes back with its attachments', async () => {
    const page = openPage({ provider: 'opencode' });
    await page.type('look');
    await page.attach();
    await act(async () => { composer.setAttachedFiles([new File(['p'], 'plan.pdf', { type: 'application/pdf' })]); });
    await page.press();
    expect(page.normals()).toHaveLength(1);
    await page.busy();
    expect(composer.input).toBe('look');
    expect(composer.attachedImages.map((file) => file.name)).toEqual(['shot.png']);
    expect(composer.attachedFiles.map((file) => file.name)).toEqual(['plan.pdf']);
    expect(cards()).toHaveLength(0);
  });
});

describe('a message the running reply cannot take yet waits and goes out by itself once', () => {
  const outcome = (page: ReturnType<typeof openPage>) => [page.steers().length, page.normals().length];

  async function refusedAtPeerStart(provider = 'codex') {
    const page = openPage({ provider });
    await page.type('check the last reply');
    await page.press();
    await page.busy();
    return page;
  }

  it('refused busy while a peer wake-up starts, then steerable', async () => {
    const page = await refusedAtPeerStart();
    expect(composer.peerSendStatus).toBe('queued');
    expect(composer.input).toBe('check the last reply');
    expect(shownErrors).toEqual([]);
    await page.server({ type: 'session-status', sessionId: 's1', isProcessing: true });
    expect(outcome(page)).toEqual([0, 1]);
    await page.server(TURN);
    expect(page.steers()).toMatchObject([{ text: 'check the last reply', turnId: 't1', autoSteer: true }]);
    await page.result();
    await page.complete();
    await page.after(60_000);
    expect(outcome(page)).toEqual([1, 1]);
    expect([composer.input, composer.peerSendStatus]).toEqual(['', null]);
  });

  it('refused busy, and the reply ends before it could be steered', async () => {
    const page = await refusedAtPeerStart();
    await page.server({ type: 'session-status', sessionId: 's1', isProcessing: true });
    await page.complete();
    await page.after(60_000);
    expect(page.normals().map((m) => m.command)).toEqual(['check the last reply', 'check the last reply']);
    expect(page.normals()[1].options.clientMsgId).not.toBe(page.normals()[0].options.clientMsgId);
    expect([composer.input, page.steers().length]).toEqual(['', 0]);
  });

  it('refused again and again, it stops trying and keeps the text', async () => {
    const page = await refusedAtPeerStart();
    for (let round = 0; round < 12; round += 1) {
      await page.server({ type: 'session-status', sessionId: 's1', isProcessing: false });
      await page.after(30_000);
      const last = page.normals().at(-1)!;
      if (getOutboxSnapshot().some((entry) => entry.id === last.options.clientMsgId)) await page.busy();
    }
    expect(page.normals()).toHaveLength(6); // the first press and five automatic tries
    expect(composer.input).toBe('check the last reply');
    expect(composer.peerSendStatus).not.toBe('queued');
  });

  it('a Claude reply woken by a peer keeps the B-2270 rule: it goes out when that reply ends', async () => {
    const page = await refusedAtPeerStart('claude');
    await page.server({ type: 'session-status', sessionId: 's1', isProcessing: true }, TURN);
    await page.result({ ok: false, status: 409, deliveryStatus: 'rejected', code: 'peer_turn_active' });
    expect(composer.peerSendStatus).toBe('waiting');
    await page.complete({ steerTurnId: 't1' });
    await page.after(60_000);
    expect(outcome(page)).toEqual([1, 2]);
    expect(composer.input).toBe('');
  });

  async function pressedAtOwnStart(props: Partial<PageProps> = {}) {
    const page = openPage(props);
    await page.type('first');
    await page.press();
    await page.type('and the tests');
    await page.press();
    return page;
  }

  it('pressed during the start of an own reply, then steerable', async () => {
    const page = await pressedAtOwnStart();
    expect(composer.peerSendStatus).toBe('queued');
    expect(outcome(page)).toEqual([0, 1]);
    await page.server(TURN);
    await page.result();
    expect(page.steers()).toMatchObject([{ text: 'and the tests' }]);
    expect(composer.input).toBe('');
  });

  it('pressed during the start, and the reply ends first', async () => {
    const page = await pressedAtOwnStart();
    await page.complete();
    expect(page.normals().map((m) => m.command)).toEqual(['first', 'and the tests']);
    expect(composer.input).toBe('');
  });

  it('text typed before steering opened is steered on Enter instead of giving the hint', async () => {
    const page = openPage({ busy: true });
    await page.type('and the tests');
    await page.server(TURN);
    await page.press();
    expect(page.steers()).toMatchObject([{ text: 'and the tests' }]);
  });

  it('a prefix removed by hand keeps the hint', async () => {
    const page = openPage({ busy: true });
    await page.server(TURN);
    await page.type('and the tests');
    await page.type('and the tests ');
    await page.press();
    expect(outcome(page)).toEqual([0, 0]);
    expect(composer.sendError).toBe('composer.replyInProgress');
  });

  it('a harness that cannot take a message mid-reply keeps the hint', async () => {
    const page = await pressedAtOwnStart({ provider: 'opencode' });
    expect([composer.peerSendStatus, composer.sendError]).toEqual([null, 'composer.replyInProgress']);
    await page.complete();
    await page.after(60_000);
    expect(page.normals()).toHaveLength(1);
    expect(composer.input).toBe('and the tests');
  });

  it("another member's reply keeps the hint", async () => {
    const page = openPage({ busy: true });
    await page.server({ ...TURN, starterUserId: 2, steerable: false });
    await page.type('and the tests');
    await page.press();
    expect([composer.peerSendStatus, composer.sendError]).toEqual([null, 'composer.replyInProgress']);
  });

  it.each(['cancel', 'edit', 'attachment', 'switch', 'account', 'stop', 'aborted', 'failed', 'reconnect'] as const)(
    '%s ends the wait and keeps the text', async (cause) => {
      const page = await pressedAtOwnStart();
      switch (cause) {
        case 'cancel': await act(async () => { composer.cancelPeerSend(); }); break;
        case 'edit': await page.type('and the tests, all of them'); break;
        case 'attachment': await page.attach(); break;
        case 'switch': await page.show({ sessionId: 's2' }); await page.show({ sessionId: 's1' }); break;
        case 'account': net.userId = 2; auth.value = { token: 'test-token', user: { id: 2, username: 'noura' } }; await page.show({}); break;
        case 'stop': await act(async () => { composer.handleAbortSession(); }); break;
        case 'aborted': await page.complete({ aborted: true }); break;
        case 'failed': await page.server({ kind: 'error', sessionId: 's1', code: 'spawn_failed' }); break;
        case 'reconnect': await act(async () => { FakeWebSocket.last.onclose?.({ code: 1006 }); }); break;
      }
      await page.server(TURN);
      await page.complete();
      await page.after(10_000);
      expect(outcome(page)).toEqual([0, 1]);
      expect(composer.input).toContain('and the tests');
      expect(composer.peerSendStatus).not.toBe('queued');
    });

  it('a slash command never waits', async () => {
    const page = openPage({ busy: true });
    await page.type('/clear');
    await page.press();
    expect(composer.peerSendStatus).toBeNull();
    await page.complete();
    expect(outcome(page)).toEqual([0, 0]);
  });
});

describe('a send in flight is visible and never blocks another conversation', () => {
  it('a press in another conversation goes out while a steer waits for its answer', async () => {
    const page = openPage({ busy: true });
    await page.server(TURN);
    await page.type('for s1');
    await page.press();
    await page.show({ sessionId: 's2' });
    await act(async () => { setLoading(false); });
    await page.type('for s2');
    await page.press();
    expect(page.normals().map((m) => m.command)).toEqual(['for s2']);
    await page.result();
    await page.show({ sessionId: 's1' });
    expect(composer.input).toBe('');
  });

  it('two conversations can each wait for their own steer', async () => {
    const page = openPage({ busy: true });
    await page.server(TURN, { ...TURN, sessionId: 's2', turnId: 't2' });
    await page.type('for s1');
    await page.press();
    await page.show({ sessionId: 's2' });
    await page.type('for s2');
    await page.press();
    expect(page.steers().map((m) => m.text)).toEqual(['for s1', 'for s2']);
    await page.result({ ok: false, status: 409, deliveryStatus: 'rejected', code: 'turn_not_active' }, page.steers()[0]);
    await page.result({}, page.steers()[1]);
    expect(composer.input).toBe('');
    await page.show({ sessionId: 's1' });
    expect(composer.input).toContain('for s1');
    await page.press();
    expect(page.steers()).toHaveLength(3);
  });

  it('a second press while the steer waits says so', async () => {
    const page = openPage({ busy: true });
    await page.server(TURN);
    await page.type('and the tests');
    await page.press();
    await page.press();
    expect(page.steers()).toHaveLength(1);
    expect(composer.peerSendStatus).toBe('sending');
    await page.result();
    expect(composer.peerSendStatus).toBeNull();
  });

  it('a big file on a slow link gets the time it needs, still within a limit', async () => {
    net.uploadHangs = true;
    const page = openPage();
    const file = new File(['p'], 'scan.pdf', { type: 'application/pdf' });
    Object.defineProperty(file, 'size', { value: 100 * 1024 * 1024 });
    await page.type('read this');
    await act(async () => { composer.setAttachedFiles([file]); });
    await page.press();
    await page.after(1_800_000);
    expect([composer.attachmentSendStatus?.phase, composer.isSubmitSealed]).toEqual(['uploading', true]);
    await page.after(3_600_000);
    expect([composer.attachmentSendStatus?.phase, composer.isSubmitSealed]).toEqual(['failed', false]);
  });

  it('a local save that never ends says so instead of "storage full"', async () => {
    net.saveHangs = true;
    const page = openPage();
    await page.type('hello');
    await page.press();
    await page.after(11_000);
    expect([composer.sendError, composer.input, page.normals().length]).toEqual(['outbox.saveTimedOut', 'hello', 0]);
  });

  it('a file upload that never answers releases the composer', async () => {
    net.uploadHangs = true;
    const page = openPage();
    await page.type('read this');
    await act(async () => { composer.setAttachedFiles([new File(['p'], 'plan.pdf', { type: 'application/pdf' })]); });
    await page.press();
    await page.after(1_000);
    expect(composer.peerSendStatus).toBe('sending');
    await page.after(121_000);
    expect(composer.attachmentSendStatus).toMatchObject({ phase: 'failed' });
    expect([composer.input, composer.attachedFiles.length, composer.isSubmitSealed]).toEqual(['read this', 1, false]);
  });
});

describe('a message sent into a dead connection', () => {
  async function sentIntoSilence(props: Partial<PageProps> = {}) {
    const page = openPage(props);
    await page.type('hello');
    await page.press();
    expect(page.normals()).toHaveLength(1);
    return page;
  }
  const reopen = () => act(async () => { FakeWebSocket.last.onopen?.(); await vi.advanceTimersByTimeAsync(0); });

  it.each(['s1', null])('is resent once with the same id when the server never saw it (chat %s)', async (sessionId) => {
    net.ledger = 'absent';
    const page = await sentIntoSilence({ sessionId });
    await page.after(9_000);
    expect(FakeWebSocket.all).toHaveLength(2);
    await reopen();
    expect(page.normals()).toHaveLength(2);
    expect(page.normals()[1]).toEqual(page.normals()[0]);
    net.ledger = 'recorded';
    await page.after(60_000);
    expect(page.normals()).toHaveLength(2);
  });

  it.each(['recorded', 'unknown', 'offline'])('is never resent when the server answers %s', async (ledger) => {
    net.ledger = ledger;
    const page = await sentIntoSilence();
    await page.after(60_000);
    expect(page.normals()).toHaveLength(1);
    expect(FakeWebSocket.all).toHaveLength(1);
  });

  it('is not looked up once the server has answered', async () => {
    net.ledger = 'absent';
    const page = await sentIntoSilence();
    await page.server({ kind: 'status', text: 'x', sessionId: 's1', clientMsgId: page.normals()[0].options.clientMsgId });
    await page.after(60_000);
    expect([net.lookups, page.normals().length]).toEqual([0, 1]);
  });

  it('"already started" for the resent copy is not shown as a failure', async () => {
    net.ledger = 'absent';
    const page = await sentIntoSilence();
    await page.after(9_000);
    await reopen();
    await page.server({ kind: 'complete', success: false, exitCode: 1, code: 'client_msg_id_already_started',
      sameClientMsgIdRetryable: false, provider: 'claude', clientMsgId: page.normals()[0].options.clientMsgId });
    expect(getOutboxSnapshot().filter((entry) => entry.status === 'failed')).toHaveLength(0);
  });

  it('becomes a card when the resent copy is lost too', async () => {
    net.ledger = 'absent';
    const page = await sentIntoSilence();
    await page.after(9_000);
    await reopen();
    await page.after(20_000);
    expect(page.normals()).toHaveLength(2);
    expect(cards()).toMatchObject([{ text: 'hello', status: 'failed' }]);
  });

  it('is not resent after Stop', async () => {
    net.ledger = 'absent';
    const page = await sentIntoSilence();
    await act(async () => { composer.handleAbortSession(); });
    await page.after(60_000);
    expect(page.normals()).toHaveLength(1);
  });

  it('a first message that arrived after all ends as an unconfirmed card, not as an endless wait', async () => {
    net.ledger = 'absent';
    const page = await sentIntoSilence({ sessionId: null });
    await page.after(9_000);
    await reopen();
    expect(page.normals()).toHaveLength(2);
    await page.server({ kind: 'complete', success: false, exitCode: 1, code: 'client_msg_id_already_started',
      sameClientMsgIdRetryable: false, provider: 'claude', clientMsgId: page.normals()[0].options.clientMsgId });
    expect(cards()).toMatchObject([{ text: 'hello', status: 'unconfirmed' }]);
    expect([outboxRetryMode(cards()[0]), loading]).toEqual(['verify', false]);
    await page.after(60_000);
    expect(page.normals()).toHaveLength(2);
  });

  it('a first message found while redialling ends as an unconfirmed card too', async () => {
    net.ledger = 'absent';
    const page = await sentIntoSilence({ sessionId: null });
    await page.after(9_000);
    net.ledger = 'recorded';
    await reopen();
    expect(cards()).toMatchObject([{ text: 'hello', status: 'unconfirmed' }]);
    expect([page.normals().length, loading]).toEqual([1, false]);
  });

  it.each([['before', 3_000], ['after', 12_000]])(
    'a first message whose connection dropped %s the lookup ends as an unconfirmed card', async (_when, droppedAt) => {
      const page = await sentIntoSilence({ sessionId: null });
      await page.after(droppedAt);
      act(() => { FakeWebSocket.last.onclose?.({ code: 1006, reason: '', wasClean: false }); });
      await page.after(3_000);
      expect(FakeWebSocket.all).toHaveLength(2);
      await reopen();
      await page.after(10_000);
      expect(cards()).toMatchObject([{ text: 'hello', status: 'unconfirmed' }]);
      expect([page.normals().length, loading]).toEqual([1, false]);
    });

  it('a first message the server has keeps waiting on the same connection', async () => {
    const page = await sentIntoSilence({ sessionId: null });
    await page.after(60_000);
    expect(cards()).toMatchObject([{ text: 'hello', status: 'pending' }]);
    expect([page.normals().length, net.lookups, loading]).toEqual([1, 1, true]);
  });

  it('a copy refused by a supervised run is never offered under a new id', async () => {
    net.ledger = 'absent';
    const page = await sentIntoSilence();
    await page.after(9_000);
    await reopen();
    await page.server({ kind: 'complete', success: false, exitCode: 1, code: 'recovery_ambiguous',
      provider: 'claude', clientMsgId: page.normals()[0].options.clientMsgId });
    expect(cards().map(outboxRetryMode)).toEqual(['verify']);
  });

  it('a copy refused busy comes back but never leaves by itself: the first one may still arrive', async () => {
    net.ledger = 'absent';
    const page = await sentIntoSilence();
    await page.after(9_000);
    await reopen();
    await page.busy();
    expect([composer.input, composer.peerSendStatus]).toEqual(['hello', null]);
    await page.server(TURN);
    await page.complete();
    await page.after(60_000);
    expect([page.normals().length, page.steers().length]).toEqual([2, 0]);
    expect(composer.input.replace('/steer ', '')).toBe('hello');
  });

  it("losing it leaves the running state of the chat that was opened meanwhile alone", async () => {
    let saved!: (ok: boolean) => void;
    net.ledger = 'absent';
    const page = openPage({ wait: () => new Promise<boolean>((resolve) => { saved = resolve; }) });
    await page.type('hello');
    await page.press();
    await page.show({ sessionId: 's2' });
    act(() => setLoading(true));
    await act(async () => { saved(true); });
    expect(page.normals()).toHaveLength(1);
    await page.after(9_000);
    await page.after(20_000); // the redial never opens
    expect(cards()).toMatchObject([{ text: 'hello', status: 'failed' }]);
    expect(loading).toBe(true);
  });
});

describe('a message still leaving over a slow link', () => {
  const uplink = (bytes: number) => { FakeWebSocket.last.bufferedAmount = bytes; };
  async function sending(image: boolean) {
    net.ledger = 'absent';
    const page = openPage();
    await page.type('look');
    if (image) await page.attach();
    await page.press();
    expect(page.normals()).toHaveLength(1);
    return page;
  }

  it.each([true, false])('is neither looked up nor sent again while its bytes leave (image: %s)', async (image) => {
    const page = await sending(image);
    for (let left = 60; left > 0; left -= 1) {
      uplink(left * 100_000);
      await page.after(1_000);
    }
    expect([net.lookups, page.normals().length, FakeWebSocket.all.length]).toEqual([0, 1, 1]);
    uplink(0);
    await page.after(5_000);
    await page.server({ kind: 'status', text: 'x', sessionId: 's1', clientMsgId: page.normals()[0].options.clientMsgId });
    await page.after(60_000);
    expect([page.normals().length, FakeWebSocket.all.length, cards().filter(({ status }) => status !== 'pending').length])
      .toEqual([1, 1, 0]);
  });

  it('with an image is never sent again: it ends as an unconfirmed card on the same connection', async () => {
    const page = await sending(true);
    await page.after(30_000);
    expect([page.normals().length, FakeWebSocket.all.length, FakeWebSocket.last.closed, loading]).toEqual([1, 1, false, false]);
    expect(cards()).toMatchObject([{ text: 'look', status: 'unconfirmed' }]);
  });

  it('gives a big image more time before it is called unconfirmed', async () => {
    net.imageData = 'A'.repeat(2 * 1024 * 1024);
    const page = await sending(true);
    await page.after(60_000);
    expect([net.lookups, loading]).toEqual([0, true]);
    await page.after(60_000);
    expect(cards()).toMatchObject([{ status: 'unconfirmed' }]);
  });

  it('is sent again once when the connection takes no byte any more', async () => {
    const page = await sending(false);
    uplink(5_000);
    await page.after(15_000);
    expect(FakeWebSocket.all).toHaveLength(1);
    await page.after(15_000);
    expect(FakeWebSocket.all).toHaveLength(2);
    await act(async () => { FakeWebSocket.last.onopen?.(); await vi.advanceTimersByTimeAsync(0); });
    expect(page.normals()).toHaveLength(2);
  });

  it('with an image on such a connection is unconfirmed, never "it did not leave"', async () => {
    const page = await sending(true);
    uplink(5_000);
    await page.after(60_000);
    expect(page.normals()).toHaveLength(1);
    expect(cards()).toMatchObject([{ text: 'look', status: 'unconfirmed' }]);
    expect([outboxRetryMode(cards()[0]), loading]).toEqual(['verify', false]);
  });

  // Firefox reports a frame as leaving, whole, until its last byte is gone.
  const WHOLE_FRAME = 16 * 1024 * 1024;

  it('with a big image is left alone while the browser reports no progress', async () => {
    const page = await sending(true);
    uplink(WHOLE_FRAME);
    await page.after(300_000);
    expect([net.lookups, FakeWebSocket.all.length, loading]).toEqual([0, 1, true]);
    expect(cards()).toMatchObject([{ status: 'pending' }]);
  });

  it('a text in another chat does not cut off a big image either', async () => {
    const page = await sending(true);
    uplink(WHOLE_FRAME);
    await page.show({ sessionId: 's2' });
    act(() => setLoading(false));
    await page.type('hello');
    await page.press();
    expect(page.normals()).toHaveLength(2);
    await page.after(300_000);
    expect([FakeWebSocket.all.length, FakeWebSocket.last.closed]).toEqual([1, false]);
  });

  it('a steer with an image is not sent again while its bytes leave', async () => {
    const page = openPage({ busy: true });
    await page.server(TURN);
    await page.type('look');
    await page.attach();
    await page.press();
    expect(page.steers()).toHaveLength(1);
    uplink(WHOLE_FRAME);
    await page.after(300_000);
    expect([page.steers().length, FakeWebSocket.all.length, composer.peerSendStatus]).toEqual([1, 1, 'sending']);
    uplink(0);
    await page.after(10_000);
    expect(FakeWebSocket.all).toHaveLength(1);
    await page.result();
    expect([composer.input, composer.attachedImages.length]).toEqual(['', 0]);
  });

  it('a steer on a connection that takes no byte any more is still sent again once', async () => {
    const page = openPage({ busy: true });
    await page.server(TURN);
    await page.type('look');
    await page.press();
    uplink(5_000);
    await page.after(20_000);
    expect(FakeWebSocket.all).toHaveLength(1);
    await page.after(20_000);
    expect(FakeWebSocket.all).toHaveLength(2);
    await act(async () => { FakeWebSocket.last.onopen?.(); await vi.advanceTimersByTimeAsync(0); });
    expect(page.steers()).toHaveLength(2);
  });
});
