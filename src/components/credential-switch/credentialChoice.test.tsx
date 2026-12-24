/**
 * ADR-273 P3 — the credential choice inside the composer's model picker: what is
 * offered, what a pick does, what a lost credential says, and what a turn sends.
 * RUNNER: vitest (jsdom), real English and Arabic copy.
 */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';

import enChat from '../../i18n/locales/en/chat.json';
import enCommon from '../../i18n/locales/en/common.json';
import enSettings from '../../i18n/locales/en/settings.json';
import InlineModelSwitcher from '../chat/view/subcomponents/InlineModelSwitcher';

const fetchMock = vi.hoisted(() => vi.fn());
const openSettings = vi.hoisted(() => vi.fn());
vi.mock('../../utils/api', () => ({ authenticatedFetch: fetchMock, api: {} }));
vi.mock('../../contexts/PaletteOpsContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePaletteOps: () => ({ openSettings }),
}));
vi.mock('../provider-auth/hooks/useVendorKeyStatuses', () => ({
  useVendorKeyStatuses: () => ({ statuses: {}, loading: false, refresh: vi.fn() }),
}));

import CredentialChoiceNotice from './CredentialChoiceNotice';
import CredentialRefusalNotice from './CredentialRefusalNotice';
import { readCredentialChoiceRefusal } from './credentialChoiceRefusal';
import {
  noteCredentialSent, noteSessionBorn, noteTurnEnded, resetCredentialTurns, setPickedCredential, turnCredentialId,
} from './credentialTurns';
import { mustChoose, offersChoice, parseCredentialChoice, pickerGroup } from './pickerCredentials';
import { useCredentialChoice } from './useCredentialChoice';

const own = { id: 'p1-claude', unit: 'claude', kind: 'subscription', label: 'Personal', labelSource: 'name', isPrimary: true, isOwn: true, owner: null, state: 'usable' };
const key = { id: 'ckey', unit: 'vendor:anthropic', kind: 'api_key', label: 'Work key', labelSource: 'name', isPrimary: false, isOwn: true, owner: null, state: 'usable' };
const shared = { id: 'cshared', unit: 'claude', kind: 'subscription', label: 'Claude 2', labelSource: 'fallback', isPrimary: true, isOwn: false, owner: { userId: 7, username: 'sara' }, state: 'usable' };
const off = { ...key, id: 'coff', label: 'Old key', state: 'delivery_off', reason: 'delivery_unavailable' };
const MODELS = { OPTIONS: [{ value: 'opus', label: 'Opus' }], DEFAULT: 'opus' };
const payload = (over: Record<string, unknown> = {}) => ({
  models: MODELS, credentials: [own, key, shared, off], activeCredentialId: 'p1-claude', activeSource: 'session', switching: 'free', ...over,
});
const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });

const i18n = i18next.createInstance();
beforeEach(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en', fallbackLng: 'en', ns: ['chat', 'common', 'settings'], defaultNS: 'chat',
    resources: { en: { chat: enChat, common: enCommon, settings: enSettings } }, interpolation: { escapeValue: false },
  });
  fetchMock.mockReset();
  resetCredentialTurns();
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** Serves the picker payload, and records every credential write. */
function serve(models: () => unknown, put: () => unknown = () => reply({ data: { credentialId: 'ckey' } })) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  fetchMock.mockImplementation(async (url: string, init: { method?: string; body?: string } = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (init.method === 'PUT') return put();
    if (url.includes('/usage/options')) {
      return reply({ options: [{ credentialId: 'p1-claude', source: { kind: 'own' }, active: true, availability: 'fresh', usage: { session: { utilization: 42, resetsAt: null }, weeklyAllModels: { utilization: 10, resetsAt: null } } }] });
    }
    return reply({ data: models() });
  });
  return calls;
}

