/**
 * T-2159 m3 — acceptance, in the owner's terms:
 *
 *   A member with grants from A (Ahmad) and B (Badr) sees both quotas and
 *   switches to B; after switching, the note says it applies from the next
 *   message; when A's grant is lost, the notice names A.
 *
 * The harness wires the switcher and the notice exactly as the chat composer
 * does: one controller hook, the notice above, the switcher in the toolbar.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom, real English strings.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../../i18n/config.js';
import CredentialNotLinkedNotice from '../credential-link/CredentialNotLinkedNotice';
import { readCredentialNotLinked } from '../credential-link/credentialNotLinked';

import CredentialSwitcher from './CredentialSwitcher';
import { useClaudeCredentialSwitch } from './useClaudeCredentialSwitch';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Names are bidi-isolated (FSI…PDI) inside sentences; read the plain text. */
const plain = (text: string | null) => (text ?? '').replace(/[\u2066-\u2069]/g, '');

const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const usage = (session: number, weekly: number) => ({
  plan: 'max',
  session: { utilization: session, resetsAt: soon(2) },
  weeklyAllModels: { utilization: weekly, resetsAt: soon(30) },
  weeklySonnet: null,
  weeklyOpus: null,
  extraUsage: null,
  fetchedAt: new Date().toISOString(),
  stale: false,
});

let activeOwner: number | null = null;
let lost: { ownerUserId: number; reason: string } | null = null;
/** Whether the member has their own Claude credential linked. */
let ownLinked = true;

const optionsBody = () => ({
  selected: activeOwner === null ? { kind: 'own' } : { kind: 'grant', ownerUserId: activeOwner },
  selectionLost: lost,
  options: [
    ownLinked
      ? { source: { kind: 'own' }, active: activeOwner === null, availability: 'fresh', usage: usage(10, 5), code: null }
      : { source: { kind: 'own' }, active: activeOwner === null, availability: 'unknown', usage: null, code: 'CLAUDE_NOT_LINKED' },
    ...(lost ? [] : [{
      source: { kind: 'grant', ownerUserId: 2, ownerUsername: 'Ahmad' },
      active: activeOwner === 2, availability: 'fresh', usage: usage(42, 18), code: null,
    }]),
    {
      source: { kind: 'grant', ownerUserId: 3, ownerUsername: 'Badr' },
      active: activeOwner === 3, availability: 'stale', usage: usage(71, 64), code: null,
    },
  ],
});

const apiMock = vi.hoisted(() => ({
  claudeUsageOptions: vi.fn(),
  use: vi.fn(),
  confirmLost: vi.fn(),
  overview: vi.fn(),
}));

vi.mock('../../utils/api', () => ({
  api: {
    providers: { claudeUsageOptions: apiMock.claudeUsageOptions },
    credentialGrants: { confirmLost: apiMock.confirmLost, use: apiMock.use, overview: apiMock.overview },
  },
}));

vi.mock('../../contexts/PaletteOpsContext', () => ({
  usePaletteOps: () => ({ openSettings: vi.fn() }),
}));

function ComposerHarness() {
  const controller = useClaudeCredentialSwitch(true);
  return (
    <div>
      {controller.lostNotice && (
        <CredentialNotLinkedNotice
          info={controller.lostNotice}
          ownConfirmation={controller.ownConfirmation}
          onChooseGrant={controller.hasGrants ? () => controller.setOpen(true) : undefined}
          onDismiss={controller.dismissLost}
        />
      )}
      {controller.hasGrants && <CredentialSwitcher controller={controller} />}
    </div>
  );
}

beforeAll(async () => { await i18n.init(); });

