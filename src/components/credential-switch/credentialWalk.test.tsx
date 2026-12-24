/**
 * ADR-273 — what a browser walk found: a member whose own account is not linked, two tabs on
 * one chat, a key the provider refuses, and an account taken back by its owner.
 * RUNNER: vitest (jsdom), real English copy.
 */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';

import enChat from '../../i18n/locales/en/chat.json';
import enCommon from '../../i18n/locales/en/common.json';
import enSettings from '../../i18n/locales/en/settings.json';
import OutboxCard from '../chat/view/subcomponents/OutboxCard';
import { parseNamedCredentials } from '../settings/hooks/namedCredentials';

const fetchMock = vi.hoisted(() => vi.fn());
const openSettings = vi.hoisted(() => vi.fn());
vi.mock('../../utils/api', () => ({ authenticatedFetch: fetchMock, api: {} }));
vi.mock('../../contexts/PaletteOpsContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePaletteOps: () => ({ openSettings }),
}));
vi.mock('../auth/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1 } }) }));

import CredentialChoiceNotice from './CredentialChoiceNotice';
import { readCredentialChoiceRefusal } from './credentialChoiceRefusal';
import { readCredentialRef } from './credentialRef';
import {
  forgetRejection, ingestCredentialFrame, noteAccountsChanged, noteCredentialRejected, noteTurnEnded, rejectionOf,
  resetCredentialTurns, turnCredentialId,
} from './credentialTurns';
import { accountsInUse } from './useAccountsInUse';
import { useCredentialChoice } from './useCredentialChoice';
import { useOpenChoiceOnRefusal } from './useOpenChoiceOnRefusal';

const own = { id: 'p1-claude', unit: 'claude', kind: 'subscription', label: 'Personal', labelSource: 'name', isPrimary: true, isOwn: true, owner: null, state: 'usable' };
const key = { id: 'ckey', unit: 'vendor:anthropic', kind: 'api_key', label: 'Office key', labelSource: 'name', isPrimary: false, isOwn: true, owner: null, state: 'usable' };
const unlinked = { ...own, state: 'not_linked', reason: 'own_not_linked' };
const officeRef = { id: 'ckey', label: 'Office key', kind: 'api_key', ownerUsername: null };
const target = { sessionId: 's1', provider: 'claude', engine: null };

let payload: Record<string, unknown>;
const MODELS = { OPTIONS: [{ value: 'opus', label: 'Opus' }], DEFAULT: 'opus' };
const serve = (over: Record<string, unknown> = {}) => {
  payload = { models: MODELS, credentials: [own, key], activeCredentialId: 'p1-claude', activeSource: 'session', switching: 'free', ...over };
};

const i18n = i18next.createInstance();
beforeEach(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en', fallbackLng: 'en', ns: ['chat', 'common', 'settings'], defaultNS: 'chat',
    resources: { en: { chat: enChat, common: enCommon, settings: enSettings } }, interpolation: { escapeValue: false },
  });
  resetCredentialTurns();
  openSettings.mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ data: payload }) }));
  serve();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const mount = async (sessionId: string | null = 's1') => {
  const hook = renderHook(() => useCredentialChoice({ provider: 'claude', engine: null, sessionId, enabled: true, onStartNewChat: () => {} }));
  await waitFor(() => expect(hook.result.current.view).toBeTruthy());
  return hook;
};

type Entry = Parameters<typeof OutboxCard>[0]['entry'];
const refusedEntry = (over: Record<string, unknown>): Entry => ({
  id: 'e1', text: 'keep me', status: 'failed', createdAt: 1, imageNames: [], intent: {}, ...over,
}) as unknown as Entry;
const onRetry = vi.fn();
function Chat({ entry }: { entry?: Entry }) {
  const choice = useCredentialChoice({ provider: 'claude', engine: null, sessionId: 's1', enabled: true, onStartNewChat: () => {} });
  const noop = () => {};
  return (
    <>
      <CredentialChoiceNotice choice={choice} />
      {entry && <OutboxCard entry={entry} accounts={choice.view ? choice : undefined} onRetry={onRetry} onEdit={noop} onDelete={noop} onVerify={noop} />}
      <output data-testid="opened">{choice.openRequest}</output>
    </>
  );
}
const show = async (entry?: Entry) => {
  render(<I18nextProvider i18n={i18n}><Chat entry={entry} /></I18nextProvider>);
  await act(async () => {});
};
const plain = (element: HTMLElement) => element.textContent!.replace(/[\u2066-\u2069]/g, '');