type ChoiceProps = { provider?: string; engine?: string | null; sessionId?: string | null; onStartNewChat?: () => void };
function Picker({ provider = 'claude', engine = null, sessionId = 's1', onStartNewChat = () => {} }: ChoiceProps) {
  const choice = useCredentialChoice({ provider, engine, sessionId, enabled: true, onStartNewChat });
  return (
    <>
      <CredentialChoiceNotice choice={choice} />
      <InlineModelSwitcher provider={provider} currentModel="opus" catalog={{ claude: MODELS, codex: MODELS } as never}
        onSelect={async () => ({ scope: 'session', model: 'opus' })} sessionId={sessionId} credentialChoice={choice} />
    </>
  );
}
const show = (props: ChoiceProps = {}) => render(<I18nextProvider i18n={i18n}><Picker {...props} /></I18nextProvider>);
async function openPicker() {
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: /Switch model/ }));
}
const section = () => screen.queryByRole('region', { name: 'Account in use' });
const expand = () => fireEvent.click(within(section()!).getByRole('button', { name: /Personal/ }));

describe('what is offered', () => {
  it('nothing while the flag is off, when switching is none, or with one usable credential', () => {
    expect(parseCredentialChoice({ models: MODELS })).toBeNull();
    expect(offersChoice(parseCredentialChoice(payload())!)).toBe(true);
    expect(offersChoice(parseCredentialChoice(payload({ switching: 'none' }))!)).toBe(false);
    expect(offersChoice(parseCredentialChoice(payload({ credentials: [own, off] }))!)).toBe(false);
  });

  it('a credential that only serves some models is not a choice', () => {
    const plan = { ...own, id: 'p1-qwen', unit: 'qwen' };
    const view = parseCredentialChoice(payload({ credentials: [own, plan], modelCredentialIds: { q: 'p1-qwen' } }))!;
    expect(offersChoice(view)).toBe(false);
  });

  it('asks for a choice only when a lost one has no replacement', () => {
    expect(mustChoose(parseCredentialChoice(payload({ fallbackCredentialId: null }))!)).toBe(true);
    expect(mustChoose(parseCredentialChoice(payload({ fallbackCredentialId: 'p1-claude' }))!)).toBe(false);
    expect(mustChoose(parseCredentialChoice(payload())!)).toBe(false);
  });

  it('a credential named with the message is never replaced: a lost pick asks for another choice', () => {
    expect(mustChoose(parseCredentialChoice(payload({ activeSource: 'request', fallbackCredentialId: 'p1-claude' }))!)).toBe(true);
  });

  it('names the group a chat spends', () => {
    expect(pickerGroup('claude', null)).toEqual({ provider: 'claude', body: null });
    expect(pickerGroup('claude', 'glm')).toEqual({ provider: 'glm', body: 'claude' });
    expect(pickerGroup('dsh', null)).toEqual({ provider: 'deepseek', body: 'dsh' });
    expect(pickerGroup('claude', 'local')).toBeNull();
    // Antigravity, by its harness or run id, spends no account the member can choose.
    expect(pickerGroup('antigravity', null)).toBeNull();
    expect(pickerGroup('agy', null)).toBeNull();
  });
});

