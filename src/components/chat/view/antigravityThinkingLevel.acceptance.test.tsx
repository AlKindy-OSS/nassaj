/**
 * T-2274 — an Antigravity model is listed once and its thinking level sits in the composer bar.
 *
 * The chat screen is the real one (ChatInterface with its hooks, pickers and composer); only the
 * network, the socket and the signed-in member are played.
 */
import type { ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import arChat from '../../../i18n/locales/ar/chat.json';
import enChat from '../../../i18n/locales/en/chat.json';
import { __resetHarnessAvailabilityStore, applyHarnessAvailabilityResponse } from '../../../stores/harnessAvailabilityStore';
import { markOutboxFailed, recordOutboxEntry, setOutboxUser } from '../utils/messageOutbox';

import ChatInterface from './ChatInterface';
import CommandResultModal from './subcomponents/CommandResultModal';
import { COLLAPSE_STORAGE_KEY } from './subcomponents/providerGroupCollapse';

const state = vi.hoisted(() => ({ favorites: [] as string[], controlFrames: new Map<string, object>() }));
vi.mock('../../auth/context/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ user: { id: 1, username: 'sara', role: 'user' } }),
  useOptionalAuth: () => ({ user: { id: 1, username: 'sara', role: 'user' } }),
}));
vi.mock('../../../contexts/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));
vi.mock('../../../contexts/WebSocketContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useWebSocket: () => ({
    isConnected: true, wsStatus: 'connected', controlFrames: state.controlFrames, controlEvents: { events: [], droppedBeforeSeq: 0 },
    controlReceipts: new Map(), sessionAgentsFrames: new Map(), streamFrames: new Map(), reconnectEpoch: 0,
    reconnect: async () => true, sendMessage: () => ({ ok: true }), latestMessage: null, ws: null,
  }),
}));
vi.mock('../../../hooks/useFavoriteModels', () => ({
  useFavoriteModels: () => ({ favorites: state.favorites, handleToggleFavorite: vi.fn(), isLoading: false }),
}));
vi.mock('../../provider-auth/hooks/useProviderAuthStatus', () => ({
  useProviderAuthStatus: () => ({
    providerAuthStatus: { antigravity: { installed: true, authenticated: true } },
    refreshProviderAuthStatuses: async () => {},
  }),
}));
vi.mock('../utils/messageOutbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/messageOutbox')>();
  // jsdom has no IndexedDB; the durable write itself is covered by outboxComposerSubmit.
  return { ...actual, recordOutboxEntryDurably: vi.fn(async (entry: object) => ({ ...entry, images: [] })) };
});

const option = (value: string, label: string) => ({ value, label });
/** `agy models` on agy 1.6.3, 2026-12-23, after the default the server adds. */
const LIVE = [
  option('auto', 'agy default'),
  option('gemini-helium-high', 'Gemini Helium (High)'),
  option('gemini-helium-xhigh', 'Gemini Helium (XHigh)'),
  option('gemini-helium-medium', 'Gemini Helium (Medium)'),
  option('gemini-helium-low', 'Gemini Helium (Low)'),
  option('gemini-4-hydrogen-high', 'Gemini Hydrogen (High)'),
  option('gemini-4-hydrogen-xhigh', 'Gemini Hydrogen (XHigh)'),
  option('gemini-4-hydrogen-medium', 'Gemini Hydrogen (Medium)'),
  option('gemini-4-hydrogen-low', 'Gemini Hydrogen (Low)'),
];
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** What the server keeps per chat, the changes it was asked for, and how it answers them. */
const server = {
  options: LIVE,
  /** True when the list could not be read and `options` is the shipped one. */
  degraded: false,
  chats: {} as Record<string, string>,
  changes: [] as string[],
  fitChecks: 0,
  save: async (): Promise<boolean> => true,
  /** Holds the answer to "which model is stored?" when a test needs it. */
  read: async (): Promise<void> => {},
};