describe('a member whose own account is not linked', () => {
  it('is always offered the account that works, and names nothing until one is chosen', async () => {
    serve({ credentials: [unlinked, key], activeSource: 'own_primary' });
    const { result } = await mount(null);
    expect(result.current).toMatchObject({ offered: true, mustChoose: true, anyUsable: true, usableId: null });
    expect(turnCredentialId({ ...target, sessionId: null })).toBeNull();
    serve({ credentials: [unlinked, key], activeCredentialId: 'ckey', activeSource: 'request' });
    await act(async () => { await result.current.select({ ...key, kind: 'api_key' } as never); });
    expect(result.current.mustChoose).toBe(false);
    expect(turnCredentialId({ ...target, sessionId: null })).toBe('ckey');
  });

  it('with no account at all there is nothing to choose', async () => {
    serve({ credentials: [unlinked], activeSource: 'own_primary' });
    const { result } = await mount(null);
    expect(result.current).toMatchObject({ offered: false, mustChoose: false, anyUsable: false });
  });

  it.each([
    ['the server asks for a choice', { credentialChoice: readCredentialChoiceRefusal({ code: 'CREDENTIAL_NOT_LINKED', credential: { reason: 'must_choose_credential', actions: ['choose_credential', 'link_own'] } }) }],
    ['the older «not linked» refusal', { reasonCode: 'CREDENTIAL_NOT_LINKED', credential: { reason: 'not_linked' } }],
  ])('%s: the card opens the choice instead of ending there', async (_name, refusal) => {
    serve({ credentials: [unlinked, key], activeSource: 'own_primary' });
    await show(refusedEntry(refusal));
    const card = screen.getByTestId('credential-refusal');
    expect(card.textContent).toContain('Your default account cannot be used now.');
    const before = screen.getByTestId('opened').textContent;
    fireEvent.click(within(card).getByRole('button', { name: 'Choose another account' }));
    expect(screen.getByTestId('opened').textContent).not.toBe(before);
  });
});

it('the action asks for a choice, whatever reason comes with it', () => {
  const kindOf = (reason: string) => readCredentialChoiceRefusal({ code: 'CREDENTIAL_NOT_LINKED', credential: { reason, actions: ['choose_credential', 'link_own'] } })?.kind;
  expect(kindOf('must_choose_credential')).toBe('mustChoose');
  expect(kindOf('not_linked')).toBe('mustChoose');
  expect(kindOf('grantor_not_linked')).toBe('unavailable');
  expect(kindOf('selected_credential_unavailable')).toBe('unavailable');
});

describe('a refusal that asks for a choice opens the list', () => {
  const refused = { id: 'e1', credentialChoice: { kind: 'unavailable', credentialId: null } } as unknown as Entry;
  const openings = (isPhone: boolean, entries: Entry[] = [refused]) => {
    vi.stubGlobal('matchMedia', () => ({ matches: isPhone }));
    const requestOpen = vi.fn();
    const { rerender } = renderHook((offered: boolean) => useOpenChoiceOnRefusal(entries, { offered, requestOpen }), { initialProps: false });
    expect(requestOpen).not.toHaveBeenCalled();
    rerender(true);
    rerender(false);
    rerender(true);
    vi.unstubAllGlobals();
    return requestOpen.mock.calls.length;
  };

  it('once on a wide screen, and never by itself on a phone, where it would cover the notice', () => {
    expect(openings(false)).toBe(1);
    expect(openings(true)).toBe(0);
  });

  it('not for a refusal with another way forward', () => {
    expect(openings(false, [{ ...refused, credentialChoice: { kind: 'pinMismatch', credentialId: 'ck' } } as Entry])).toBe(0);
  });
});