describe('the picker', () => {
  it('shows nothing new when the server sends no credentials', async () => {
    serve(() => ({ models: MODELS }));
    show();
    await openPicker();
    expect(section()).toBeNull();
    expect(screen.getByRole('listbox', { name: 'Model' })).toBeTruthy();
  });

  it('says which credential is active and why, and lists the others with owner, kind and reason', async () => {
    serve(() => payload());
    show();
    await openPicker();
    expect(section()!.textContent).toContain('Personal');
    expect(section()!.textContent).toContain('Set for this chat');
    expect(section()!.textContent).toMatch(/Your account\s·/);
    expand();
    const row = (name: RegExp) => within(section()!).getByRole('button', { name }) as HTMLButtonElement;
    expect(row(/Claude 2.*From.*sara.*Subscription/).disabled).toBe(false);
    expect(row(/Work key.*API key/).disabled).toBe(false);
    expect(row(/Old key.*cannot run it/).disabled).toBe(true);
    expect(within(section()!).getAllByRole('button', { name: /Personal/ })).toHaveLength(1);
    // Own ones first, each group ending with what cannot be used; its reason stands in for the kind.
    const text = section()!.textContent!;
    expect(['Your accounts', 'Work key', 'Old key', 'Shared with you', 'Claude 2'].map((part) => text.indexOf(part)))
      .toEqual([...['Your accounts', 'Work key', 'Old key', 'Shared with you', 'Claude 2'].map((part) => text.indexOf(part))].sort((a, b) => a - b));
    expect(row(/Old key/).textContent).not.toContain('API key');
  });

  it('switches a Claude chat and says when it applies', async () => {
    let active = 'p1-claude';
    const calls = serve(() => payload({ activeCredentialId: active }), () => { active = 'ckey'; return reply({ data: { credentialId: 'ckey' } }); });
    show();
    await openPicker();
    expand();
    await act(async () => { fireEvent.click(within(section()!).getByRole('button', { name: /Work key/ })); });
    expect(calls.find((c) => c.method === 'PUT')).toEqual({
      url: '/api/providers/claude/sessions/s1/credential', method: 'PUT', body: { credentialId: 'ckey' },
    });
    expect(screen.getByRole('status').textContent).toContain('Your next message runs on');
    const summary = within(section()!).getByRole('button', { name: /Work key/ });
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(summary);
  });

  it('a Codex chat offers a new chat and writes nothing to this one', async () => {
    const calls = serve(() => payload({ switching: 'new_chat_only' }));
    const onStartNewChat = vi.fn();
    show({ provider: 'codex', onStartNewChat });
    await openPicker();
    expand();
    await act(async () => { fireEvent.click(within(section()!).getByRole('button', { name: /Work key/ })); });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(onStartNewChat).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /New chat on/ })); });
    expect(onStartNewChat).toHaveBeenCalledOnce();
    expect(turnCredentialId({ sessionId: null, provider: 'codex', engine: null })).toBe('ckey');
  });

  it('a new chat keeps the pick for its first turn, with no write', async () => {
    const calls = serve(() => payload({ activeSource: 'default' }));
    show({ sessionId: null });
    await openPicker();
    expand();
    await act(async () => { fireEvent.click(within(section()!).getByRole('button', { name: /Work key/ })); });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(calls.some((c) => c.url === '/api/providers/claude/models?credential=ckey')).toBe(true);
    expect(turnCredentialId({ sessionId: null, provider: 'claude', engine: null })).toBe('ckey');
  });

  it('a refused switch keeps the old credential and says so', async () => {
    serve(() => payload(), () => reply({ error: { code: 'CREDENTIAL_NOT_USABLE', details: { reason: 'own_not_linked' } } }, 409));
    show();
    await openPicker();
    expand();
    await act(async () => { fireEvent.click(within(section()!).getByRole('button', { name: /Work key/ })); });
    expect(within(section()!).getByRole('alert').textContent).toContain('Not linked');
  });

  it('gives usage per account, and nothing for an API key', async () => {
    serve(() => payload());
    show();
    await openPicker();
    expand();
    await waitFor(() => expect(section()!.textContent).toContain('42%'));
    expect(within(section()!).getByRole('button', { name: /Work key/ }).textContent).toBe('Work keyAPI key');
  });

  it('marks a model another credential serves', async () => {
    const plan = { ...own, id: 'p1-qwen', unit: 'qwen', label: 'Qwen plan' };
    serve(() => payload({ switching: 'none', credentials: [own, plan], modelCredentialIds: { opus: 'p1-qwen' } }));
    show();
    await openPicker();
    expect(section()).toBeNull();
    expect(screen.getByRole('option', { name: /Opus/ }).textContent).toMatch(/Runs on .Qwen plan/);
  });
});