async function answer(url: string, init: RequestInit = {}): Promise<Response> {
  const [, chat] = /\/(?:antigravity|claude)\/sessions\/([^/]+)\/active-model$/.exec(url) ?? [];
  if (chat && init.method === 'POST') {
    const { model } = JSON.parse(String(init.body)) as { model: string };
    server.changes.push(model);
    if (!await server.save()) return json({ success: false }, 500);
    server.chats[chat] = model;
    return json({ success: true, data: { supported: true, changed: true, model } });
  }
  if (chat) {
    await server.read();
    const model = server.chats[chat];
    return json({ success: true, data: { model: model ?? 'auto', changed: Boolean(model) } });
  }
  if (/\/context-fit/.test(url)) server.fitChecks += 1;
  if (/\/providers\/antigravity\/models/.test(url)) {
    return json({ success: true, data: { models: { OPTIONS: server.options, DEFAULT: 'auto', degraded: server.degraded }, cache: { updatedAt: '2026-12-23T00:00:00Z' } } });
  }
  if (/\/messages/.test(url)) return json({ messages: [], total: 0, hasMore: false });
  return json({ success: false }, 404);
}

const i18n = i18next.createInstance();
beforeEach(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en', fallbackLng: 'en', ns: ['chat', 'common', 'settings'], defaultNS: 'chat',
    resources: { en: { chat: enChat }, ar: { chat: arChat } }, interpolation: { escapeValue: false },
  });
  Object.assign(server, { options: LIVE, degraded: false, chats: {}, changes: [], fitChecks: 0, save: async () => true, read: async () => {} });
  Object.assign(state, { favorites: [], controlFrames: new Map() });
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('auth-token', 'test');
  __resetHarnessAvailabilityStore();
  applyHarnessAvailabilityResponse({
    enabled: ['antigravity', 'claude'], default: 'antigravity', revision: 1,
    antigravityPermissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
  });
  localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify({ antigravity: false }));
  vi.stubGlobal('fetch', vi.fn((url: string | URL, init?: RequestInit) => answer(String(url), init)));
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0; });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.scrollTo = () => {};
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const PROJECT = { projectId: 'p1', name: 'p', displayName: 'p', path: '/p', fullPath: '/p' };
type ChatProps = ComponentProps<typeof ChatInterface>;

/** Opens a chat (or a new one) and waits until the live list is in. */
async function openChat(chat: string | null, model?: string) {
  if (chat && model) server.chats[chat] = model;
  if (!chat && model) localStorage.setItem('antigravity-model', model);
  const sent: Array<{ type: string; options: Record<string, unknown> }> = [];
  const screenFor = (id: string | null, over: Partial<ChatProps> = {}) => (
    <MemoryRouter>
      <I18nextProvider i18n={i18n}>
        <ChatInterface {...({
          selectedProject: PROJECT, selectedSession: id ? { id, __provider: 'antigravity' } : null, ws: null, latestMessage: null,
          sendMessage: (message: { type: string; options: Record<string, unknown> }) => { sent.push(message); return { ok: true }; },
          processingSessions: new Set(), ...over,
        } as unknown as ChatProps)} />
      </I18nextProvider>
    </MemoryRouter>
  );
  const view = render(screenFor(chat));
  await settle();
  const turns = () => sent.filter(({ type }) => type === 'antigravity-command');
  return { turns, show: (id: string | null, over?: Partial<ChatProps>) => view.rerender(screenFor(id, over)) };
}

const modelButton = () => screen.getByRole('button', { name: /^Switch model/ }) as HTMLButtonElement;
const levelButton = () => screen.queryByRole('button', { name: /^Effort/i }) as HTMLButtonElement | null;
const optionNames = () => screen.getAllByRole('option').map((row) => row.textContent?.trim());
const pick = async (name: RegExp) => { await act(async () => { fireEvent.click(screen.getByRole('option', { name })); }); };
const pickLevel = async (name: RegExp) => { fireEvent.click(levelButton()!); await pick(name); };
const pickModel = async (name: RegExp) => { fireEvent.click(modelButton()); await pick(name); };
const alerts = () => screen.queryAllByRole('alert').map((alert) => alert.textContent);
const draft = () => screen.getByRole('textbox') as HTMLTextAreaElement;
function send(text: string) {
  fireEvent.change(draft(), { target: { value: text } });
  fireEvent.submit(draft().closest('form')!);
}
/** Lets the answers on their way arrive. */
const settle = () => act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });
/** A save that answers when told to. */
function heldSave() {
  let release!: (saved: boolean) => void;
  const answered = new Promise<boolean>((resolve) => { release = resolve; });
  server.save = () => answered;
  return (saved: boolean) => act(async () => { release(saved); await answered; });
}

