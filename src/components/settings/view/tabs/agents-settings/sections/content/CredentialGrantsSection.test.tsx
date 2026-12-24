/**
 * CredentialGrantsSection — صدق العرض لمشاركة الاعتماد من عضو إلى عضو (T-1675).
 *
 *  • صفحة الوكيل تعرض أعضاء الفريق كخانات، والمعلَّم منهم هو من يعمل باعتمادي،
 *    وبجانبه جوابه (يستخدمه / عاد إلى اعتماده).
 *  • حين يشاركني عضو اعتماده يظهر مبدّل «اعتمادي / اعتماد فلان»، وتنبيه حين
 *    يكون اعتماد الغير قيد الاستخدام.
 *  • وكيل بلا اعتماد يُفوَّض (sakana) لا يعرض شيئاً.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */

import assert from 'node:assert/strict';

import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, describe, it, vi } from 'vitest';

import type { CredentialGrantsOverview } from '../../../../../hooks/useCredentialGrants';

const overview: CredentialGrantsOverview = {
  providers: ['claude', 'codex'],
  members: [
    { id: 2, username: 'Jamil' },
    { id: 3, username: 'jalal' },
  ],
  given: [
    { provider: 'codex', userId: 2, username: 'Jamil', declined: false, createdAt: 't' },
    { provider: 'codex', userId: 3, username: 'jalal', declined: true, createdAt: 't' },
  ],
  received: [
    { provider: 'claude', ownerUserId: 2, ownerUsername: 'Jamil', declined: false, createdAt: 't', inUse: true },
  ],
  claudeGrantOwnDir: false,
};

const setGrantees = vi.fn(async () => true);
const selectGrant = vi.fn(async () => true);

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options?.owner ? `${key}:${String(options.owner)}` : options?.member ? `${key}:${String(options.member)}` : key,
  }),
}));

vi.mock('../../../../../../auth', () => ({
  useAuth: () => ({ user: { id: 1, role: 'user', username: 'me' } }),
}));

vi.mock('../../../../../hooks/useCredentialGrants', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useCredentialGrants: () => ({
      overview,
      loading: false,
      saving: false,
      error: null,
      refresh: vi.fn(),
      setGrantees,
      selectGrant,
    }),
  };
});

// T-2159: the grantor's "who uses my subscription" list.
const usageLog = vi.hoisted(() => ({
  items: [{ granteeUserId: 2, granteeUsername: 'Jamil', sessions: 7, lastUsedAt: '2026-12-08T10:00:00Z' }],
  total: 1,
  loading: false,
  error: false,
  loadMore: vi.fn(),
}));
vi.mock('../../../../../hooks/useGrantUsageLog', () => ({ useGrantUsageLog: () => usageLog }));

import { useCredentialGrants } from '../../../../../hooks/useCredentialGrants';
import { parseNamedCredentials } from '../../../../../hooks/namedCredentials';
import type { NamedCredentials } from '../../../../../hooks/useNamedCredentials';
import Grants from './CredentialGrantsSection';

/** Named credentials (ADR-273) are off here: this file covers the one-credential screen. */
const named = { phase: 'off', overview: parseNamedCredentials(null) } as NamedCredentials;

function CredentialGrantsSection({ agent }: Pick<React.ComponentProps<typeof Grants>, 'agent'>) {
  return <Grants agent={agent} grants={useCredentialGrants(true)} named={named} />;
}

afterEach(() => {
  cleanup();
  setGrantees.mockClear();
  selectGrant.mockClear();
});