describe('a lost credential', () => {
  const lost = { ...shared, state: 'lost', reason: 'grant_unavailable' };
  it('names the replacement', async () => {
    serve(() => payload({ credentials: [own, lost], activeCredentialId: 'cshared', fallbackCredentialId: 'p1-claude' }));
    show();
    const notice = await screen.findByTestId('credential-choice-notice');
    expect(notice.textContent).toContain('sara');
    expect(notice.textContent).toContain('Personal');
  });

  it('asks for a choice when nothing replaces it, and opens the picker', async () => {
    serve(() => payload({ credentials: [own, lost], activeCredentialId: 'cshared', fallbackCredentialId: null }));
    show();
    const notice = await screen.findByTestId('credential-choice-notice');
    expect(notice.textContent).toContain('Choose another account to send your message');
    fireEvent.click(within(notice).getByRole('button', { name: 'Choose another account' }));
    expect(within(section()!).getByRole('button', { name: /Personal/ })).toBeTruthy();
  });

  it('with nothing usable left, the notice leads to Settings instead of an empty choice', async () => {
    serve(() => payload({ credentials: [off, lost], activeCredentialId: 'cshared', fallbackCredentialId: null }));
    show();
    const notice = await screen.findByTestId('credential-choice-notice');
    expect(notice.textContent).toContain('No account is available');
    fireEvent.click(within(notice).getByRole('button', { name: 'Manage accounts' }));
    expect(openSettings).toHaveBeenCalledWith('agents', { tab: 'agents', agent: 'claude', category: 'account' });
  });
});

describe('the closed model button', () => {
  const trigger = () => screen.getByRole('button', { name: /Switch model/ });
  it('names the account in use, and marks one that belongs to someone else', async () => {
    serve(() => payload());
    const first = show();
    await waitFor(() => expect(trigger().textContent).toContain('Personal'));
    expect(trigger().querySelector('.lucide-share2')).toBeNull();
    first.unmount();
    serve(() => payload({ activeCredentialId: 'cshared' }));
    show();
    await waitFor(() => expect(trigger().textContent).toContain('Claude 2'));
    expect(trigger().querySelector('.lucide-share2')).toBeTruthy();
    expect(trigger().getAttribute('aria-label')).toMatch(/Account: .*Claude 2.*sara/);
  });

  it('names what the next turn runs on when the chosen one is lost', async () => {
    serve(() => payload({ credentials: [own, { ...shared, state: 'lost' }], activeCredentialId: 'cshared', fallbackCredentialId: 'p1-claude' }));
    show();
    await waitFor(() => expect(trigger().textContent).toContain('Personal'));
  });

  it('a sole shared account is named and read only', async () => {
    serve(() => payload({ credentials: [shared], activeCredentialId: 'cshared', activeSource: 'default' }));
    show();
    await waitFor(() => expect(trigger().textContent).toContain('Claude 2'));
    fireEvent.click(trigger());
    expect(section()!.textContent).toMatch(/sara.*they pay for the usage/);
    expect(within(section()!).queryByRole('button')).toBeNull();
  });

  it('a sole own account changes nothing', async () => {
    serve(() => payload({ credentials: [own] }));
    show();
    await openPicker();
    expect(section()).toBeNull();
    expect(trigger().textContent).not.toContain('Personal');
  });

  it('with the feature off, button and picker are what they are without it', async () => {
    serve(() => ({ models: MODELS }));
    const bare = render(<I18nextProvider i18n={i18n}>
      <InlineModelSwitcher provider="claude" currentModel="opus" catalog={{ claude: MODELS, codex: MODELS } as never}
        onSelect={async () => ({ scope: 'session', model: 'opus' })} sessionId="s1" />
    </I18nextProvider>);
    fireEvent.click(trigger());
    expect(screen.getByRole('option').parentElement).toBe(screen.getByRole('listbox'));
    const panel = () => document.querySelector('[data-model-surface]')!.outerHTML;
    const expected = { button: trigger().outerHTML, picker: panel() };
    bare.unmount();
    // As on main: no account, no wider touch area, and the group heading in its own shade.
    expect(expected.button).not.toMatch(/before:|<bdi/);
    expect(expected.picker).toContain('text-muted-foreground/70');
    show();
    await openPicker();
    expect({ button: trigger().outerHTML, picker: panel() }).toEqual(expected);
  });
});

