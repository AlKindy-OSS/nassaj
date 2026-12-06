/**
 * ModelRedactionWarningBadge.test.tsx (T-1801 M5, ADR-236): the session header
 * warning. The warning codes come from `shared/model-redaction-coverage.ts`
 * (one rule for the server audit and the header); the badge shows them.
 *
 * RUNNER: vitest (jsdom).
 */
// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  coverageFor,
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

const { sessionWarning } = vi.hoisted(() => ({ sessionWarning: vi.fn() }));
vi.mock('../../../../utils/api', () => ({
  api: { modelRedaction: { sessionWarning } },
}));

import ModelRedactionWarningBadge from './ModelRedactionWarningBadge';

const healthy: RedactionStatusInput = { enabled: true, provisioned: true, stale: false, macOk: true };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('coverage and warning rule (per harness and state)', () => {
  const hookOk = { claudeHookState: 'ok' };

  it('maps every harness to its level; Codex and unknown ones are not enforced (before M7)', () => {
    for (const id of ['opencode', 'glm', 'kimi', 'qwen', 'dsh']) expect(coverageFor(id)).toBe('enforced');
    expect(coverageFor('codex')).toBe('unenforced');
    expect(coverageFor('antigravity')).toBe('unenforced');
    expect(coverageFor('some-new-body')).toBe('unenforced');
    expect(coverageFor(undefined)).toBe('unenforced');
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

  it('qa H2: an unverified Codex/agy CLI version adds harness_unverified to a shipped hook (a warning only)', () => {
    expect(sessionWarnings(healthy, 'codex', { nativeHookShipped: true, nativeUnverified: true }))
      .toEqual(['harness_best_effort', 'harness_unverified']);
    expect(sessionWarnings(healthy, 'antigravity', { nativeHookShipped: false, nativeUnverified: true })).toEqual(['harness_unenforced']);
    expect(sessionWarnings(healthy, 'dsh', { nativeUnverified: true })).toEqual([]);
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

  it('adds the unverified Claude version only for a Claude session', () => {
    expect(sessionWarnings(healthy, 'claude', { ...hookOk, claudeUnverified: true })).toEqual(['claude_unverified']);
    expect(sessionWarnings(healthy, 'codex', { claudeUnverified: true })).toEqual(['harness_unenforced']);
  });

  it('says nothing when the owner turned the switch OFF (an owner decision, not a fault)', () => {
    expect(sessionWarnings({ ...healthy, enabled: false, provisioned: false }, 'codex')).toEqual([]);
    expect(sessionWarnings({ ...healthy, enabled: false }, 'claude', { claudeHookState: 'drift' })).toEqual([]);
  });
});

describe('<ModelRedactionWarningBadge />', () => {
  beforeEach(() => {
    sessionWarning.mockReset();
  });
  afterEach(() => cleanup());

  it('renders nothing when the server reports no warning', async () => {
    sessionWarning.mockResolvedValue(json(200, { warnings: [] }));
    const { container } = render(<ModelRedactionWarningBadge provider="claude" sessionId="s-1" />);
    await waitFor(() => expect(sessionWarning).toHaveBeenCalledWith('claude', 's-1'));
    expect(container.querySelector('[data-testid="model-redaction-warning"]')).toBeNull();
  });

  it('renders no badge and asks nothing without a session', () => {
    const { container } = render(<ModelRedactionWarningBadge provider="claude" sessionId={undefined} />);
    expect(sessionWarning).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="model-redaction-warning"]')).toBeNull();
  });

  it('keeps the polite live region mounted before any warning arrives (T6)', async () => {
    sessionWarning.mockResolvedValue(json(200, { warnings: [] }));
    const { container } = render(<ModelRedactionWarningBadge provider="claude" sessionId="s-1" />);
    const region = container.querySelector('[role="status"]');
    expect(region?.getAttribute('aria-live')).toBe('polite');
    await waitFor(() => expect(sessionWarning).toHaveBeenCalled());
  });

  it('asks again when the turn ends (I3)', async () => {
    sessionWarning.mockResolvedValue(json(200, { warnings: [] }));
    const view = render(<ModelRedactionWarningBadge provider="claude" sessionId="s-5" running />);
    await waitFor(() => expect(sessionWarning.mock.calls.length).toBe(1));
    sessionWarning.mockResolvedValue(json(200, { warnings: ['claude_unverified'] }));
    view.rerender(<ModelRedactionWarningBadge provider="claude" sessionId="s-5" running={false} />);
    await screen.findByTestId('model-redaction-warning');
    expect(sessionWarning.mock.calls.length).toBe(2);
  });

  it('asks again on its poll interval (switch or list changes, I3)', async () => {
    sessionWarning.mockResolvedValue(json(200, { warnings: [] }));
    render(<ModelRedactionWarningBadge provider="claude" sessionId="s-6" pollMs={30} />);
    await waitFor(() => expect(sessionWarning.mock.calls.length).toBeGreaterThanOrEqual(3));
  });

  it('shows a labelled status badge with each reason in its details', async () => {
    sessionWarning.mockResolvedValue(json(200, { warnings: ['harness_unenforced', 'stale'] }));
    render(<ModelRedactionWarningBadge provider="codex" sessionId="s-2" />);
    const badge = await screen.findByTestId('model-redaction-warning');
    expect(badge.closest('[role="status"]')?.getAttribute('aria-live')).toBe('polite');
    expect(badge.textContent).toContain('modelRedactionWarning.short');
    expect(badge.textContent).toContain('modelRedactionWarning.reasons.harness_unenforced');
    expect(badge.textContent).toContain('modelRedactionWarning.reasons.stale');
  });

  it('ignores codes it does not know', async () => {
    sessionWarning.mockResolvedValue(json(200, { warnings: ['<script>'] }));
    const { container } = render(<ModelRedactionWarningBadge provider="claude" sessionId="s-3" />);
    await waitFor(() => expect(sessionWarning.mock.calls.length).toBe(1));
    expect(container.querySelector('[data-testid="model-redaction-warning"]')).toBeNull();
  });

  it('shows nothing when the request fails', async () => {
    let settled = false;
    sessionWarning.mockImplementation(async () => {
      settled = true;
      throw new Error('offline');
    });
    const { container } = render(<ModelRedactionWarningBadge provider="claude" sessionId="s-4" />);
    await waitFor(() => expect(settled).toBe(true));
    expect(container.querySelector('[data-testid="model-redaction-warning"]')).toBeNull();
  });

  it('T-2128 item 3: an agy session with no redaction warning still shows its guard gap', async () => {
    sessionWarning.mockResolvedValue(json(200, { warnings: [], guardGaps: ['agy_unjudged_tools'] }));
    render(<ModelRedactionWarningBadge provider="antigravity" sessionId="s-7" />);
    const badge = await screen.findByTestId('model-redaction-warning');
    expect(badge.textContent).toContain('modelRedactionWarning.guardGaps.short');
    expect(badge.textContent).toContain('modelRedactionWarning.guardGaps.title');
    expect(badge.textContent).toContain('modelRedactionWarning.guardGaps.reasons.agy_unjudged_tools');
    expect(badge.textContent).not.toContain('modelRedactionWarning.title');
  });

  it('T-2128 item 3: a Codex session shows both its redaction reasons and its guard gap', async () => {
    sessionWarning.mockResolvedValue(json(200, { warnings: ['harness_unenforced'], guardGaps: ['codex_write_stdin', '<x>'] }));
    render(<ModelRedactionWarningBadge provider="codex" sessionId="s-8" />);
    const badge = await screen.findByTestId('model-redaction-warning');
    expect(badge.textContent).toContain('modelRedactionWarning.short');
    expect(badge.textContent).toContain('modelRedactionWarning.reasons.harness_unenforced');
    expect(badge.textContent).toContain('modelRedactionWarning.guardGaps.reasons.codex_write_stdin');
    expect(badge.textContent).not.toContain('<x>');
  });

  it('T-2128 item 3: Arabic and English text for each guard gap names the tools', () => {
    for (const tree of [enCommon, arCommon]) {
      const block = (tree as Record<string, any>).modelRedactionWarning.guardGaps;
      expect(typeof block.short).toBe('string');
      expect(typeof block.title).toBe('string');
      expect(block.reasons.agy_unjudged_tools).toMatch(/run_workflow.*swarm/u);
      expect(block.reasons.codex_write_stdin).toMatch(/write_stdin/u);
    }
  });

  it('fleet lag: the incomplete-guards reason lists the missing guards; bad names are dropped', async () => {
    sessionWarning.mockResolvedValue(json(200, {
      warnings: [], guardGaps: ['codex_write_stdin', 'codex_core_guards_incomplete'],
      missingGuards: ['key-path-guard', 'harness-catalog-guard', '<img src=x>'],
    }));
    render(<ModelRedactionWarningBadge provider="codex" sessionId="s-9" />);
    const badge = await screen.findByTestId('model-redaction-warning');
    expect(badge.textContent).toContain('modelRedactionWarning.guardGaps.reasons.codex_core_guards_incomplete');
    expect(badge.textContent).toContain('key-path-guard, harness-catalog-guard');
    expect(badge.textContent).not.toContain('<img');
  });

  it('fleet lag: Arabic and English text tell the operator to update nassaj-core and carry the guard list', () => {
    for (const tree of [enCommon, arCommon]) {
      const reason = (tree as Record<string, any>).modelRedactionWarning.guardGaps.reasons.codex_core_guards_incomplete;
      expect(reason).toMatch(/nassaj-core/u);
      expect(reason).toContain('{{guards}}');
    }
  });

  it('has Arabic and English text for every reason', () => {
    const reasons = ['claude_hook_inactive', 'harness_unenforced', 'unprovisioned', 'stale', 'integrity', 'claude_unverified'];
    for (const tree of [enCommon, arCommon]) {
      const block = (tree as Record<string, any>).modelRedactionWarning;
      expect(typeof block.short).toBe('string');
      expect(typeof block.title).toBe('string');
      for (const reason of reasons) expect(typeof block.reasons[reason]).toBe('string');
    }
  });
});