describe('CredentialGrantsSection', () => {
  it('codex: الممنوحون شرائط بجواب كلٍّ منهم، والحقل يعرض غير الممنوحين فقط', () => {
    render(<CredentialGrantsSection agent="codex" />);

    assert.equal(screen.queryByText('credentialGrants.given.using'), null);
    assert.ok(screen.getByText('credentialGrants.given.declined'));
    assert.equal(screen.queryAllByRole('radio').length, 0);

    fireEvent.click(screen.getByRole('combobox'));
    // الاثنان ممنوحان ⇒ لا مرشّح.
    assert.ok(screen.getByText('credentialGrants.given.noMatch'));
  });

  it('زرّ الإزالة على الشريط يرسل المجموعة الجديدة بلا تأكيد', async () => {
    render(<CredentialGrantsSection agent="codex" />);

    fireEvent.click(screen.getByLabelText('credentialGrants.given.remove:Jamil'));
    await waitFor(() => assert.equal(setGrantees.mock.calls.length, 1));
    assert.deepEqual(setGrantees.mock.calls[0], ['codex', [3]]);
  });

  it('claude: الكتابة تُرشّح القائمة، والاختيار يرسل المجموعة مباشرة', async () => {
    render(<CredentialGrantsSection agent="claude" />);

    const box = screen.getByRole('combobox');
    fireEvent.change(box, { target: { value: 'jal' } });
    const options = screen.getAllByRole('option');
    assert.equal(options.length, 1);
    assert.equal(options[0].textContent, 'jalal');

    fireEvent.mouseDown(options[0]);
    await waitFor(() => assert.equal(setGrantees.mock.calls.length, 1));
    assert.deepEqual(setGrantees.mock.calls[0], ['claude', [3]]);
  });

  it('claude: اعتماد Jamil قيد الاستخدام ⇒ التنبيه والمبدّل، والعودة لاعتمادي ترسل null', async () => {
    render(<CredentialGrantsSection agent="claude" />);

    assert.ok(screen.getByText('credentialGrants.received.inUse:Jamil'));
    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    assert.equal(radios.length, 2);
    assert.equal(radios[1].checked, true);

    fireEvent.click(radios[0]);
    await waitFor(() => assert.equal(selectGrant.mock.calls.length, 1));
    assert.deepEqual(selectGrant.mock.calls[0], ['claude', null]);
  });

  it('antigravity يعرض قسم المشاركة، وsakana لا يعرض شيئاً', () => {
    const { container } = render(<CredentialGrantsSection agent="sakana" />);
    assert.equal(container.textContent, '');
    cleanup();
    render(<CredentialGrantsSection agent="antigravity" />);
    assert.ok(screen.getByText('credentialGrants.given.title'));
  });
});

describe('the grantor mode beside the grantor (ADR-200 S9, brief §6)', () => {
  const withMode = (mode: 'subscription' | 'api_key' | null | undefined) => {
    const [grant] = overview.received;
    if (mode === undefined) delete grant.grantorLinkMode;
    else grant.grantorLinkMode = mode;
  };
  afterEach(() => withMode(undefined));

  it('warns that an API-key grantor bills by usage', () => {
    withMode('api_key');
    render(<CredentialGrantsSection agent="claude" />);
    assert.ok(screen.getByText('credentialGrants.grantorMode.api_key'));
    assert.equal(screen.queryByText('credentialGrants.grantorMode.subscription'), null);
  });

  it('shows «اشتراك» for a subscription grantor', () => {
    withMode('subscription');
    render(<CredentialGrantsSection agent="claude" />);
    assert.ok(screen.getByText('credentialGrants.grantorMode.subscription'));
  });

  it.each([null, undefined] as const)('shows no badge when the mode is %s', (mode) => {
    withMode(mode);
    render(<CredentialGrantsSection agent="claude" />);
    assert.equal(screen.queryByText(/credentialGrants\.grantorMode\./), null);
  });
});

describe('who uses my subscription (T-2159)', () => {
  it('lists each grantee with their session count under the grants I gave', () => {
    render(<CredentialGrantsSection agent="codex" />);
    assert.ok(screen.getByText('credentialGrants.usageLog.title'));
    const row = screen.getByRole('rowheader', { name: 'Jamil' }).closest('tr');
    assert.ok(row);
    assert.match(row!.textContent ?? '', /7/);
  });

  it('is absent when I gave no grant for this provider', () => {
    render(<CredentialGrantsSection agent="claude" />);
    assert.equal(screen.queryByText('credentialGrants.usageLog.title'), null);
  });
});