describe('a reply that ran on another credential', () => {
  const claude = { provider: 'claude', engine: null };
  const ended = (over: Record<string, unknown> = {}) => ({
    pinnedCredentialId: 'cshared', ranOnCredentialId: 'p1-claude', selectionLost: { reason: 'grant_unavailable' }, ...over,
  });
  const notice = () => screen.queryByTestId('credential-choice-notice');
  const end = (frame: Record<string, unknown>, sid = 's1') => act(async () => { noteTurnEnded(sid, claude, frame); });

  it('says which one it ran on and why, until a reply runs on the chat\'s own', async () => {
    serve(() => payload({ activeCredentialId: 'cshared' }));
    show();
    await act(async () => {});
    await end(ended(), 'other-chat');
    expect(notice()).toBeNull();
    await end(ended());
    expect(notice()!.textContent).toMatch(/^The last reply ran on .Personal. because the owner of .Claude 2. \(Subscription\) stopped sharing it\.Choose/);
    await end(ended({ ranOnCredentialId: 'cshared', selectionLost: undefined }));
    expect(notice()).toBeNull();
  });

  it('is still said when the chat was not open as the reply ended, and once dismissed stays so', async () => {
    noteTurnEnded('s1', claude, ended({ selectionLost: { reason: 'choice_changed' } }));
    serve(() => payload({ activeCredentialId: 'cshared' }));
    show();
    expect((await screen.findByTestId('credential-choice-notice')).textContent).toContain('changed while the message waited.');
    fireEvent.click(within(notice()!).getByRole('button', { name: 'Dismiss' }));
    await end(ended({ selectionLost: { reason: 'choice_changed' } }));
    expect(notice()).toBeNull();
  });

  it('a refused message ran on nothing', async () => {
    serve(() => payload({ activeCredentialId: 'cshared' }));
    show();
    await act(async () => {});
    await end({ pinnedCredentialId: 'cshared' });
    expect(notice()).toBeNull();
  });
});

