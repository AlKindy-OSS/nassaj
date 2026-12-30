/**
 * B-2292 — writing during a reply that runs on another member's account, on the real chat screen
 * (ChatInterface with its hooks and composer); only the network, the socket and the member are played.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */
import type { ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import enChat from '../../../i18n/locales/en/chat.json';
import { __resetHarnessAvailabilityStore, applyHarnessAvailabilityResponse } from '../../../stores/harnessAvailabilityStore';
import { applyPeerMessage, parsePeerMessageView } from '../../peer-relay/peerMessageStore';

import ChatInterface from './ChatInterface';

const socket = vi.hoisted(() => ({ frames: new Map<string, object>(), events: [] as object[] }));
vi.mock('../../auth/context/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ user: { id: 1, username: 'sara', role: 'user' } }),
  useOptionalAuth: () => ({ user: { id: 1, username: 'sara', role: 'user' } }),
}));
vi.mock('../../../contexts/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));
vi.mock('../../../contexts/WebSocketContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useWebSocket: () => ({
    isConnected: true, wsStatus: 'connected', controlFrames: socket.frames,
    controlEvents: { events: socket.events, droppedBeforeSeq: 0 },
    controlReceipts: new Map(), sessionAgentsFrames: new Map(), streamFrames: new Map(), reconnectEpoch: 0,
    reconnect: async () => true, sendMessage: () => ({ ok: true }), latestMessage: null, ws: null,
  }),
}));

const i18n = i18next.createInstance();
beforeEach(async () => {
  await i18n.use(initReactI18next).init({ lng: 'en', fallbackLng: 'en', ns: ['chat'], defaultNS: 'chat',
    resources: { en: { chat: enChat } }, interpolation: { escapeValue: false } });
  Object.assign(socket, { frames: new Map(), events: [] });
  localStorage.clear();
  localStorage.setItem('auth-token', 'test');
  __resetHarnessAvailabilityStore();
  applyHarnessAvailabilityResponse({ enabled: ['claude'], default: 'claude', revision: 1 });
  // No participants answer: the starter's name stays unknown.
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => (/\/messages/.test(String(url))
    ? new Response(JSON.stringify({ messages: [], total: 0, hasMore: false }), { headers: { 'Content-Type': 'application/json' } })
    : new Response('{}', { status: 404 }))));
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0; });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.scrollTo = () => {};
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });

/** Opens the chat, lets member 2's reply run without allowing others, writes, and taps send. */
async function sendDuringTheirs(sessionId: string) {
  const chat = () => (
    <MemoryRouter>
      <I18nextProvider i18n={i18n}>
        <ChatInterface {...({
          selectedProject: { projectId: 'p1', name: 'p', displayName: 'p', path: '/p', fullPath: '/p' },
          selectedSession: { id: sessionId, __provider: 'claude', owner: { userId: 1, username: 'sara' } },
          ws: null, latestMessage: null, sendMessage: () => ({ ok: true }), processingSessions: new Set(),
        } as unknown as ComponentProps<typeof ChatInterface>)} />
      </I18nextProvider>
    </MemoryRouter>
  );
  const view = render(chat());
  await settle();
  socket.frames = new Map([[sessionId, { seq: 1, frame: { type: 'session-status', sessionId, isProcessing: true } }]]);
  socket.events = [{ seq: 2, frame: { type: 'steer-turn-state', sessionId, turnId: 't1', starterUserId: 2, forViewerUserId: null,
    steerable: false, starterSteerable: true, capability: { midTurnInjection: true } } }];
  view.rerender(chat());
  await settle();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'and the tests' } });
  const send = view.container.querySelector<HTMLButtonElement>('[data-slot="prompt-input"] button[type="submit"]');
  expect(send?.disabled).toBe(false);
  fireEvent.click(send!);
  await settle();
}

const isWaiting = () => screen.queryByText(enChat.steer.sendQueued) !== null;
const isHinted = () => screen.queryAllByText(enChat.composer.replyInProgress).length > 0;

it('a relayed reply in his own conversation is waited for, whatever its sender allows (B-2270)', async () => {
  applyPeerMessage(parsePeerMessageView({ id: 'm1', state: 'delivering', deliveryPath: 'resume', fromSessionId: 'other',
    toSessionId: 's1', body: 'hello', createdAt: 1, updatedAt: 1 })!);
  await sendDuringTheirs('s1');
  expect([isWaiting(), isHinted()]).toEqual([true, false]);
});

it("another member's reply that he may not steer gives the hint on a tap, before the starter's name is known", async () => {
  await sendDuringTheirs('s2');
  expect([isWaiting(), isHinted()]).toEqual([false, true]);
});
