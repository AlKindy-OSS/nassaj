/**
 * ModelRedactionWarningBadge.test.tsx (T-1801 M5, ADR-236; T-2189 U15): the session header
 * warning. The codes and tiers come from `shared/model-redaction-coverage.ts` (one rule for the
 * server and the header). A fault is a warning-colour icon; degraded, unknown and limit are a
 * quiet dot; ok renders nothing.
 *
 * RUNNER: vitest (jsdom).
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  coverageFor,
  tierOf,
  sessionWarnings,
  type RedactionStatusInput,
} from '../../../../../shared/model-redaction-coverage';
import enCommon from '../../../../i18n/locales/en/common.json';
import arCommon from '../../../../i18n/locales/ar/common.json';

const { t } = vi.hoisted(() => ({
  t: (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t, i18n: { language: 'ar' } }),
}));

const { sessionWarning, openSettings } = vi.hoisted(() => ({ sessionWarning: vi.fn(), openSettings: vi.fn() }));
vi.mock('../../../../utils/api', () => ({
  api: { modelRedaction: { sessionWarning } },
}));
vi.mock('../../../../contexts/PaletteOpsContext', () => ({
  usePaletteOps: () => ({ openSettings, openFile: vi.fn(), refreshProjects: vi.fn() }),
}));

import ModelRedactionWarningBadge from './ModelRedactionWarningBadge';

const healthy: RedactionStatusInput = { enabled: true, provisioned: true, stale: false, macOk: true };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('coverage and warning rule (per harness and state)', () => {
  const hookOk = { claudeHookState: 'ok' };

  it('maps every harness to its level; Codex and unknown ones are not enforced (before M7)', () => {
    for (const id of ['opencode', 'glm', 'dsh']) expect(coverageFor(id)).toBe('enforced');
    expect(coverageFor('codex')).toBe('unenforced');
    expect(coverageFor('antigravity')).toBe('unenforced');
    expect(coverageFor('some-new-body')).toBe('unenforced');
    expect(coverageFor(undefined)).toBe('unenforced');
  });

  it.each(['kimi', 'qwen'])('does not claim standalone protection for retired %s', (id) => {
    expect(coverageFor(id, hookOk)).toBe('unenforced');
    expect(sessionWarnings(healthy, id, hookOk)).toEqual(['harness_unenforced']);
  });

  it.each(['not_installed', 'drift', 'unknown', undefined])(
    'derives Claude from the hook state: %s is not enforced', (state) => {
      expect(coverageFor('claude', { claudeHookState: state })).toBe('unenforced');
    },
  );

  it('Claude is enforced only with the hook ok', () => {
    expect(coverageFor('claude', hookOk)).toBe('enforced');
  });

  it('is silent for an enforced harness on a healthy node', () => {
    expect(sessionWarnings(healthy, 'claude', hookOk)).toEqual([]);
    expect(sessionWarnings(healthy, 'opencode')).toEqual([]);
    expect(sessionWarnings(healthy, 'dsh')).toEqual([]);
  });

  it.each(['not_installed', 'drift', 'unknown'])('warns claude_hook_inactive for hook state %s', (state) => {
    expect(sessionWarnings(healthy, 'claude', { claudeHookState: state })).toEqual(['claude_hook_inactive']);
  });

  it('the Claude hook state does not touch other harnesses', () => {
    expect(sessionWarnings(healthy, 'dsh', { claudeHookState: 'drift' })).toEqual([]);
  });

  it('M7: Codex and agy are best-effort only while the node\'s nassaj-core ships their hook', () => {
    expect(coverageFor('codex', { nativeHookShipped: true })).toBe('best_effort');
    expect(coverageFor('antigravity', { nativeHookShipped: true })).toBe('best_effort');
    expect(coverageFor('codex', { nativeHookShipped: false })).toBe('unenforced');
    expect(coverageFor('dsh', { nativeHookShipped: false })).toBe('enforced');
    expect(sessionWarnings(healthy, 'codex', { nativeHookShipped: true })).toEqual(['harness_best_effort']);
    expect(sessionWarnings(healthy, 'antigravity', { nativeHookShipped: true })).toEqual(['harness_best_effort']);
  });

  it('owner 2026-12-12: a harness version never adds a warning, and old version codes are not known', () => {
    const legacy = { nativeUnverified: true, claudeUnverified: true } as Record<string, unknown>;
    expect(sessionWarnings(healthy, 'codex', { nativeHookShipped: true, ...legacy })).toEqual(['harness_best_effort']);
    expect(sessionWarnings(healthy, 'antigravity', { nativeHookShipped: true, ...legacy })).toEqual(['harness_best_effort']);
    expect(sessionWarnings(healthy, 'claude', { ...hookOk, ...legacy })).toEqual([]);
    expect(tierOf(['claude_unverified', 'harness_unverified'])).toBe('unknown');
  });

  it('warns for unenforced harnesses (Codex, agy) while the switch is ON', () => {
    expect(sessionWarnings(healthy, 'codex')).toEqual(['harness_unenforced']);
    expect(sessionWarnings(healthy, 'antigravity')).toEqual(['harness_unenforced']);
  });

  it('warns for unprovisioned, stale and MAC failure, whatever the harness', () => {
    expect(sessionWarnings({ ...healthy, provisioned: false }, 'claude', hookOk)).toEqual(['unprovisioned']);
    expect(sessionWarnings({ ...healthy, stale: true }, 'opencode')).toEqual(['stale']);
    expect(sessionWarnings({ ...healthy, macOk: false }, 'claude', hookOk)).toEqual(['integrity']);
  });

  it('says nothing when the owner turned the switch OFF (an owner decision, not a fault)', () => {
    expect(sessionWarnings({ ...healthy, enabled: false, provisioned: false }, 'codex')).toEqual([]);
    expect(sessionWarnings({ ...healthy, enabled: false }, 'claude', { claudeHookState: 'drift' })).toEqual([]);
  });
});

const v2 = (node: string, extra: Record<string, unknown> = {}) =>
  ({ v: 2, node, nodeReasons: [], limits: [], canManage: false, warnings: [], ...extra });

async function shown(body: unknown, provider = 'claude', sessionId = 's-1') {
  sessionWarning.mockResolvedValue(json(200, body));
  const view = render(<ModelRedactionWarningBadge provider={provider} sessionId={sessionId} />);
  await waitFor(() => expect(sessionWarning).toHaveBeenCalled());
  return view;
}

const fault = () => screen.findByTestId('model-redaction-fault');
const dot = () => screen.findByTestId('model-redaction-dot');

describe('<ModelRedactionWarningBadge />', () => {
  beforeEach(() => {
    sessionWarning.mockReset();
    openSettings.mockReset();
  });
  afterEach(() => cleanup());

  it('renders nothing at all when protection is fine and the harness has no limit', async () => {
    const { container } = await shown(v2('ok'));
    await waitFor(() => expect(sessionWarning).toHaveBeenCalledWith('claude', 's-1'));
    expect(container.querySelector('[data-testid^="model-redaction-"]')).toBeNull();
  });

  it('renders no badge and asks nothing without a session', () => {
    const { container } = render(<ModelRedactionWarningBadge provider="claude" sessionId={undefined} />);
    expect(sessionWarning).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid^="model-redaction-"]')).toBeNull();
  });

  it('keeps the polite live region mounted before any warning arrives (T6)', async () => {
    const { container } = await shown(v2('ok'));
    expect(container.querySelector('[role="status"]')?.getAttribute('aria-live')).toBe('polite');
  });

  it('fault, member: a warning-colour icon; its sheet tells them to tell the owner, with no settings action', async () => {
    await shown(v2('fault', { nodeReasons: ['unprovisioned'], warnings: ['unprovisioned'] }));
    const icon = await fault();
    expect(icon.className).toContain('text-warning');
    expect(screen.queryByTestId('model-redaction-dot')).toBeNull();
    fireEvent.click(icon);
    const sheet = await screen.findByRole('dialog');
    expect(sheet.textContent).toContain('modelRedactionWarning.fault.title');
    expect(sheet.textContent).toContain('modelRedactionWarning.fault.body');
    expect(sheet.textContent).toContain('modelRedactionWarning.fault.member');
    expect(sheet.textContent).not.toContain('modelRedactionWarning.fault.ownerAction');
  });

  it('fault, owner: the sheet offers the fix in Settings', async () => {
    await shown(v2('fault', { nodeReasons: ['claude_hook_drift'], canManage: true }));
    fireEvent.click(await fault());
    fireEvent.click(await screen.findByText('modelRedactionWarning.fault.ownerAction'));
    expect(openSettings).toHaveBeenCalledWith('system');
  });

  it('the fault icon stays while the fault lasts (closing the sheet does not hide it)', async () => {
    await shown(v2('fault', { nodeReasons: ['integrity'] }));
    fireEvent.click(await fault());
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByTestId('model-redaction-fault')).toBeTruthy();
  });

  it.each([
    ['limit', v2('ok', { limits: ['harness_best_effort', 'codex_write_stdin'] }), 'modelRedactionWarning.limits.harness_best_effort'],
    ['degraded', v2('degraded', { nodeReasons: ['stale'] }), 'modelRedactionWarning.degraded.member'],
    ['unknown', v2('unknown', { nodeReasons: ['claude_hook_inactive'] }), 'modelRedactionWarning.unknown'],
  ])('%s: a neutral dot, never the warning colour, with a short explanation', async (_tier, body, text) => {
    await shown(body, 'codex');
    const button = await dot();
    expect(button.innerHTML).not.toContain('warning');
    expect(screen.queryByTestId('model-redaction-fault')).toBeNull();
    fireEvent.click(button);
    expect((await screen.findByRole('dialog')).textContent).toContain(text);
  });

  it('limit lines name what the harness cannot hide; static guard gaps read as one plain line', async () => {
    await shown(v2('ok', { limits: ['harness_unenforced', 'agy_unjudged_tools'] }), 'antigravity');
    fireEvent.click(await dot());
    const sheet = await screen.findByRole('dialog');
    expect(sheet.textContent).toContain('modelRedactionWarning.limits.harness_unenforced');
    expect(sheet.textContent).toContain('modelRedactionWarning.limits.guard_gap');
  });

  it('qa C1: a missing native hook never says hiding works; it tells the member to tell the owner', async () => {
    await shown(v2('degraded', { nodeReasons: ['native_hook_missing'], limits: ['harness_unenforced', 'codex_write_stdin'] }), 'codex');
    fireEvent.click(await dot());
    const sheet = await screen.findByRole('dialog');
    expect(sheet.textContent).toContain('modelRedactionWarning.nativeHookMissing.member');
    expect(sheet.textContent).not.toContain('modelRedactionWarning.degraded.member');
    expect(sheet.textContent).not.toContain('modelRedactionWarning.limits.harness_unenforced');
    expect(sheet.textContent).toContain('modelRedactionWarning.limits.guard_gap');
  });

  it('qa C1: the owner gets the native-hook line and the Settings link', async () => {
    await shown(v2('degraded', { nodeReasons: ['native_hook_missing', 'stale'], canManage: true }), 'antigravity');
    fireEvent.click(await dot());
    const sheet = await screen.findByRole('dialog');
    expect(sheet.textContent).toContain('modelRedactionWarning.nativeHookMissing.owner');
    expect(sheet.textContent).not.toMatch(/modelRedactionWarning\.degraded\.owner(?!Action)/u);
    fireEvent.click(screen.getByText('modelRedactionWarning.degraded.ownerAction'));
    expect(openSettings).toHaveBeenCalledWith('system');
  });

  it('qa I5: a status the server could not read says so (not "not checked yet")', async () => {
    await shown(v2('unknown', { nodeReasons: ['status_unreadable'] }));
    fireEvent.click(await dot());
    expect((await screen.findByRole('dialog')).textContent).toContain('modelRedactionWarning.unavailable');
  });

  it('qa I2: a body with no warnings array and no v is unknown', async () => {
    await shown({ hello: 'world' });
    fireEvent.click(await dot());
    expect((await screen.findByRole('dialog')).textContent).toContain('modelRedactionWarning.unavailable');
  });

  it('qa I1: a later error response keeps the last answer', async () => {
    sessionWarning.mockResolvedValueOnce(json(200, v2('fault', { nodeReasons: ['integrity'] })))
      .mockResolvedValue(json(500, { error: 'internal' }));
    render(<ModelRedactionWarningBadge provider="claude" sessionId="s-i1" pollMs={20} />);
    await fault();
    await waitFor(() => expect(sessionWarning.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(screen.getByTestId('model-redaction-fault')).toBeTruthy();
  });

  it('an unknown node value from the server reads as unknown, never as fine', async () => {
    await shown(v2('splendid'));
    fireEvent.click(await dot());
    expect((await screen.findByRole('dialog')).textContent).toContain('modelRedactionWarning.unknown');
  });

  it.each([
    [{ warnings: ['claude_hook_inactive'] }, 'fault'],
    [{ warnings: ['harness_unenforced', 'stale'], guardGaps: ['codex_write_stdin'] }, 'dot'],
    [{ warnings: ['harness_best_effort'], guardGaps: ['codex_write_stdin'] }, 'dot'],
    [{ warnings: ['<script>'] }, 'dot'],
  ])('an old server payload %j maps through the same tier rule (%s)', async (body, kind) => {
    await shown(body, 'codex');
    expect(await screen.findByTestId(`model-redaction-${kind}`)).toBeTruthy();
  });

  it('an old server with no warning and no gap shows nothing', async () => {
    const { container } = await shown({ warnings: [], guardGaps: [] });
    expect(container.querySelector('[data-testid^="model-redaction-"]')).toBeNull();
  });

  it('a failed first read is unknown (a quiet dot), not fine, and says it could not check', async () => {
    sessionWarning.mockRejectedValue(new Error('offline'));
    render(<ModelRedactionWarningBadge provider="claude" sessionId="s-4" />);
    fireEvent.click(await dot());
    expect((await screen.findByRole('dialog')).textContent).toContain('modelRedactionWarning.unavailable');
  });

  it('a failed later read keeps the last answer', async () => {
    sessionWarning.mockResolvedValueOnce(json(200, v2('fault', { nodeReasons: ['integrity'] })))
      .mockRejectedValue(new Error('offline'));
    render(<ModelRedactionWarningBadge provider="claude" sessionId="s-4" pollMs={20} />);
    await fault();
    await waitFor(() => expect(sessionWarning.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(screen.getByTestId('model-redaction-fault')).toBeTruthy();
  });

  it('asks again when the turn ends (I3)', async () => {
    sessionWarning.mockResolvedValue(json(200, v2('ok')));
    const view = render(<ModelRedactionWarningBadge provider="claude" sessionId="s-5" running />);
    await waitFor(() => expect(sessionWarning.mock.calls.length).toBe(1));
    sessionWarning.mockResolvedValue(json(200, v2('fault', { nodeReasons: ['unprovisioned'] })));
    view.rerender(<ModelRedactionWarningBadge provider="claude" sessionId="s-5" running={false} />);
    await fault();
    expect(sessionWarning.mock.calls.length).toBe(2);
  });

  it('asks again on its poll interval (switch or list changes, I3)', async () => {
    sessionWarning.mockResolvedValue(json(200, v2('ok')));
    render(<ModelRedactionWarningBadge provider="claude" sessionId="s-6" pollMs={30} />);
    await waitFor(() => expect(sessionWarning.mock.calls.length).toBeGreaterThanOrEqual(3));
  });

  it('has Arabic and English text for every tier and limit, and no leftover pill text', () => {
    for (const tree of [enCommon, arCommon]) {
      const block = (tree as Record<string, any>).modelRedactionWarning;
      for (const key of ['title', 'body', 'member', 'ownerAction']) expect(typeof block.fault[key]).toBe('string');
      for (const key of ['member', 'owner', 'ownerAction']) expect(typeof block.degraded[key]).toBe('string');
      expect(typeof block.unknown).toBe('string');
      expect(typeof block.unavailable).toBe('string');
      for (const key of ['member', 'owner']) expect(typeof block.nativeHookMissing[key]).toBe('string');
      expect(typeof block.dotLabel).toBe('string');
      for (const key of ['harness_best_effort', 'harness_unenforced', 'guard_gap']) expect(typeof block.limits[key]).toBe('string');
      expect(block.short).toBeUndefined();
      expect(block.reasons).toBeUndefined();
      expect(block.guardGaps).toBeUndefined();
    }
    const ar = (arCommon as Record<string, any>).modelRedactionWarning;
    expect(ar.fault.title).toBe('إخفاء الأسرار متوقّف على هذا الخادم');
    expect(ar.fault.member).toBe('أبلغ مالك الخادم، ولا تلصق كلمات مرور أو مفاتيح حتى يُصلَح.');
    expect(JSON.stringify(ar)).not.toContain('خطّاف');
    expect(ar.unavailable).toBe('تعذّر التحقّق من إخفاء الأسرار الآن.');
    expect(ar.nativeHookMissing.member).toBe('هذا الوكيل لا يُخفي الأسرار الآن على هذا الخادم. أبلغ مالك الخادم.');
  });
});