describe('what a turn sends', () => {
  const claude = { provider: 'claude', engine: null };
  const mount = (props: Partial<{ sessionId: string | null; provider: string }> = {}) => renderHook(() => useCredentialChoice({
    provider: 'claude', engine: null, sessionId: 's1', enabled: true, onStartNewChat: () => {}, ...props,
  }));

  it('the pick follows the chat it started until the server names its pin, and never another engine', () => {
    setPickedCredential({ sessionId: null, ...claude }, 'ckey');
    expect(turnCredentialId({ sessionId: null, provider: 'claude', engine: 'glm' })).toBeNull();
    noteCredentialSent('m1', { sessionId: null, ...claude }, 'ckey');
    noteSessionBorn('m1', 's9');
    expect(turnCredentialId({ sessionId: null, ...claude })).toBeNull();
    expect(turnCredentialId({ sessionId: 's9', ...claude })).toBe('ckey');
    expect(turnCredentialId({ sessionId: 's9', provider: 'claude', engine: 'glm' })).toBeNull();
    noteTurnEnded('s9', claude, { pinnedCredentialId: 'ckey' });
    expect(turnCredentialId({ sessionId: 's9', ...claude })).toBeNull();
  });

  it.each([
    ['an unpinned Claude chat names the one on screen', {}, {}, 'p1-claude'],
    ['a pinned chat names the one on screen too, so a stale tab is refused', { activeSource: 'session' }, {}, 'p1-claude'],
    ['a pinned Codex chat does as well', { activeSource: 'session', switching: 'new_chat_only' }, { provider: 'codex' }, 'p1-claude'],
    ['one that does not work is not named', { credentials: [{ ...own, state: 'not_linked' }, key] }, {}, null],
    ['a started Codex chat names none', { switching: 'new_chat_only' }, { provider: 'codex' }, null],
    ['a new Codex chat names the one on screen', { switching: 'new_chat_only' }, { provider: 'codex', sessionId: null }, 'p1-claude'],
    ['a body that takes no choice names none', { switching: 'none' }, {}, null],
  ])('%s', async (_name, over, props, expected) => {
    serve(() => payload({ activeSource: 'default', ...over }));
    const { result } = mount(props);
    await waitFor(() => expect(result.current.view).toBeTruthy());
    expect(turnCredentialId({ sessionId: 's1', ...claude, ...props })).toBe(expected);
  });

  it('every finished turn reloads the picker, and none does while the feature is off', async () => {
    let on = true;
    const calls = serve(() => (on ? payload() : { models: MODELS }));
    const first = mount();
    await waitFor(() => expect(first.result.current.view).toBeTruthy());
    const before = calls.length;
    await act(async () => { noteTurnEnded('s1', claude, {}); });
    expect(calls.length).toBe(before + 1);
    first.unmount();
    on = false;
    const second = mount({ sessionId: 's2' });
    await waitFor(() => expect(second.result.current.view).toBeNull());
    const settled = calls.length;
    await act(async () => { noteTurnEnded('s2', claude, {}); });
    expect(calls.length).toBe(settled);
  });
});

describe('refused turns', () => {
  const frame = (code: string, credential: Record<string, unknown>) => ({ kind: 'complete', code, notStarted: true, credential: { code, provider: 'claude', ...credential } });
  const names: Record<string, string> = { ckey: 'Work key', 'p1-claude': 'Personal' };
  const actions = { onRetry: vi.fn(), onChoose: vi.fn(), nameOf: (id: string | null) => (id ? names[id] ?? null : null) };
  const card = (msg: unknown, readyId: string | null = null) => {
    const refusal = readCredentialChoiceRefusal(msg)!;
    render(<I18nextProvider i18n={i18n}><CredentialRefusalNotice refusal={refusal} readyId={readyId} {...actions} /></I18nextProvider>);
    return screen.getByTestId('credential-refusal');
  };
  beforeEach(() => { actions.onRetry.mockReset(); actions.onChoose.mockReset(); });

  it('is null for any other refusal', () => {
    expect(readCredentialChoiceRefusal({ code: 'CREDENTIAL_NOT_LINKED', credential: { reason: 'own_not_linked' } })).toBeNull();
    expect(readCredentialChoiceRefusal({ code: 'session_busy' })).toBeNull();
  });
  it('a pin mismatch names both accounts and sends on the chat\'s', () => {
    noteCredentialSent('m1', { sessionId: 's1', provider: 'claude', engine: null }, 'p1-claude');
    const notice = card({ ...frame('CREDENTIAL_PIN_MISMATCH', { pinnedCredentialId: 'ckey' }), clientMsgId: 'm1' });
    expect(notice.textContent).toMatch(/runs on .Work key., and your message was on .Personal/);
    fireEvent.click(within(notice).getByRole('button', { name: /Send on .Work key/ }));
    expect(actions.onRetry).toHaveBeenCalledOnce();
    fireEvent.click(within(notice).getByRole('button', { name: /Choose another account/ }));
    expect(actions.onChoose).toHaveBeenCalledOnce();
  });
  it('a Codex switch offers a new chat only, on the account named', () => {
    const notice = card(frame('CREDENTIAL_SWITCH_NEEDS_NEW_CHAT', { action: 'start_new_chat', credentialId: 'ckey' }), 'p1-claude');
    expect(notice.textContent).toMatch(/runs on .Personal., and your message was on .Work key/);
    expect(within(notice).getAllByRole('button')).toHaveLength(1);
    fireEvent.click(within(notice).getByRole('button', { name: /Send in a new chat on .Work key/ }));
    expect(actions.onRetry).toHaveBeenCalledOnce();
  });
  it.each([
    ['CREDENTIAL_NOT_LINKED', { reason: 'selected_credential_unavailable', actions: ['choose_credential', 'link_own'] }],
    ['CREDENTIAL_NOT_LINKED', { reason: 'selected_grant_unavailable', requestedCredentialId: 'ckey', actions: ['choose_credential'] }],
    ['CREDENTIAL_DELIVERY_UNSUPPORTED', { settingsAnchor: 'agents/claude' }],
  ])('%s asks to choose another, then to send on it', (code, credential) => {
    const msg = { ...frame(code, credential), pinnedCredentialId: 'ckey' };
    const notice = card(msg, 'ckey');
    expect(within(notice).getAllByRole('button')).toHaveLength(1);
    expect(notice.textContent).toContain('Choose another account, then send it.');
    if ('reason' in credential && credential.reason === 'selected_grant_unavailable') expect(notice.textContent).toContain('stopped sharing');
    fireEvent.click(within(notice).getByRole('button', { name: /Choose another account/ }));
    expect(actions.onChoose).toHaveBeenCalledOnce();
    cleanup();
    fireEvent.click(within(card(msg, 'p1-claude')).getByRole('button', { name: /Send on .Personal/ }));
    expect(actions.onRetry).toHaveBeenCalledOnce();
  });
});

