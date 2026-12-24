/**
 * vendorNamedCredentials.test.tsx — T-2260: Kimi, GLM and DeepSeek have no agent page, so a
 * member manages their extra keys in the Vendors tab, one list per vendor (ADR-273 P2).
 *
 * RUNNER: vitest (jsdom), Arabic bundle.
 */
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  credentials: { overview: vi.fn(), create: vi.fn(), setSecret: vi.fn(), setDefault: vi.fn(), respond: vi.fn(), remove: vi.fn() },
}));
vi.mock('../../../../../utils/api', () => ({ api }));
vi.mock('../../../../auth/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, role: 'user', username: 'nader' } }) }));

import VendorNamedCredentials from './VendorNamedCredentials';
import { ar, renderAr } from './vendorUiTestKit';

const UNITS = ['kimi', 'glm', 'deepseek'];
const item = (unit: string, over: Record<string, unknown>) => ({
  id: `p1-${unit}`, unit, requirementUnit: unit, kind: 'api_key', isPrimary: true, seq: 1, label: `${unit} 1`,
  labelSource: 'fallback', displayName: null, linked: true, inUse: false, createdAt: '', grantees: [], ...over,
});
const overview = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  own: [item('claude', { label: 'Claude 1' }), ...UNITS.map((unit) => item(unit, { inUse: unit !== 'glm' }))],
  shared: [item('glm', {
    id: 'cbbbbbbbbbbbbbbbbbbbb', isPrimary: false, label: 'مفتاح الفريق', labelSource: 'name', inUse: true,
    owner: { userId: 3, username: 'jalal' }, declined: false,
  })],
  members: [{ id: 3, username: 'jalal' }],
  defaults: Object.fromEntries(UNITS.map((unit) => [unit, { lost: false, reason: null }])),
  creatable: UNITS.map((unit) => ({ unit, requirementUnit: unit, kinds: ['api_key'], available: true })),
  ...over,
});
const ok = (data: unknown) => Response.json({ success: true, data });
const mount = async (answer: () => Promise<Response>) => {
  api.credentials.overview.mockImplementation(answer);
  const view = renderAr(<VendorNamedCredentials />);
  await act(async () => {});
  return view;
};
const vendor = (name: string) => within(screen.getByRole('region', { name }));
const add = ar('credentialGrants.named.add');

beforeEach(() => { for (const call of Object.values(api.credentials)) call.mockReset(); });
afterEach(cleanup);

describe('extra vendor keys', () => {
  it('nothing while the feature is off, unknown, or the server is older', async () => {
    const off = { enabled: false, own: [], shared: [], members: [], defaults: {}, creatable: [] };
    for (const answer of [async () => ok(off), async () => new Response('', { status: 404 }), () => new Promise<Response>(() => {})]) {
      const { container, unmount } = await mount(answer);
      expect(container.innerHTML).toBe('');
      unmount();
    }
  });

  it('a failed first read offers a retry', async () => {
    await mount(async () => new Response('', { status: 503 }));
    expect(screen.getByRole('alert').textContent).toBe(ar('credentialGrants.named.loadFailed'));
    api.credentials.overview.mockImplementation(async () => ok(overview()));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: ar('readFailure.retry') })); });
    expect(vendor('Moonshot').getAllByRole('radio')).toHaveLength(1);
  });

  it('feature off with keys saved earlier: only those without an agent page, named by company', async () => {
    const removable = [{ id: 'c1', unit: 'glm', label: 'قديم' }, { id: 'c2', unit: 'codex', label: 'Codex 2' }];
    await mount(async () => ok({ enabled: false, own: [], shared: [], members: [], defaults: {}, creatable: [], removable }));
    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual([expect.stringMatching(/قديم.*Z\.AI/)]);
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('one list per vendor, each with its own keys only, closed to begin with', async () => {
    await mount(async () => ok(overview()));
    expect(screen.getAllByRole('region').map((region) => within(region).getByRole('heading').textContent))
      .toEqual(['Moonshot', 'Z.AI', 'DeepSeek']);
    expect(vendor('Moonshot').getAllByRole('radio')).toHaveLength(1);
    expect(vendor('Z.AI').getAllByRole('radio')).toHaveLength(2);
    expect(screen.queryByText('Claude 1')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('a shared key says it serves delegated tasks, not stored conversations', async () => {
    await mount(async () => ok(overview()));
    expect(vendor('Z.AI').getByText(ar('credentialGrants.named.vendorInUse', { owner: 'jalal' }))).toBeTruthy();
  });

  it('adds to the right vendor, and a refusal stays beside that vendor’s form', async () => {
    await mount(async () => ok(overview()));
    api.credentials.create.mockResolvedValue(Response.json({ error: { code: 'CREDENTIAL_NAME_TAKEN' } }, { status: 409 }));
    fireEvent.click(vendor('Moonshot').getByRole('button', { name: add }));
    fireEvent.click(vendor('DeepSeek').getByRole('button', { name: add }));
    const form = within(vendor('DeepSeek').getByRole('form', { name: add }));
    fireEvent.change(form.getByLabelText(ar('credentialGrants.named.keyLabel')), { target: { value: 'sk-1' } });
    fireEvent.click(form.getByRole('button', { name: ar('credentialGrants.named.save') }));
    expect(await form.findByRole('alert')).toBeTruthy();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(api.credentials.create).toHaveBeenCalledWith({ unit: 'deepseek', displayName: '' });
  });

  it('chooses the default of one vendor alone', async () => {
    await mount(async () => ok(overview()));
    api.credentials.setDefault.mockResolvedValue(ok(overview()));
    await act(async () => { fireEvent.click(vendor('Z.AI').getByRole('radio', { name: 'glm 1' })); });
    expect(api.credentials.setDefault).toHaveBeenCalledWith('glm', 'p1-glm');
  });
});