describe('the lists', () => {
  it('shows each model once in the composer switcher', async () => {
    await openChat('s1', 'gemini-helium-low');
    fireEvent.click(modelButton());
    expect(screen.queryByText(/^Anthropic$/i)).toBeNull();
    expect(optionNames()).toEqual(['agy default', 'Gemini Helium', 'Gemini Hydrogen']);
    expect(screen.getByRole('option', { name: /Helium/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('shows each model once in the new-chat picker, and a favourite with its level', async () => {
    state.favorites = ['antigravity:gemini-helium-low'];
    await openChat(null, 'gemini-helium-high');
    expect(screen.getByText('Gemini Helium (High)')).toBeTruthy();
    fireEvent.click(screen.getByText('Gemini Helium (High)'));
    const names = await waitFor(() => optionNames().map((name) => name?.replace(/via.*|Your.*|Antigravity.*/i, '').trim()));
    expect(names).toEqual(['Gemini Helium (Low)', 'agy default', 'Gemini Helium', 'Gemini Hydrogen']);
    expect(localStorage.getItem('antigravity-model')).toBe('gemini-helium-high');
    await pick(/Gemini Helium \(Low\)/);
    expect(localStorage.getItem('antigravity-model')).toBe('gemini-helium-low');
  });

  it('shows each model once in /models, with the level in use named', () => {
    const catalog = { antigravity: { OPTIONS: LIVE, DEFAULT: 'auto' } };
    render(
      <I18nextProvider i18n={i18n}>
        <CommandResultModal
          payload={{ kind: 'models', data: { current: { provider: 'antigravity', providerLabel: 'Antigravity', model: 'auto' } } }}
          onClose={() => {}} providerModelCatalog={catalog} providerModelCacheCatalog={{}} providerModelsRefreshing={false}
          onHardRefreshProviderModels={() => {}} currentSessionId="s1" onSelectProviderModel={vi.fn()}
          activeSessionModel="gemini-helium-low"
        />
      </I18nextProvider>,
    );
    expect(screen.getAllByRole('button', { name: /^Use model/ }).map((row) => row.getAttribute('aria-label')))
      .toEqual(['Use model auto', 'Use model gemini-helium-low', 'Use model gemini-4-hydrogen-low']);
    expect(screen.getByText('Gemini Helium (Low)')).toBeTruthy();
    expect(screen.getByText('Gemini Hydrogen')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText(/Search Antigravity/), { target: { value: 'High' } });
    expect(screen.getAllByRole('button', { name: /^Use model/ })).toHaveLength(2);
  });
});

describe('the level button', () => {
  it('shows the model and the level of a saved chat, and offers its four levels', async () => {
    await openChat('s1', 'gemini-helium-low');
    expect(modelButton().textContent).toContain('Gemini Helium');
    expect(modelButton().textContent).not.toContain('(Low)');
    expect(modelButton().title).toContain('Gemini Helium (Low)');
    expect(modelButton().getAttribute('aria-label')).toContain('Gemini Helium (Low)');
    expect(levelButton()!.title).toMatch(/low/i);
    fireEvent.click(levelButton()!);
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(4);
    expect(screen.queryByRole('separator', { hidden: true })).toBeNull();
  });

  it('saves the full id of the chosen level, without a context-size check', async () => {
    await openChat('s1', 'gemini-helium-low');
    await pickLevel(/^high/i);
    expect(server.changes).toEqual(['gemini-helium-high']);
    expect(levelButton()!.title).toMatch(/: high|high$/i);
    expect(server.fitChecks).toBe(0);
  });

  it('keeps the level when the model changes, and checks the size then', async () => {
    await openChat('s1', 'gemini-helium-low');
    await pickModel(/Hydrogen/);
    await waitFor(() => expect(server.changes).toEqual(['gemini-4-hydrogen-low']));
    expect(server.fitChecks).toBe(1);
  });

  it('is absent on the agy default, which has no "Follow current default" row, and opens on Medium', async () => {
    await openChat('s1', 'auto');
    expect(levelButton()).toBeNull();
    fireEvent.click(modelButton());
    expect(optionNames()).toEqual(['agy default', 'Gemini Helium', 'Gemini Hydrogen']);
    await pick(/Helium/);
    await waitFor(() => expect(server.changes).toEqual(['gemini-helium-medium']));
    expect(levelButton()!.title).toMatch(/medium/i);
  });

  it.each([['gemini-helium-xhigh', 'nova-high'], ['gemini-helium-medium', 'nova-low']])(
    'goes from %s to %s on a model with Low and High only', async (from, to) => {
      server.options = [...LIVE, option('nova-high', 'Nova (High)'), option('nova-low', 'Nova (Low)')];
      await openChat('s1', from);
      await pickModel(/Nova/);
      await waitFor(() => expect(server.changes).toEqual([to]));
    },
  );

  it('is absent while only the default is offered, and the button still names the level', async () => {
    server.degraded = true;
    await openChat('s1', 'gemini-4-hydrogen-medium');
    expect(levelButton()).toBeNull();
    expect(modelButton().title).toContain('Gemini Hydrogen (Medium)');
  });

  it('is disabled while a turn runs', async () => {
    await openChat('s1', 'gemini-helium-low');
    send('hello');
    await settle();
    expect(levelButton()!.disabled).toBe(true);
    expect(modelButton().disabled).toBe(true);
  });

  it('chooses the default of a new chat, and stays through its first turn and the id change', async () => {
    const { turns, show } = await openChat(null, 'gemini-helium-low');
    await pickLevel(/^high/i);
    expect(localStorage.getItem('antigravity-model')).toBe('gemini-helium-high');
    send('hello');
    await waitFor(() => expect(turns()).toHaveLength(1));
    expect(turns()[0].options.model).toBe('gemini-helium-high');

    // The first turn is addressed by a temporary id the server keeps no model for.
    show('agy_temporary');
    await settle();
    expect(modelButton().title).toContain('Gemini Helium (High)');
    expect(levelButton()!.title).toMatch(/high/i);

    // The chat's own id answers with the model of its last reply.
    server.chats.brain = 'gemini-helium-high';
    show('brain');
    expect(levelButton()!.title).toMatch(/high/i);
    await settle();
    expect(modelButton().title).toContain('Gemini Helium (High)');
  });
});

describe('a first message whose chat is not born yet', () => {
  it('leaves a saved chat opened meanwhile on its own model and level', async () => {
    server.chats.saved = 'gemini-4-hydrogen-high';
    const { turns, show } = await openChat(null, 'gemini-helium-low');
    send('hello');
    await waitFor(() => expect(turns()).toHaveLength(1));

    show('saved');
    await settle();
    // The server's answer to the opened chat: nothing runs in it.
    const idle = { kind: 'session-status', type: 'session-status', sessionId: 'saved', isProcessing: false };
    state.controlFrames = new Map([['saved', { seq: 1, frame: idle }]]);
    show('saved');
    await settle();
    expect(modelButton().title).toContain('Gemini Hydrogen (High)');
    expect(levelButton()!.title).toMatch(/: high|high$/i);
    await pickLevel(/^medium/i);
    expect(server.changes).toEqual(['gemini-4-hydrogen-medium']);

    // The new chat still finds what it was sent with.
    show(null);
    await settle();
    show('agy_1766500000000_a1b2c3d4');
    await settle();
    expect(modelButton().title).toContain('Gemini Helium (Low)');
  });

  it('leaves nothing behind for a saved chat when it was refused', async () => {
    server.chats.saved = 'gemini-4-hydrogen-high';
    const { turns, show } = await openChat(null, 'gemini-helium-low');
    send('hello');
    await waitFor(() => expect(turns()).toHaveLength(1));
    // Refused before a chat was born: no id ever comes, and the member stays on the new-chat screen.
    show(null, { newSessionTrigger: 1 });
    await settle();
    show('saved');
    await settle();
    expect(modelButton().title).toContain('Gemini Hydrogen (High)');
  });
});

describe('the place of the level button', () => {
  const follows = (first: Element, second: Element) =>
    Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
  const modeButton = () => screen.getByTitle((title) => title.includes(enChat.input.clickToChangeMode));

  it('is right after the model for Antigravity', async () => {
    await openChat('s1', 'gemini-helium-low');
    expect(levelButton()!.closest('[data-level-picker]')).toBe(modelButton().closest('[data-slot="prompt-input-tools"]'));
    expect(follows(modelButton(), levelButton()!)).toBe(true);
    expect(follows(levelButton()!, modeButton())).toBe(true);
  });

  it('stays after the permission mode for Claude', async () => {
    const { show } = await openChat('s1', 'gemini-helium-low');
    show('c1', { selectedSession: { id: 'c1', __provider: 'claude' } } as unknown as Partial<ChatProps>);
    await settle();
    expect(follows(modeButton(), levelButton()!)).toBe(true);
  });
});

describe('a change that is still being saved', () => {
  it('keeps a waiting send on its own chat without starting Processing in the next one', async () => {
    const release = heldSave();
    server.chats.s2 = 'gemini-4-hydrogen-medium';
    const { show, turns } = await openChat('s1', 'gemini-helium-low');
    await pickLevel(/^high/i);
    send('hello');
    await settle();
    show('s2');
    await settle();
    await release(true);
    await waitFor(() => expect(turns()).toHaveLength(1));
    expect(levelButton()!.disabled).toBe(false);
    expect(screen.queryByText('Processing')).toBeNull();
  });

  it('keeps a busy second chat running when the waiting first send fails', async () => {
    const release = heldSave();
    const failSend = vi.fn(() => ({ ok: false as const, reason: 'not_connected' as const }));
    server.chats.s2 = 'gemini-4-hydrogen-medium';
    const { show } = await openChat('s1', 'gemini-helium-low');
    show('s1', { sendMessage: failSend } as unknown as Partial<ChatProps>);
    await pickLevel(/^high/i);
    send('hello');
    await settle();
    show('s2', { processingSessions: new Set(['s2']) });
    await settle();
    await release(true);
    await waitFor(() => expect(failSend).toHaveBeenCalled());
    await settle();
    expect(levelButton()!.disabled).toBe(true);
    expect(alerts()).not.toContain(enChat.ws.sendFailed);
  });

  it('holds the message until the level is stored, and locks both buttons', async () => {
    const release = heldSave();
    const { turns } = await openChat('s1', 'gemini-helium-low');
    await pickLevel(/^high/i);
    expect(levelButton()!.disabled).toBe(true);
    expect(modelButton().disabled).toBe(true);
    send('hello');
    await settle();
    expect(turns()).toHaveLength(0);
    expect(screen.queryByText('Processing')).toBeNull();
    expect(draft().value).toBe('hello');
    await release(true);
    await waitFor(() => expect(turns()).toHaveLength(1));
    expect(server.chats.s1).toBe('gemini-helium-high');
    expect(draft().value).toBe('');
  });

  it('goes back to the old level and says so when the save fails', async () => {
    server.save = async () => false;
    await openChat('s1', 'gemini-helium-low');
    await pickLevel(/^high/i);
    expect(levelButton()!.title).toMatch(/low/i);
    expect(levelButton()!.disabled).toBe(false);
    expect(alerts()).toContain(enChat.modelChange.failed);
    server.save = async () => true;
    await pickLevel(/^high/i);
    expect(alerts()).not.toContain(enChat.modelChange.failed);
  });

  it('sends nothing and keeps the draft when the save it waited for fails', async () => {
    const release = heldSave();
    const { turns } = await openChat('s1', 'gemini-helium-low');
    await pickLevel(/^high/i);
    send('hello');
    await release(false);
    await settle();
    expect(turns()).toHaveLength(0);
    expect(draft().value).toBe('hello');
    expect(alerts()).toContain(enChat.modelChange.notSent);
    // The seal is released: a second press sends, on the level the button shows.
    fireEvent.submit(draft().closest('form')!);
    await waitFor(() => expect(turns()).toHaveLength(1));
  });

  it('stops waiting after a time limit', async () => {
    const release = heldSave();
    const { turns } = await openChat('s1', 'gemini-helium-low');
    await pickLevel(/^high/i);
    vi.useFakeTimers();
    send('hello');
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    vi.useRealTimers();
    expect(turns()).toHaveLength(0);
    expect(draft().value).toBe('hello');
    expect(alerts()).toContain(enChat.modelChange.notSent);
    await release(true);
    expect(levelButton()!.title).toMatch(/high/i);
  });

  describe('that is never answered', () => {
    /** Picks High and lets both time limits pass, if the second one is needed. */
    async function pickHighAndWait(limits = 1) {
      fireEvent.click(levelButton()!);
      vi.useFakeTimers();
      await pick(/^high/i);
      expect(levelButton()!.disabled).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000 * limits); });
      vi.useRealTimers();
      expect(levelButton()!.disabled).toBe(false);
      expect(modelButton().disabled).toBe(false);
    }

    it('ends as a failed save and unlocks both buttons', async () => {
      server.save = () => new Promise(() => {});
      await openChat('s1', 'gemini-helium-low');
      await pickHighAndWait();
      expect(levelButton()!.title).toMatch(/low/i);
      expect(alerts()).toContain(enChat.modelChange.failed);
      const post = vi.mocked(fetch).mock.calls.find(([url, init]) => init?.method === 'POST' && /active-model$/.test(String(url)));
      expect(post?.[1]?.signal?.aborted).toBe(true);
    });

    it('shows the new level, and no failure, when the server had stored it', async () => {
      server.save = () => { server.chats.s1 = 'gemini-helium-high'; return new Promise(() => {}); };
      await openChat('s1', 'gemini-helium-low');
      await pickHighAndWait();
      expect(levelButton()!.title).toMatch(/: high|high$/i);
      expect(alerts()).not.toContain(enChat.modelChange.failed);
    });

    it('unlocks on the old level when the stored one cannot be read either', async () => {
      server.save = () => new Promise(() => {});
      await openChat('s1', 'gemini-helium-low');
      server.read = () => new Promise(() => {});
      await pickHighAndWait(2);
      expect(levelButton()!.title).toMatch(/low/i);
      expect(alerts()).toContain(enChat.modelChange.failed);
    });
  });

  it('keeps text typed while the message waited', async () => {
    const release = heldSave();
    const { turns } = await openChat('s1', 'gemini-helium-low');
    await pickLevel(/^high/i);
    send('hello');
    fireEvent.change(draft(), { target: { value: 'and one more thing' } });
    await release(true);
    await waitFor(() => expect(turns()).toHaveLength(1));
    expect((turns()[0] as unknown as { command: string }).command).toBe('hello');
    await settle();
    expect(draft().value).toBe('and one more thing');
  });

  it('saves once for two fast clicks', async () => {
    const release = heldSave();
    await openChat('s1', 'gemini-helium-low');
    fireEvent.click(levelButton()!);
    const [high, xhigh] = [screen.getByRole('option', { name: /^high/i }), screen.getByRole('option', { name: /^xhigh/i })];
    await act(async () => { high.click(); xhigh.click(); });
    await release(true);
    expect(server.changes).toEqual(['gemini-helium-high']);
    expect(levelButton()!.title).toMatch(/: high|high$/i);
  });

  it('leaves the chat opened meanwhile as it is', async () => {
    const release = heldSave();
    server.chats.s2 = 'gemini-4-hydrogen-medium';
    const { show } = await openChat('s1', 'gemini-helium-low');
    await pickLevel(/^high/i);
    show('s2');
    await settle();
    expect(levelButton()!.disabled).toBe(false);
    await release(true);
    expect(modelButton().title).toContain('Gemini Hydrogen (Medium)');
  });

  it('keeps a late Claude model save out of another chat', async () => {
    const release = heldSave();
    server.chats.c1 = 'claude-sonnet';
    const { show } = await openChat('s1', 'gemini-helium-low');
    show('c1', { selectedSession: { id: 'c1', __provider: 'claude' } } as unknown as Partial<ChatProps>);
    await settle();
    fireEvent.click(modelButton());
    const next = screen.getAllByRole('option').find(row => row.getAttribute('aria-selected') !== 'true')!;
    fireEvent.click(next);
    await waitFor(() => expect(server.changes).toHaveLength(1));
    show('s1');
    await settle();
    await release(true);
    expect(modelButton().title).toContain('Gemini Helium (Low)');
  });

  it('holds a retried message too', async () => {
    const release = heldSave();
    const { turns } = await openChat('s1', 'gemini-helium-low');
    act(() => {
      setOutboxUser(1);
      recordOutboxEntry({
        id: 'm1', projectId: 'p1', sessionId: 's1', text: 'again', status: 'pending', historyEligibility: 'text_only', fileNames: [],
        intent: { provider: 'antigravity', model: 'gemini-helium-low', permissionMode: 'default', composerMode: 'chat', coordinationLevel: 'direct' },
      });
      markOutboxFailed('m1', { code: 'transport', sameClientMsgIdRetryable: true });
    });
    await pickLevel(/^high/i);
    fireEvent.click(screen.getByRole('button', { name: enChat.outbox.retry }));
    await settle();
    expect(turns()).toHaveLength(0);
    await release(true);
    await waitFor(() => expect(turns()).toHaveLength(1));
  });
});

it('says a failed save in Arabic too', () => {
  expect(arChat.modelChange.failed).toMatch(/تعذّر/);
  expect(arChat.modelChange.notSent).toMatch(/لم تُرسل/);
});

describe('T-1006 — Antigravity permission choices follow the live transport', () => {
  const announce = (antigravityPermissionModes?: unknown) => act(() => {
    applyHarnessAvailabilityResponse({ enabled: ['antigravity'], default: 'antigravity', revision: 1, antigravityPermissionModes });
  });
  const acp = ['default', 'acceptEdits', 'bypassPermissions', 'plan'];
  const tab = () => fireEvent.keyDown(draft(), { key: 'Tab' });
  const saved = () => localStorage.getItem('permissionMode-s1');

  it('retains an unavailable saved plan, never switches to bypass on Tab and names the explicit action', async () => {
    announce(['bypassPermissions']);
    localStorage.setItem('permissionMode-s1', 'plan');
    await openChat('s1', 'gemini-helium-low');
    tab();
    expect(saved()).toBe('plan');
    const button = screen.getByRole('button', { name: /Plan Mode.*unavailable.*Bypass Permissions/i });
    fireEvent.click(button);
    expect(saved()).toBe('bypassPermissions');
    expect((button as HTMLButtonElement).disabled).toBe(true);
    announce(acp);
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    expect(saved()).toBe('plan');
  });

  it('skips bypass on repeated Tab even when ACP supports it, and updates without losing the stored choice', async () => {
    announce(acp);
    await openChat('s1', 'gemini-helium-low');
    tab();
    expect(saved()).toBe('acceptEdits');
    tab();
    expect(saved()).toBe('plan');
    announce(['bypassPermissions']);
    expect(screen.getByText(/Plan Mode.*unavailable/i)).toBeTruthy();
    announce();
    expect(screen.getByText(/Plan Mode.*unconfirmed/i)).toBeTruthy();
    tab();
    expect(saved()).toBe('plan');
  });
});