describe('B-2133: the list of the account in use does not stay behind', () => {
  const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });
  const NEW = { OPTIONS: [{ value: 'new', label: 'New' }], DEFAULT: 'new' };
  const hook = (updatedAt: string) => renderHook(
    (readAt: string) => useCredentialChoice({
      provider: 'claude', engine: null, sessionId: 's1', enabled: true, onStartNewChat: () => {}, modelsReadAt: { claude: { updatedAt: readAt } },
    }),
    { initialProps: updatedAt },
  );

  it('reads again after the server served an expired list', async () => {
    vi.useFakeTimers();
    try {
      let isRefreshed = false;
      serve(() => payload(isRefreshed ? { models: NEW } : { revalidating: true }));
      const { result } = hook('t1');
      await settle();
      expect(result.current.models).toEqual(MODELS);
      isRefreshed = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(result.current.models).toEqual(NEW);
    } finally {
      vi.useRealTimers();
    }
  });

  it('follows a refresh made in the new-chat picker, and retries past the cache', async () => {
    let models = MODELS;
    const calls = serve(() => payload({ models }));
    const { result, rerender } = hook('t1');
    await settle();
    models = NEW;
    rerender('t2');
    await settle();
    expect(result.current.models).toEqual(NEW);
    await act(async () => { await result.current.retryModels(); });
    expect(calls.at(-1)?.url).toContain('bypassCache=true');
  });

  it('drops the old account\'s list when the read after a switch fails', async () => {
    let isDown = false;
    fetchMock.mockImplementation(async (_url: string, init: { method?: string } = {}) => {
      if (init.method === 'PUT') { isDown = true; return reply({ data: {} }); }
      return isDown ? reply({}, 502) : reply({ data: payload() });
    });
    const { result } = hook('t1');
    await settle();
    await act(async () => { await result.current.select(shared as never); });
    expect(result.current.models?.degraded).toBe(true);
    expect(result.current.models?.OPTIONS).not.toEqual(MODELS.OPTIONS);
  });

  it('keeps the list when a later read of the same account fails', async () => {
    let isDown = false;
    fetchMock.mockImplementation(async () => (isDown ? reply({}, 502) : reply({ data: payload() })));
    const { result, rerender } = hook('t1');
    await settle();
    isDown = true;
    rerender('t2');
    await settle();
    expect(result.current.models).toEqual(MODELS);
  });
});
