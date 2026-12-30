/**
 * NamedCredentials.test.tsx — ADR-273 P2 in the member's terms (T-2260): several named
 * credentials per agent, each shared on its own. Answers copy the shapes of
 * `server/modules/providers/services/named-credentials.view.ts` and the flat 429 of
 * `server/middleware/rate-limit.js`; texts come from the real English bundle.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import arSettings from '../../../../../../../i18n/locales/ar/settings.json';
import enCommon from '../../../../../../../i18n/locales/en/common.json';
import enSettings from '../../../../../../../i18n/locales/en/settings.json';
import type { useCredentialGrants } from '../../../../../hooks/useCredentialGrants';

const api = vi.hoisted(() => ({
  credentials: {
    overview: vi.fn(), create: vi.fn(), rename: vi.fn(), setSecret: vi.fn(), remove: vi.fn(),
    setGrantees: vi.fn(), respond: vi.fn(), setDefault: vi.fn(), usageLog: vi.fn(),
  },
  credentialGrants: { usageLog: vi.fn() },
  providers: { claudeUsageOptions: vi.fn(), providerQuotaOptions: vi.fn() },
}));
vi.mock('../../../../../../../utils/api', () => ({ api }));
vi.mock('../../../../../../auth', () => ({ useAuth: () => ({ user: { id: 1, role: 'user', username: 'nader' } }) }));
vi.mock('../../../../../../auth/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1 } }) }));

import { useNamedCredentials } from '../../../../../hooks/useNamedCredentials';
import Section from './CredentialGrantsSection';

/** The Account tab owns the credentials state; this is its part of the wiring. */
function CredentialGrantsSection(props: Omit<React.ComponentProps<typeof Section>, 'named'>) {
  return <Section {...props} named={useNamedCredentials(true)} />;
}

const WORK = 'caaaaaaaaaaaaaaaaaaaa';
const TRIAL = 'cbbbbbbbbbbbbbbbbbbbb';
const FROM_JALAL = 'ccccccccccccccccccccc';
const SECRET = 'sk-ant-secret-value-0001';

const item = (over: Record<string, unknown>) => ({
  id: WORK, unit: 'vendor:anthropic', requirementUnit: 'claude', kind: 'api_key', isPrimary: false, seq: 2,
  label: 'Work key', labelSource: 'name', displayName: 'Work key', linked: true, inUse: false,
  createdAt: '2026-12-22 10:00:00', ...over,
});
const primary = item({
  id: 'p1-claude', unit: 'claude', kind: 'subscription', isPrimary: true, seq: 1, label: 'nader@example.com',
  labelSource: 'email', displayName: null, inUse: true, createdAt: '', grantees: [],
});
const own = (over: Record<string, unknown>) => item({ grantees: [], ...over });
const shared = (over: Record<string, unknown>) => item({
  id: FROM_JALAL, label: 'Lab key', displayName: 'Lab key', owner: { userId: 3, username: 'jalal' }, declined: false, ...over,
});

const overview = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  own: [primary, own({}), own({ id: TRIAL, seq: 3, label: 'Trial key', displayName: 'Trial key' })],
  shared: [shared({})],
  members: [{ id: 2, username: 'hadeel' }, { id: 3, username: 'jalal' }],
  defaults: { claude: { credentialId: null, effectiveCredentialId: 'p1-claude', lost: false, reason: null } },
  creatable: [
    { unit: 'vendor:anthropic', requirementUnit: 'claude', kinds: ['api_key'], available: true },
    { unit: 'codex', requirementUnit: 'codex', kinds: ['api_key'], available: false },
  ],
  ...over,
});
const OFF = { enabled: false, own: [], shared: [], members: [], defaults: {}, creatable: [] };

const ok = (data: unknown, status = 200) => Response.json({ success: true, data }, { status });
const refused = (status: number, code: string, details?: unknown) =>
  Response.json({ success: false, error: { code, message: 'server text', ...(details ? { details } : {}) } }, { status });
const CHANGED = 'CREDENTIAL_KEY_CHANGED_OUTSIDE';

const refreshGrants = vi.fn(async () => {});
const onSelected = vi.fn();
const grants = {
  overview: {
    providers: ['claude', 'codex'], given: [], received: [], members: [{ id: 2, username: 'hadeel' }], claudeGrantOwnDir: true,
  },
  receivedOverview: true, loading: false, saving: false, error: null, refresh: refreshGrants,
  setGrantees: vi.fn(async () => true), selectGrant: vi.fn(async () => true),
} as unknown as ReturnType<typeof useCredentialGrants>;