beforeEach(async () => {
  await i18n.changeLanguage('en');
  activeOwner = 2;
  lost = null;
  ownLinked = true;
  apiMock.claudeUsageOptions.mockImplementation(async () => json(200, optionsBody()));
  apiMock.use.mockImplementation(async (_provider: string, ownerUserId: number | null) => {
    activeOwner = ownerUserId;
    // The server clears a lost selection once the member chooses again.
    lost = null;
    return json(200, { success: true, data: {} });
  });
  apiMock.overview.mockImplementation(async () => json(200, {
    success: true,
    data: { providers: ['claude'], given: [], received: [], members: [{ id: 2, username: 'Ahmad' }, { id: 3, username: 'Badr' }] },
  }));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('T-2159 m3 acceptance: choosing whose Claude subscription runs the next message', () => {
  it('shows A and B with their quotas, switches to B, and says it applies from the next message', async () => {
    render(<ComposerHarness />);

    const trigger = await screen.findByRole('button', { name: /Claude subscription/i });
    fireEvent.click(trigger);

    const list = await screen.findByRole('listbox', { name: /Claude subscription/i });
    const ahmad = within(list).getByRole('option', { name: /Ahmad's subscription/ });
    const badr = within(list).getByRole('option', { name: /Badr's subscription/ });
    within(list).getByRole('option', { name: /My subscription/ });

    // Both quotas are visible and read out, percentages included.
    expect(ahmad.getAttribute('aria-label')).toMatch(/session 42%.*weekly 18%/i);
    expect(badr.getAttribute('aria-label')).toMatch(/session 71%.*weekly 64%/i);
    expect(ahmad.getAttribute('aria-selected')).toBe('true');
    expect(within(badr).getByText(/cached/i)).toBeTruthy();

    fireEvent.click(badr);

    await waitFor(() => expect(apiMock.use).toHaveBeenCalledWith('claude', 3));
    // Shown in the list header and announced through the live region.
    expect((await screen.findAllByText(/applies from the next message/i)).length).toBeGreaterThan(0);
    expect(screen.getByRole('status').textContent).toMatch(/applies from the next message/i);
    await waitFor(() => {
      const fresh = screen.getByRole('option', { name: /Badr's subscription/ });
      expect(fresh.getAttribute('aria-selected')).toBe('true');
    });
  });

  it('switches with the keyboard alone', async () => {
    render(<ComposerHarness />);
    fireEvent.click(await screen.findByRole('button', { name: /Claude subscription/i }));
    const list = await screen.findByRole('listbox');
    await waitFor(() => expect(document.activeElement).toBe(list));

    // Focus starts on the active row (Ahmad); one step down is Badr.
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    fireEvent.keyDown(list, { key: 'Enter' });
    await waitFor(() => expect(apiMock.use).toHaveBeenCalledWith('claude', 3));
  });

  it('names A when the grant from A is lost and says I am back on my own subscription', async () => {
    // The server falls back to the member's own linked credential and still
    // reports the lost choice: the next message DOES run, on their own.
    lost = { ownerUserId: 2, reason: 'grant_unavailable' };
    activeOwner = null;
    render(<ComposerHarness />);

    const notice = await screen.findByRole('alert');
    expect(plain(notice.textContent)).toMatch(/Ahmad's subscription is no longer available/);
    expect(plain(notice.textContent)).toMatch(/back on your own subscription/i);
    expect(plain(notice.textContent)).not.toMatch(/no subscription to run on/i);
    within(notice).getByRole('button', { name: /choose another subscription/i });
    expect(within(notice).queryByRole('button', { name: /link my account/i })).toBeNull();
  });

  it('names A and offers linking when the member has no own credential to fall back on', async () => {
    lost = { ownerUserId: 2, reason: 'grant_unavailable' };
    activeOwner = null;
    ownLinked = false;
    render(<ComposerHarness />);

    const notice = await screen.findByRole('alert');
    expect(plain(notice.textContent)).toMatch(/Ahmad's subscription is no longer available/);
    expect(plain(notice.textContent)).toMatch(/no subscription to run on/i);
    within(notice).getByRole('button', { name: /choose another subscription/i });
    within(notice).getByRole('button', { name: /link my account/i });
    within(notice).getByRole('button', { name: /ask a member/i });
  });

  it('clicking My subscription clears the notice', async () => {
    lost = { ownerUserId: 2, reason: 'grant_unavailable' };
    activeOwner = null;
    render(<ComposerHarness />);
    await screen.findByRole('alert');

    fireEvent.click(screen.getByRole('button', { name: /Claude subscription/i }));
    const list = await screen.findByRole('listbox');
    // "My subscription" is already the active row, yet choosing it is how the
    // member confirms the fallback; it must reach the server as `null`.
    fireEvent.click(within(list).getByRole('option', { name: /My subscription/ }));

    await waitFor(() => expect(apiMock.use).toHaveBeenCalledWith('claude', null));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('the lost-grant notice can be dismissed', async () => {
    lost = { ownerUserId: 2, reason: 'grant_unavailable' };
    activeOwner = null;
    render(<ComposerHarness />);
    const notice = await screen.findByRole('alert');
    fireEvent.click(within(notice).getByRole('button', { name: /dismiss/i }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('announces a failed switch once, and re-reads the options', async () => {
    apiMock.use.mockImplementationOnce(async () => json(429, { code: 'CREDENTIAL_GRANT_RATE_LIMITED' }));
    render(<ComposerHarness />);
    fireEvent.click(await screen.findByRole('button', { name: /Claude subscription/i }));
    const list = await screen.findByRole('listbox');
    const callsBefore = apiMock.claudeUsageOptions.mock.calls.length;
    fireEvent.click(within(list).getByRole('option', { name: /Badr's subscription/ }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/too many switches/i);
    expect(screen.getByRole('status').textContent).toBe('');
    await waitFor(() => expect(apiMock.claudeUsageOptions.mock.calls.length).toBeGreaterThan(callsBefore));
  });

  it('renders the same notice for a 409 refusal of a lost selection', () => {
    const info = readCredentialNotLinked({
      code: 'CREDENTIAL_NOT_LINKED',
      credential: {
        provider: 'claude',
        reason: 'selected_grant_unavailable',
        grantorUsername: 'Ahmad',
        actions: ['link_own', 'choose_grant', 'request_share'],
        settingsAnchor: 'agents/claude',
      },
    });
    expect(info).not.toBeNull();
    render(<CredentialNotLinkedNotice info={info!} onChooseGrant={() => undefined} />);
    const notice = screen.getByRole('alert');
    expect(plain(notice.textContent)).toMatch(/Ahmad's subscription is no longer available/);
    // A refused turn means there was no own credential to fall back on.
    expect(plain(notice.textContent)).toMatch(/no subscription to run on/i);
    within(notice).getByRole('button', { name: /choose another subscription/i });
    within(notice).getByRole('button', { name: /link my account/i });
  });
});

describe('When the final Claude share disappears', () => {
  const confirm = /keep my own subscription/i;
  beforeEach(() => {
    lost = { ownerUserId: 2, reason: 'grant_unavailable' };
    activeOwner = null;
    apiMock.claudeUsageOptions.mockImplementation(async () => json(200, {
      ...optionsBody(), options: optionsBody().options.slice(0, 1),
    }));
  });

  it('keeps my choice on reopen after explicit confirmation, never declining grants via the switcher', async () => {
    apiMock.confirmLost.mockImplementationOnce(async () => {
      lost = null;
      return json(200, { success: true, data: { selections: { claude: { ownerUserId: null, lost: false } } } });
    });
    const first = render(<ComposerHarness />);
    const button = await screen.findByRole('button', { name: confirm });
    expect(apiMock.confirmLost).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(apiMock.confirmLost).toHaveBeenCalledWith(2);
    expect(apiMock.use).not.toHaveBeenCalled();
    first.unmount();
    render(<ComposerHarness />);
    await waitFor(() => expect(apiMock.claudeUsageOptions).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('uses a verified save even when the following quota read fails', async () => {
    apiMock.confirmLost.mockImplementationOnce(async () => {
      apiMock.claudeUsageOptions.mockRejectedValueOnce(new Error('offline'));
      return json(200, { success: true, data: { selections: { claude: { ownerUserId: null, lost: false } } } });
    });
    render(<ComposerHarness />);
    fireEvent.click(await screen.findByRole('button', { name: confirm }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('keeps the notice and allows retry if the server has not confirmed my choice', async () => {
    apiMock.confirmLost.mockResolvedValueOnce(json(200, { success: true, data: {} }));
    render(<ComposerHarness />);
    fireEvent.click(await screen.findByRole('button', { name: confirm }));
    expect(await screen.findByText(/could not confirm/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: confirm }).hasAttribute('disabled')).toBe(false);
  });

  it('refreshes after a conflict without overriding a restored share', async () => {
    apiMock.confirmLost.mockImplementationOnce(async () => {
      lost = null;
      activeOwner = 2;
      apiMock.claudeUsageOptions.mockImplementation(async () => json(200, optionsBody()));
      return json(409, {});
    });
    render(<ComposerHarness />);
    fireEvent.click(await screen.findByRole('button', { name: confirm }));
    await screen.findByRole('button', { name: /Claude subscription: Ahmad/ });
    expect(apiMock.use).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not offer confirmation without my own linked subscription', async () => {
    ownLinked = false;
    render(<ComposerHarness />);
    await screen.findByRole('button', { name: /link my account/i });
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
  });

  it.each(['CLAUDE_TOKEN_REJECTED', 'CLAUDE_TOKEN_EXPIRED'])('offers to relink when the personal credential is invalid (%s)', async (code) => {
    apiMock.claudeUsageOptions.mockImplementation(async () => json(200, {
      ...optionsBody(), options: [{ source: { kind: 'own' }, active: true, availability: 'unknown', code }],
    }));
    render(<ComposerHarness />);
    await screen.findByRole('button', { name: /link my account/i });
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
    expect(screen.queryByText(/back on your own subscription/i)).toBeNull();
  });

  it('never offers the legacy write while the named picker loads', async () => {
    apiMock.claudeUsageOptions.mockImplementation(async () => json(200, {
      ...optionsBody(), options: [{ ...optionsBody().options[0], credentialId: 'p1-claude' }],
    }));
    render(<ComposerHarness />);
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
  });
});