describe('one chat in two tabs', () => {
  it('reads the account again when another tab moves the chat, and for this chat only', async () => {
    const { result } = await mount();
    serve({ activeCredentialId: 'ckey' });
    const before = fetchMock.mock.calls.length;
    await act(async () => { ingestCredentialFrame(JSON.stringify({ type: 'session_credential_changed', sessionId: 'other' })); });
    await act(async () => { ingestCredentialFrame('session_credential_changed, not JSON'); });
    expect(fetchMock.mock.calls.length).toBe(before);
    await act(async () => { ingestCredentialFrame(JSON.stringify({ type: 'session_credential_changed', sessionId: 's1' })); });
    expect(result.current.view!.activeCredentialId).toBe('ckey');
    expect(turnCredentialId(target)).toBe('ckey');
  });

  it('reads it once as the tab is looked at again', async () => {
    const { result } = await mount();
    serve({ activeCredentialId: 'ckey' });
    const before = fetchMock.mock.calls.length;
    await act(async () => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); });
    expect(fetchMock.mock.calls.length).toBe(before + 1);
    expect(result.current.view!.activeCredentialId).toBe('ckey');
  });

  it('does neither while the feature is off', async () => {
    payload = { models: MODELS };
    renderHook(() => useCredentialChoice({ provider: 'claude', engine: null, sessionId: 's1', enabled: true, onStartNewChat: () => {} }));
    await act(async () => {});
    const before = fetchMock.mock.calls.length;
    await act(async () => { window.dispatchEvent(new Event('focus')); noteAccountsChanged(); });
    expect(fetchMock.mock.calls.length).toBe(before);
  });

  it('a message sent from the stale tab is kept, says the new account, and is sent on it', async () => {
    serve({ activeCredentialId: 'ckey' });
    const credentialChoice = readCredentialChoiceRefusal({
      code: 'CREDENTIAL_PIN_MISMATCH', credential: { reason: 'credential_changed', pinnedCredentialId: 'ckey', requestedCredentialId: 'p1-claude' },
    });
    await show(refusedEntry({ credentialChoice }));
    expect(screen.getByText('keep me')).toBeTruthy();
    const card = screen.getByTestId('credential-refusal');
    expect(plain(card)).toContain("This chat's account was changed to Office key, and your message was on Personal.");
    fireEvent.click(within(card).getByRole('button', { name: /Send on .Office key/ }));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});

describe('a key the provider refuses', () => {
  it('is named, with a way to another account and to Settings, until the next send', async () => {
    await show();
    await act(async () => { expect(noteCredentialRejected('s1', { credential: officeRef })).toBe(true); });
    const notice = screen.getByRole('alert');
    expect(plain(notice)).toContain('The provider refused Office key (API key): the key is wrong');
    fireEvent.click(within(notice).getByRole('button', { name: 'Manage accounts' }));
    expect(openSettings).toHaveBeenCalledOnce();
    const before = screen.getByTestId('opened').textContent;
    fireEvent.click(within(notice).getByRole('button', { name: 'Choose another account' }));
    expect(screen.getByTestId('opened').textContent).not.toBe(before);
    forgetRejection('s1');
    expect(rejectionOf('s1')).toBeNull();
  });

  describe('after a reload', () => {
    const rejected = { code: 'credential_rejected', reason: '401 invalid x-api-key', credential: officeRef };
    const notice = () => screen.queryByTestId('credential-choice-notice');

    it('says it again from the server\'s answer, and with a code alone', async () => {
      serve({ rejected });
      await show();
      expect(plain(notice()!)).toContain('The provider refused Office key (API key)');
      expect(screen.getByTestId('provider-words').textContent).toBe('401 invalid x-api-key');
      cleanup();
      resetCredentialTurns();
      serve({ rejected: { code: 'credential_rejected' } });
      await show();
      expect(notice()!.textContent).toContain(enChat.serverError.credential_rejected);
      expect(screen.queryByTestId('provider-words')).toBeNull();
    });

    it('an answer read before the next send, or before a correction in Settings, does not bring it back', async () => {
      serve({ rejected });
      await show();
      forgetRejection('s1');
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(notice()).toBeNull();
      cleanup();
      resetCredentialTurns();
      await show();
      expect(notice()).toBeTruthy();
      await act(async () => { noteAccountsChanged(); });
      expect(notice()).toBeNull();
    });

    it('leaves once another tab moves the chat', async () => {
      serve({ rejected });
      await show();
      serve({ activeCredentialId: 'ckey' });
      await act(async () => { ingestCredentialFrame(JSON.stringify({ type: 'session_credential_changed', sessionId: 's1' })); });
      expect(notice()).toBeNull();
    });
  });

  it('a change in Settings clears it', async () => {
    await show();
    await act(async () => { noteCredentialRejected('s1', { credential: officeRef }); });
    await act(async () => { noteAccountsChanged(); });
    expect(screen.queryByTestId('credential-choice-notice')).toBeNull();
  });

  it('a frame replayed after a reconnect names no account: the notice still says it', async () => {
    await show();
    await act(async () => { expect(noteCredentialRejected('s1', {})).toBe(true); });
    const notice = screen.getByRole('alert');
    expect(notice.textContent).toContain(enChat.serverError.credential_rejected);
    expect(within(notice).getByRole('button', { name: 'Choose another account' })).toBeTruthy();
    expect(within(notice).getByRole('button', { name: 'Manage accounts' })).toBeTruthy();
  });

  it('the provider\'s own words are the detail, with or without a name', async () => {
    await show();
    await act(async () => { noteCredentialRejected('s1', { credential: officeRef, reason: ' 401 invalid x-api-key ' }); });
    expect(within(screen.getByRole('alert')).getByTestId('provider-words').textContent).toBe('401 invalid x-api-key');
    await act(async () => { noteCredentialRejected('s1', { reason: '401' }); });
    expect(screen.getByTestId('provider-words').textContent).toBe('401');
    await act(async () => { noteCredentialRejected('s1', { credential: officeRef }); });
    expect(screen.queryByTestId('provider-words')).toBeNull();
  });

  it('with no accounts on screen the error line is left to say it', async () => {
    payload = { models: MODELS };
    await show();
    expect(noteCredentialRejected('s1', { credential: officeRef })).toBe(false);
  });
});