async function mount(data: unknown, { agent = 'claude', lng = 'en', read }: { agent?: string; lng?: string; read?: () => Promise<Response> } = {}) {
  api.credentials.overview.mockImplementation(
    read ?? (async () => (data instanceof Response || data instanceof Promise ? data : ok(data))),
  );
  const i18n = createInstance();
  await i18n.use(initReactI18next).init({
    lng, fallbackLng: 'en', interpolation: { escapeValue: false },
    resources: { en: { settings: enSettings, common: enCommon }, ar: { settings: arSettings } },
  });
  const view = render(
    <I18nextProvider i18n={i18n}>
      <CredentialGrantsSection agent={agent as 'claude'} grants={grants} onSelected={onSelected} />
    </I18nextProvider>,
  );
  await act(async () => {});
  return view;
}

const row = (name: string) => screen.getByRole('radio', { name }).closest('li')!;
const manage = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name: `Manage ${name}` }));
  return within(screen.getByRole('group', { name }));
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const call of Object.values(api.credentials)) call.mockReset();
  api.credentials.usageLog.mockImplementation(async () => ok({ items: [], total: 0 }));
  api.providers.claudeUsageOptions.mockImplementation(async () => ok({}));
});
afterEach(cleanup);

describe('the feature switch', () => {
  it('off: today’s screen, unchanged', async () => {
    await mount(OFF);
    expect(screen.getByText('Account sharing')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Your account' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add an API key' })).toBeNull();
  });

  it('an older server without the route: today’s screen', async () => {
    await mount(new Response('', { status: 404 }));
    expect(screen.getByRole('combobox', { name: 'Your account' })).toBeTruthy();
  });

  it('an older server that answers the page itself: today’s screen', async () => {
    await mount(new Response('<!doctype html>', { status: 200 }));
    expect(screen.getByRole('combobox', { name: 'Your account' })).toBeTruthy();
  });

  it.each([[true, 'Work key'], [false, null]])('waits for the answer (enabled: %s) before showing either screen', async (enabled, radio) => {
    let answer!: (response: Response) => void;
    api.credentials.overview.mockReset();
    const waiting = new Promise<Response>((resolve) => { answer = resolve; });
    await mount(waiting);
    expect(screen.getByRole('status').textContent).toBe('Loading accounts…');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByText('Account sharing')).toBeNull();
    await act(async () => answer(ok(enabled ? overview() : OFF)));
    expect(screen.queryByText('Loading accounts…')).toBeNull();
    if (radio) expect(screen.getByRole('radio', { name: radio })).toBeTruthy();
    else expect(screen.getByText('Account sharing')).toBeTruthy();
  });

  it.each([
    ['a server error', async () => refused(500, 'INTERNAL_ERROR')],
    ['a gateway error page', async () => new Response('<html>', { status: 502 })],
    ['a dropped connection', async () => { throw new TypeError('offline'); }],
  ])('%s on the first read: the failure and a retry, never the old screen', async (_name, failing) => {
    let answer: () => Promise<Response> = failing;
    await mount(null, { read: () => answer() });
    expect(screen.getByRole('alert').textContent).toBe('Could not load your accounts.');
    expect(screen.queryByText('Account sharing')).toBeNull();
    answer = async () => ok(overview());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('radio', { name: 'Work key' })).toBeTruthy();
  });
});