describe('ADR-248 Decision 10 — the consent text follows the server switch', () => {
  afterEach(() => { overview.claudeGrantOwnDir = false; });

  it('switch on: Claude says the member keeps their own settings, and Nassaj may refresh my sign-in', () => {
    overview.claudeGrantOwnDir = true;
    render(<CredentialGrantsSection agent="claude" />);
    assert.ok(screen.getByText('credentialGrants.given.ownDirNote'));
    assert.ok(screen.getByText('credentialGrants.received.inUseOwnDir:Jamil'));
    assert.equal(screen.queryByText('credentialGrants.received.inUse:Jamil'), null);
  });

  it('switch off: the historical text, no note', () => {
    render(<CredentialGrantsSection agent="claude" />);
    assert.equal(screen.queryByText('credentialGrants.given.ownDirNote'), null);
    assert.ok(screen.getByText('credentialGrants.received.inUse:Jamil'));
  });

  it('another provider never shows the Claude note', () => {
    overview.claudeGrantOwnDir = true;
    render(<CredentialGrantsSection agent="codex" />);
    assert.equal(screen.queryByText('credentialGrants.given.ownDirNote'), null);
  });
});

const quotaApi = vi.hoisted(() => ({
  claudeUsageOptions: vi.fn(),
  providerQuotaOptions: vi.fn(),
}));
vi.mock('../../../../../../../utils/api', () => ({ api: { providers: quotaApi } }));

describe('quota beside each received grant (T-2225)', () => {
  const original = overview.received;
  afterEach(() => {
    overview.received = original;
    quotaApi.claudeUsageOptions.mockReset();
    quotaApi.providerQuotaOptions.mockReset();
  });

  it('matches Claude owners, ignoring personal usage and preserving stale zero', async () => {
    overview.received = [...original, { ...original[0], ownerUserId: 3, ownerUsername: 'jalal', inUse: false }];
    const usage = (weekly: number) => ({ weeklyAllModels: { utilization: weekly }, session: { utilization: 0 } });
    quotaApi.claudeUsageOptions.mockResolvedValue(Response.json({ options: [
      { source: { kind: 'own' }, availability: 'fresh', usage: usage(99) },
      { source: { kind: 'grant', ownerUserId: 3 }, availability: 'stale', usage: usage(42) },
      { source: { kind: 'grant', ownerUserId: 2 }, availability: 'fresh', usage: usage(18) },
    ] }));
    render(<CredentialGrantsSection agent="claude" />);
    const text = await screen.findByText('W 42% - C 0%');
    assert.equal(text.getAttribute('dir'), 'ltr');
    assert.match(text.closest('label')!.textContent!, /jalal.*credentialGrants.switcher.stale/);
    assert.match(screen.getByText('W 18% - C 0%').closest('label')!.textContent!, /Jamil/);
    assert.equal(selectGrant.mock.calls.length, 0);
  });

  it('drops the previous provider’s numbers when the next request fails', async () => {
    overview.received = [...original, { ...original[0], provider: 'codex' }];
    quotaApi.claudeUsageOptions.mockResolvedValue(Response.json({ options: [
      { source: { kind: 'grant', ownerUserId: 2 }, availability: 'fresh', usage: { session: { utilization: 9 } } },
    ] }));
    quotaApi.providerQuotaOptions.mockRejectedValue(new Error('offline'));
    const { rerender } = render(<CredentialGrantsSection agent="claude" />);
    await screen.findByText('W — - C 9%');
    rerender(<CredentialGrantsSection agent="codex" />);
    assert.ok(screen.getByText('W — - C —'));
    assert.equal(screen.queryByText('W — - C 9%'), null);
  });

  it('Codex matches windows by duration and keeps unavailable grants selectable', async () => {
    const provider = 'codex';
    overview.received = [
      { ...original[0], provider },
      { ...original[0], provider, ownerUserId: 3, ownerUsername: 'jalal', inUse: false },
    ];
    quotaApi.providerQuotaOptions.mockResolvedValue(Response.json({ options: [
      { ownerUserId: 3, windows: [{ windowSeconds: 604800, usedPercent: 38 }, { windowSeconds: 18000, usedPercent: 12 }] },
    ] }));
    render(<CredentialGrantsSection agent={provider} />);
    const label = (await screen.findByText('W 38% - C 12%')).closest('label')!;
    assert.match(label.textContent!, /jalal/);
    assert.match(screen.getByText('W — - C —').closest('label')!.textContent!, /Jamil/);
    fireEvent.click(label);
    assert.deepEqual(selectGrant.mock.calls[0], [provider, 3]);
  });
});