describe('an account its owner took back', () => {
  const lost = { id: 'cgone', label: 'Team key', kind: 'api_key', ownerUsername: 'sara' };

  it('is called a key by the refused card and by the notice', async () => {
    const credentialChoice = readCredentialChoiceRefusal({ code: 'CREDENTIAL_NOT_LINKED', credential: { reason: 'grant_unavailable', lostCredential: lost } });
    await show(refusedEntry({ credentialChoice }));
    expect(plain(screen.getByTestId('credential-refusal'))).toContain('The owner of Team key (API key) stopped sharing it.');
    await act(async () => { noteTurnEnded('s1', target, { pinnedCredentialId: 'p1-claude', ranOnCredentialId: 'p1-claude', selectionLost: { reason: 'grant_unavailable', credential: lost } }); });
    expect(plain(screen.getByTestId('credential-choice-notice'))).toContain('because the owner of');
  });

  const former = { id: 'cgone', label: 'Claude', kind: 'api_key', ownerUsername: 'sara', formerShare: true };

  it.each([
    ['api_key', 'The key sara shared with you'], ['subscription', 'The subscription sara shared with you'], [null, 'The account sara shared with you'],
  ])('a former share (%s) is told by who shared it, not by the provider name', async (kind, words) => {
    const credentialChoice = readCredentialChoiceRefusal({
      code: 'CREDENTIAL_NOT_LINKED', credential: { reason: 'selected_grant_unavailable', actions: ['choose_credential', 'link_own'], lostCredential: { ...former, kind } },
    });
    await show(refusedEntry({ credentialChoice }));
    const card = screen.getByTestId('credential-refusal');
    expect(plain(card)).toContain(`${words}: Its owner stopped sharing it.`);
    expect(plain(card)).not.toContain('Claude');
    expect(within(card).getByRole('button', { name: 'Choose another account' })).toBeTruthy();
  });

  it('the notice and the picker say the same of a lost share, whose row has only the provider name', async () => {
    const row = { ...key, id: 'cgone', label: 'Claude', labelSource: 'fallback', isOwn: false, owner: { userId: 7, username: 'sara' }, state: 'lost', reason: 'grant_unavailable' };
    serve({ credentials: [own, key, row], activeCredentialId: 'cgone', fallbackCredentialId: null });
    await show();
    expect(plain(screen.getByRole('alert'))).toContain('The key sara shared with you is no longer available. Choose another account');
    const { result } = await mount();
    expect(result.current.nameOf('cgone')!.replace(/[\u2066-\u2069]/g, '')).toMatch(/key sara shared with you$/i);
  });

  it('the reply that ran elsewhere names the former share the same way', async () => {
    await show();
    await act(async () => { noteTurnEnded('s1', target, { pinnedCredentialId: 'p1-claude', ranOnCredentialId: 'p1-claude', selectionLost: { reason: 'grant_unavailable', credential: former } }); });
    const text = plain(screen.getByTestId('credential-choice-notice'));
    expect(text).toContain('sara');
    expect(text).not.toContain('Claude');
  });

  it('never carries more than the fields the server promises', () => {
    expect(readCredentialRef({ ...lost, email: 'a@b.c' })).toEqual({ ...lost, formerShare: false });
    expect(readCredentialRef({ id: 5 })).toBeNull();
  });
});

describe('the account a new chat of each harness runs on', () => {
  const row = (id: string, requirementUnit: string, kind: string, inUse: boolean) => ({ id, requirementUnit, kind, inUse, label: id });
  const data = (enabled: boolean) => parseNamedCredentials({
    enabled, own: [row('mine', 'codex', 'subscription', false), row('k', 'codex', 'api_key', true)], shared: [row('s', 'claude', 'subscription', true)],
  });

  it('is the pick, else the one in use; nothing while the feature is off', () => {
    expect(accountsInUse(data(true), () => null)).toEqual({ codex: { kind: 'api_key', isShared: false }, claude: { kind: 'subscription', isShared: true } });
    expect(accountsInUse(data(true), (provider) => (provider === 'codex' ? 'mine' : null)).codex).toEqual({ kind: 'subscription', isShared: false });
    expect(accountsInUse(data(false), () => null)).toEqual({});
  });
});