describe('keys left from before the feature was turned off', () => {
  const left = [{ id: WORK, unit: 'vendor:anthropic', label: 'Work key' }, { id: TRIAL, unit: 'codex', label: 'Codex key' }];

  it('are listed under today’s screen, for this agent only, and can be deleted', async () => {
    await mount({ ...OFF, removable: left });
    expect(screen.getByText('Account sharing')).toBeTruthy();
    expect(screen.queryByText('Codex key')).toBeNull();
    api.credentials.remove.mockResolvedValue(ok({ ...OFF, removable: [left[1]] }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Work key' }));
    expect(api.credentials.remove).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('No saved keys are left here.')).toBeTruthy();
    expect(api.credentials.remove).toHaveBeenCalledWith(WORK, false);
    expect(screen.queryByRole('button', { name: 'Delete Work key' })).toBeNull();
  });

  it('identifies a saved subscription before deletion even when the feature is off', async () => {
    const subscription = { id: WORK, unit: 'codex', kind: 'subscription', label: 'Work' };
    await mount({ ...OFF, removable: [subscription, left[1]] }, { agent: 'codex' });
    expect(screen.getByText('Extra accounts saved earlier')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete Work' }));
    expect(screen.getByRole('alertdialog').textContent).toContain('removes the subscription from Nassaj');
    expect(api.credentials.remove).not.toHaveBeenCalled();
  });

  it('a refusal is explained beside the key', async () => {
    await mount({ ...OFF, removable: left });
    api.credentials.remove.mockResolvedValue(refused(429, 'CREDENTIAL_RATE_LIMITED'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Work key' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    expect((await screen.findByRole('alert')).closest('li')!.textContent).toMatch(/Work key.*Too many changes/);
  });

  it('nothing is added when none are left', async () => {
    await mount(OFF);
    expect(screen.queryByText('Extra keys saved earlier')).toBeNull();
  });
});

describe('what a member sees', () => {
  it('lists own credentials with type and who each is shared with', async () => {
    await mount(overview({
      own: [primary, own({ grantees: [{ userId: 2, username: 'hadeel', declined: false, createdAt: 't' }] })],
    }));
    expect(row('nader@example.com').textContent).toMatch(/Subscription.*Not shared/);
    expect(row('Work key').textContent).toMatch(/API key.*Shared with.*hadeel/);
  });

  it('lists shared credentials by name and owner, never an email', async () => {
    await mount(overview({ shared: [shared({}), shared({ id: 'p3-claude', label: 'j@example.com', labelSource: 'email' })] }));
    expect(row('Lab key').textContent).toMatch(/From .?jalal/);
    expect(screen.queryByText(/j@example\.com/)).toBeNull();
    expect(screen.getByRole('radio', { name: "jalal's account" })).toBeTruthy();
  });

  it('shows a shared subscription’s usage only when there is a value', async () => {
    const primaryOf = (userId: number, username: string) =>
      shared({ id: `p${userId}-claude`, unit: 'claude', kind: 'subscription', isPrimary: true, label: `Claude of ${username}`, owner: { userId, username } });
    api.providers.claudeUsageOptions.mockImplementation(async () => Response.json({ options: [
      { source: { kind: 'grant', ownerUserId: 3 }, availability: 'fresh', usage: { session: { utilization: 0 } } },
    ] }));
    await mount(overview({ shared: [primaryOf(2, 'hadeel'), primaryOf(3, 'jalal')] }));
    expect(row('Claude of jalal').textContent).toContain('W — - C 0%');
    expect(row('Claude of hadeel').textContent).not.toMatch(/W|quota/);
  });

  it('shows only the credentials of the open agent', async () => {
    await mount(overview(), { agent: 'codex' });
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('Arabic texts come from the bundle', async () => {
    await mount(overview(), { lng: 'ar' });
    expect(screen.getByText('حسابات Claude')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'أضف مفتاح API' })).toBeTruthy();
  });
});

describe('adding a key', () => {
  const fill = (key = SECRET) => {
    fireEvent.click(screen.getByRole('button', { name: 'Add an API key' }));
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: ' Client key ' } });
    const field = screen.getByLabelText('API key') as HTMLInputElement;
    expect([field.type, field.autocomplete]).toEqual(['password', 'off']);
    fireEvent.change(field, { target: { value: key } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  };
  const created = own({ id: 'cddddddddddddddddddd2', label: 'Client key', displayName: 'Client key', linked: false });

  it('creates it by name, stores the key, and keeps no copy of it on the page', async () => {
    const { container } = await mount(overview());
    api.credentials.create.mockResolvedValue(ok({ credential: created }, 201));
    api.credentials.setSecret.mockResolvedValue(ok({ credential: { ...created, linked: true } }));
    api.credentials.overview.mockImplementation(async () => ok(overview({ own: [primary, { ...created, linked: true }] })));
    fill();
    expect(await screen.findByText('Key added. Only you can see it until you share it.')).toBeTruthy();
    expect(api.credentials.create).toHaveBeenCalledWith({ unit: 'vendor:anthropic', displayName: 'Client key' });
    expect(api.credentials.setSecret).toHaveBeenCalledWith(created.id, SECRET);
    expect(screen.queryByLabelText('API key')).toBeNull();
    expect(container.innerHTML).not.toContain(SECRET);
  });

  it('a taken name keeps the form open with the reason, the name and the pasted key', async () => {
    await mount(overview());
    api.credentials.create.mockResolvedValue(refused(409, 'CREDENTIAL_NAME_TAKEN'));
    fill();
    expect((await screen.findByRole('alert')).textContent).toBe('You already have an account with this name.');
    expect((screen.getByLabelText('Account name') as HTMLInputElement).value).toBe(' Client key ');
    expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe(SECRET);
    expect(api.credentials.setSecret).not.toHaveBeenCalled();
  });

  it('a refused key leaves the named credential, open for another try', async () => {
    await mount(overview());
    api.credentials.create.mockResolvedValue(ok({ credential: created }, 201));
    api.credentials.setSecret.mockResolvedValue(refused(400, 'INVALID_API_KEY'));
    api.credentials.overview.mockImplementation(async () => ok(overview({ own: [primary, created] })));
    fill('bad key');
    const panel = within(await screen.findByRole('group', { name: 'Client key' }));
    expect(panel.getByRole('alert').textContent).toMatch(/no spaces/);
    expect((panel.getByLabelText('API key') as HTMLInputElement).value).toBe('');
    expect(row('Client key').textContent).toContain('No key yet');
    expect((screen.getByRole('radio', { name: 'Client key' }) as HTMLInputElement).disabled).toBe(true);
  });

  it('says why keys cannot be added when delivery is off', async () => {
    await mount(overview(), { agent: 'codex' });
    const add = screen.getByRole('button', { name: 'Add an API key' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(document.getElementById(add.getAttribute('aria-describedby')!)!.textContent).toMatch(/turned off on this server/);
  });
});

describe('the limit of extra keys', () => {
  const creatable = (remaining: number) => [{ unit: 'vendor:anthropic', requirementUnit: 'claude', kinds: ['api_key'], available: true, remaining }];
  const LIMIT = /limit of extra keys here\. Delete one/;

  it('none remaining: the button says why it is off', async () => {
    await mount(overview({ creatable: creatable(0) }));
    const add = screen.getByRole('button', { name: 'Add an API key' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(document.getElementById(add.getAttribute('aria-describedby')!)!.textContent).toMatch(LIMIT);
  });

  it('reached from another page meanwhile: explained, focused, and the list is read again', async () => {
    await mount(overview({ creatable: creatable(1) }));
    api.credentials.create.mockResolvedValue(refused(409, 'CREDENTIAL_LIMIT_REACHED'));
    api.credentials.overview.mockImplementation(async () => ok(overview({ creatable: creatable(0) })));
    fireEvent.click(screen.getByRole('button', { name: 'Add an API key' }));
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: SECRET } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(document.activeElement?.textContent).toMatch(LIMIT));
    expect(screen.queryByLabelText('API key')).toBeNull();
    expect(api.credentials.setSecret).not.toHaveBeenCalled();
  });
});

describe('managing one credential', () => {
  it('a name with hidden characters says exactly that', async () => {
    await mount(overview());
    api.credentials.rename.mockResolvedValue(refused(400, 'CREDENTIAL_NAME_INVALID'));
    const panel = manage('Work key');
    fireEvent.click(panel.getByRole('button', { name: 'Rename' }));
    fireEvent.change(panel.getByLabelText('Account name'), { target: { value: 'Wo\u200Brk' } });
    fireEvent.click(panel.getByRole('button', { name: 'Save' }));
    expect((await panel.findByRole('alert')).textContent).toMatch(/hidden characters.*Type it/);
  });

  it('a key Nassaj cannot recognise is deleted only after a second, explicit confirmation', async () => {
    await mount(overview());
    api.credentials.remove.mockResolvedValueOnce(refused(409, CHANGED, { confirmable: true })).mockResolvedValueOnce(ok(overview({ own: [primary] })));
    fireEvent.click(manage('Work key').getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    const anyway = await screen.findByRole('button', { name: 'Delete anyway' });
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
    // A tap leaves :hover on the button drawn in its place; without this it loses its red fill.
    expect(anyway.hasAttribute('data-keep-fill')).toBe(true);
    expect(screen.getByRole('alertdialog').textContent).toMatch(/cannot confirm/);
    expect(api.credentials.remove.mock.calls).toEqual([[WORK, false]]);
    fireEvent.click(anyway);
    await waitFor(() => expect(screen.queryByRole('radio', { name: 'Work key' })).toBeNull());
    expect(api.credentials.remove).toHaveBeenLastCalledWith(WORK, true);
  });

  it('cancelling that second step deletes nothing', async () => {
    await mount(overview());
    api.credentials.remove.mockResolvedValue(refused(409, CHANGED, { confirmable: true }));
    fireEvent.click(manage('Work key').getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    await screen.findByRole('button', { name: 'Delete anyway' });
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.credentials.remove).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('radio', { name: 'Work key' })).toBeTruthy();
  });

  it('a key that contradicts its record offers no such step', async () => {
    await mount(overview());
    api.credentials.remove.mockResolvedValue(refused(409, CHANGED, { confirmable: false }));
    fireEvent.click(manage('Work key').getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/changed outside Nassaj/);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('renames it; an empty name returns the automatic one', async () => {
    await mount(overview());
    api.credentials.rename.mockImplementation(async () => ok({ credential: own({ label: 'Claude 2', displayName: null }) }));
    const panel = manage('Work key');
    fireEvent.click(panel.getByRole('button', { name: 'Rename' }));
    const field = panel.getByLabelText('Account name') as HTMLInputElement;
    expect(field.value).toBe('Work key');
    fireEvent.change(field, { target: { value: '  ' } });
    fireEvent.click(panel.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.credentials.rename).toHaveBeenCalledWith(WORK, null));
  });

  it('replaces the key and confirms it without showing it', async () => {
    const { container } = await mount(overview());
    api.credentials.setSecret.mockResolvedValue(ok({ credential: own({}) }));
    const panel = manage('Work key');
    fireEvent.click(panel.getByRole('button', { name: 'Replace key' }));
    fireEvent.change(panel.getByLabelText('API key'), { target: { value: SECRET } });
    fireEvent.click(panel.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Key saved.')).toBeTruthy();
    expect(container.innerHTML).not.toContain(SECRET);
  });

  it('deletes only after confirmation', async () => {
    await mount(overview());
    api.credentials.remove.mockResolvedValue(ok(overview({ own: [primary] })));
    fireEvent.click(manage('Work key').getByRole('button', { name: 'Delete' }));
    const dialog = within(screen.getByRole('alertdialog'));
    expect(api.credentials.remove).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByRole('radio', { name: 'Work key' })).toBeNull());
    expect(api.credentials.remove).toHaveBeenCalledWith(WORK, false);
    expect(refreshGrants).toHaveBeenCalled();
  });

  it('the first credential has no key or delete action', async () => {
    await mount(overview());
    const panel = manage('nader@example.com');
    expect(panel.getByRole('button', { name: 'Rename' })).toBeTruthy();
    expect(panel.queryByRole('button', { name: /key|Delete/ })).toBeNull();
  });

  it('shares each one with chosen members, and ends one share alone', async () => {
    await mount(overview());
    const granted = own({ grantees: [{ userId: 2, username: 'hadeel', declined: false, createdAt: 't' }] });
    api.credentials.setGrantees.mockImplementation(async (_id: string, ids: number[]) =>
      ok(overview({ own: [primary, ids.length ? granted : own({})] })));
    const panel = manage('Work key');
    fireEvent.focus(panel.getByRole('combobox', { name: 'Share with' }));
    fireEvent.mouseDown(panel.getByRole('option', { name: 'hadeel' }));
    await waitFor(() => expect(row('Work key').textContent).toMatch(/Shared with.*hadeel/));
    expect(api.credentials.setGrantees).toHaveBeenLastCalledWith(WORK, [2]);
    fireEvent.click(panel.getByRole('button', { name: 'Stop sharing with hadeel' }));
    await waitFor(() => expect(row('Work key').textContent).toContain('Not shared'));
    expect(api.credentials.setGrantees).toHaveBeenLastCalledWith(WORK, []);
  });

  it('reads who used that credential from its own log', async () => {
    api.credentials.usageLog.mockImplementation(async () => ok({
      items: [{ granteeUserId: 2, granteeUsername: 'hadeel', sessions: 4, lastUsedAt: '2026-12-21T10:00:00Z' }], total: 1,
    }));
    await mount(overview({ own: [primary, own({ grantees: [{ userId: 2, username: 'hadeel', declined: false, createdAt: 't' }] })] }));
    const panel = manage('Work key');
    expect((await panel.findByRole('rowheader', { name: 'hadeel' })).closest('tr')!.textContent).toMatch(/4/);
    expect(api.credentials.usageLog.mock.calls[0][0]).toBe(WORK);
    expect(api.credentialGrants.usageLog).not.toHaveBeenCalled();
  });
});

describe('the default, and what was shared with me', () => {
  it('chooses the default and refreshes the surfaces that show it', async () => {
    await mount(overview());
    api.credentials.setDefault.mockResolvedValue(ok(overview({ own: [{ ...primary, inUse: false }, own({ inUse: true })] })));
    fireEvent.click(screen.getByRole('radio', { name: 'Work key' }));
    await waitFor(() => expect((screen.getByRole('radio', { name: 'Work key' }) as HTMLInputElement).checked).toBe(true));
    expect(api.credentials.setDefault).toHaveBeenCalledWith('claude', WORK);
    expect(onSelected).toHaveBeenCalledTimes(1);
    expect(refreshGrants).toHaveBeenCalledTimes(1);
  });

  it('declines a shared credential, and accepts it again', async () => {
    await mount(overview());
    api.credentials.respond.mockImplementation(async (_id: string, declined: boolean) => ok(overview({ shared: [shared({ declined })] })));
    fireEvent.click(screen.getByRole('button', { name: 'Stop using it: Lab key' }));
    const accept = await screen.findByRole('button', { name: 'Accept share: Lab key' });
    expect((screen.getByRole('radio', { name: 'Lab key' }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(accept);
    expect(await screen.findByRole('button', { name: 'Stop using it: Lab key' })).toBeTruthy();
    expect(api.credentials.respond.mock.calls).toEqual([[FROM_JALAL, true], [FROM_JALAL, false]]);
  });

  it.each([
    ['grant_unavailable', /withdrawn/],
    ['grantor_not_linked', /owner/],
    ['selected_credential_unavailable', /deleted or has no key/],
    ['own_settings_credential', /apiKeyHelper/],
    ['something_new', /no longer be used/],
  ])('a lost default (%s) asks for another choice, with none selected', async (reason, text) => {
    await mount(overview({
      own: [{ ...primary, inUse: false }],
      defaults: { claude: { credentialId: WORK, effectiveCredentialId: 'p1-claude', lost: true, reason } },
    }));
    expect(screen.getByText('Choose another account').closest('div')!.textContent).toMatch(text);
    expect(screen.getAllByRole('radio').every((radio) => !(radio as HTMLInputElement).checked)).toBe(true);
  });

  it('an owner who has not linked it: named, and not selectable', async () => {
    await mount(overview({ shared: [shared({ linked: false })] }));
    expect(row('Lab key').textContent).toContain('Its owner needs to link it again');
    expect((screen.getByRole('radio', { name: 'Lab key' }) as HTMLInputElement).disabled).toBe(true);
  });
});

describe('refusals', () => {
  it('the flat 429 body reads as a wait, beside the credential', async () => {
    await mount(overview());
    api.credentials.setDefault.mockResolvedValue(Response.json(
      { error: 'Too many credential changes; try again in a minute.', code: 'CREDENTIAL_RATE_LIMITED' }, { status: 429 },
    ));
    fireEvent.click(screen.getByRole('radio', { name: 'Work key' }));
    expect(await within(row('Work key')).findByText('Too many changes. Try again in a minute.')).toBeTruthy();
    expect(onSelected).not.toHaveBeenCalled();
  });

  it('a share withdrawn meanwhile: explained above the list, and the list is read again', async () => {
    await mount(overview());
    api.credentials.respond.mockResolvedValue(refused(404, 'CREDENTIAL_NOT_FOUND'));
    api.credentials.overview.mockImplementation(async () => ok(overview({ shared: [] })));
    fireEvent.click(screen.getByRole('button', { name: 'Stop using it: Lab key' }));
    expect((await screen.findByRole('alert')).textContent).toBe('This account is no longer available.');
    await waitFor(() => expect(screen.queryByText('Lab key')).toBeNull());
  });

  it('an unknown code and a dropped connection never show server text', async () => {
    await mount(overview());
    api.credentials.setDefault.mockResolvedValueOnce(refused(500, 'WAT')).mockRejectedValueOnce(new TypeError('offline'));
    fireEvent.click(screen.getByRole('radio', { name: 'Work key' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The change was not saved. Try again.');
    fireEvent.click(screen.getByRole('radio', { name: 'Work key' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('No connection to the server. Try again.'));
  });
});
