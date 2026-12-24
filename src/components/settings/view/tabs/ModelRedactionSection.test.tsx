/**
 * ModelRedactionSection.test.tsx (T-1801 M5, ADR-236 decision 2): the owner
 * switch «إخفاء الأسرار عن نماذج الذكاء». Owner only, default ON, a confirmation
 * before turning it OFF, and the R1 warnings (unprovisioned, stale, MAC) shown.
 * T-2189 (ADR-236 U15): owner lines with a fix step for the degraded reasons, and a plain
 * per-harness coverage explanation (limits live here, never as a header badge).
 *
 * RUNNER: vitest (jsdom).
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import arSettings from '../../../../i18n/locales/ar/settings.json';
import enSettings from '../../../../i18n/locales/en/settings.json';

const { t } = vi.hoisted(() => ({
  t: (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t, i18n: { language: 'en' } }),
}));

const { getRedaction, updateRedaction, role } = vi.hoisted(() => ({
  getRedaction: vi.fn(),
  updateRedaction: vi.fn(),
  role: { current: 'owner' as string },
}));
vi.mock('../../../../utils/api', () => ({
  api: { modelRedaction: { get: getRedaction, update: updateRedaction } },
}));
vi.mock('../../../auth', () => ({
  useAuth: () => ({ user: { id: 1, role: role.current } }),
}));

import ModelRedactionSection from './ModelRedactionSection';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const status = {
  provisioned: true, stale: false, macOk: true, enabled: true, updatedAt: '2026-12-04T10:00:00.000Z',
  count: 12, generation: 3, substringIndexBuilt: true, substringDropped: 0, lastError: null,
};
const view = (overrides: Record<string, unknown> = {}, statusOverrides: Record<string, unknown> = {}) => ({
  enabled: true, switchMacOk: true, updatedAt: null,
  status: { ...status, ...statusOverrides },
  events: { windowHours: 24, withheld: 2, deadline: 1, redacted: 5, writeDenied: 4, lastAt: null, readable: true },
  claudeHook: { state: 'ok', problems: [], checkedAt: '2026-12-04T10:00:00.000Z' },
  coverage: [
    { harness: 'claude', level: 'enforced' },
    { harness: 'codex', level: 'best_effort' },
    { harness: 'antigravity', level: 'best_effort' },
  ],
  gaps: ['claude_failed_bash', 'mcp_errors'],
  missingGuards: [],
  ...overrides,
});

beforeEach(() => {
  role.current = 'owner';
  getRedaction.mockReset();
  updateRedaction.mockReset();
});
afterEach(() => cleanup());

async function renderLoaded(body: unknown = view()) {
  getRedaction.mockResolvedValue(json(200, body));
  render(<ModelRedactionSection />);
  return screen.findByRole('switch');
}

describe('<ModelRedactionSection />', () => {
  it('is hidden from a non-owner and never calls the owner API', () => {
    role.current = 'admin';
    const { container } = render(<ModelRedactionSection />);
    expect(container.firstChild).toBeNull();
    expect(getRedaction).not.toHaveBeenCalled();
  });

  it('shows the owner the switch ON with the last refresh and the 24 h counts', async () => {
    const toggle = await renderLoaded();
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.getAttribute('aria-label')).toBe('modelRedaction.switchLabel');
    expect(screen.getByText(/modelRedaction\.lastRefresh/)).toBeTruthy();
    expect(screen.getByText(/modelRedaction\.events\.withheld \{"count":2\}/)).toBeTruthy();
    expect(screen.getByText(/modelRedaction\.events\.deadline \{"count":1\}/)).toBeTruthy();
    expect(screen.getByText(/modelRedaction\.events\.writeDenied \{"count":4\}/)).toBeTruthy();
    expect(screen.getAllByText('modelRedaction.coverage.levels.best_effort')).toHaveLength(2);
    expect(screen.getByText('modelRedaction.claudeHook.states.ok')).toBeTruthy();
    expect(screen.getByText('modelRedaction.gaps.claude_failed_bash')).toBeTruthy();
  });

  it.each([
    [{ enabled: false }, {}, 'off'],
    [{ enabled: false, switchMacOk: false }, {}, 'uncertain'],
    [{ switchMacOk: false }, {}, 'uncertain'],
    [{}, { provisioned: false }, 'uncertain'],
    [{}, { stale: true }, 'uncertain'],
    [{}, { macOk: false }, 'uncertain'],
    [{}, { enabled: false }, 'uncertain'],
  ] as const)('does not promise protection with %j / %j', async (overrides, statusOverrides, state) => {
    await renderLoaded(view(overrides, statusOverrides));
    expect(screen.getAllByText(`modelRedaction.coverage.levels.${state}`)).toHaveLength(3);
    expect(screen.getAllByText(`modelRedaction.coverage.explain.${state}`)).toHaveLength(3);
    expect(screen.queryByText(/coverage\.(levels|explain)\.(enforced|best_effort)/)).toBeNull();
    expect(screen.queryByText(/warnings\.nativeHook/)).toBeNull();
    expect(screen.getByText('modelRedaction.gaps.mcp_errors')).toBeTruthy();
    expect(screen.getByText('modelRedaction.coverage.guardGaps.codex_write_stdin')).toBeTruthy();
  });

  it('asks for confirmation before turning OFF; Cancel keeps it ON', async () => {
    const toggle = await renderLoaded();
    fireEvent.click(toggle);
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
    expect(updateRedaction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('modelRedaction.confirmOff.cancel'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(updateRedaction).not.toHaveBeenCalled();
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  });

  it('turns OFF only after confirmation and shows the server answer', async () => {
    const toggle = await renderLoaded();
    updateRedaction.mockResolvedValue(json(200, view({ enabled: false }, { enabled: false })));
    fireEvent.click(toggle);
    fireEvent.click(await screen.findByText('modelRedaction.confirmOff.confirm'));
    await waitFor(() => expect(updateRedaction).toHaveBeenCalledWith({ enabled: false }));
    await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false'));
    expect(screen.getByText('modelRedaction.offNotice')).toBeTruthy();
  });

  it('turns back ON without a confirmation', async () => {
    const toggle = await renderLoaded(view({ enabled: false }, { enabled: false }));
    updateRedaction.mockResolvedValue(json(200, view()));
    fireEvent.click(toggle);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(updateRedaction).toHaveBeenCalledWith({ enabled: true }));
  });

  it('shows a refused change as an alert and keeps the state', async () => {
    const toggle = await renderLoaded(view({ enabled: false }, { enabled: false }));
    updateRedaction.mockResolvedValue(json(403, { error: { code: 'MODEL_REDACTION_FORBIDDEN' } }));
    fireEvent.click(toggle);
    expect((await screen.findByRole('alert')).textContent).toContain('modelRedaction.errors.forbidden');
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
  });

  it.each([
    [{}, { provisioned: false }, 'modelRedaction.warnings.unprovisioned'],
    [{}, { stale: true }, 'modelRedaction.warnings.stale'],
    [{}, { macOk: false }, 'modelRedaction.warnings.integrity'],
    [{ switchMacOk: false }, {}, 'modelRedaction.warnings.switchMac'],
    [{ events: { windowHours: 24, withheld: 0, deadline: 0, redacted: 0, writeDenied: 0, lastAt: null,
      readable: false } }, {}, 'modelRedaction.warnings.eventsUnreadable'],
    [{ claudeHook: { state: 'not_installed', problems: [], checkedAt: '' } }, {}, 'modelRedaction.warnings.claudeHook.not_installed'],
    [{ claudeHook: { state: 'drift', problems: ['bundle_mismatch'], checkedAt: '' } }, {}, 'modelRedaction.warnings.claudeHook.drift'],
    [{ claudeHook: { state: 'unknown', problems: [], checkedAt: '' } }, {}, 'modelRedaction.warnings.claudeHook.unknown'],
    [{ claudeHook: { state: 'weird', problems: [], checkedAt: '' } }, {}, 'modelRedaction.warnings.claudeHook.unknown'],
  ])('renders the warning for %j / %j', async (overrides, statusOverrides, text) => {
    await renderLoaded(view(overrides, statusOverrides));
    expect(screen.getByText(text)).toBeTruthy();
  });

  it('T-2189: a missing Codex / agy hook and lagging core guards are owner lines with a fix step', async () => {
    await renderLoaded(view({
      coverage: [{ harness: 'codex', level: 'unenforced' }, { harness: 'antigravity', level: 'unenforced' }],
      missingGuards: ['key-path-guard'],
    }));
    expect(screen.getByText('modelRedaction.warnings.nativeHook {"harnesses":"Codex, Antigravity"}')).toBeTruthy();
    expect(screen.getByText('modelRedaction.warnings.coreGuards {"guards":"key-path-guard"}')).toBeTruthy();
  });

  it('T-2189: explains in plain words what each agent protects, with its unchecked tools', async () => {
    await renderLoaded();
    expect(screen.getByText('modelRedaction.coverage.explain.enforced')).toBeTruthy();
    expect(screen.getAllByText('modelRedaction.coverage.explain.best_effort')).toHaveLength(2);
    expect(screen.getByText('modelRedaction.coverage.guardGaps.codex_write_stdin')).toBeTruthy();
    expect(screen.getByText('modelRedaction.coverage.guardGaps.agy_unjudged_tools')).toBeTruthy();
  });

  it('T-2189: the owner copy is plain Arabic with the agreed intro and no jargon', () => {
    const block = (arSettings as Record<string, any>).modelRedaction;
    expect(block.description).toBe('يستبدل نسّاج كلمات المرور والمفاتيح بعلامة بديلة قبل أن يقرأ الذكاء الاصطناعي نتائج الأدوات. بعض الوكلاء لا يستطيعون ذلك كاملاً، وتجد هنا ما يحميه كل وكيل.');
    expect(JSON.stringify(block)).not.toContain('خطّاف');
  });

  it('lists the hook check problems as codes', async () => {
    await renderLoaded(view({ claudeHook: { state: 'drift', problems: ['bundle_mismatch', 'entry_missing'], checkedAt: '' } }));
    expect(screen.getByText('modelRedaction.claudeHook.states.drift')).toBeTruthy();
    expect(screen.getByText('bundle_mismatch')).toBeTruthy();
    expect(screen.getByText('entry_missing')).toBeTruthy();
  });

  describe('T-2273: does Claude start without the check, what is broken and how to fix it', () => {
    const broken = (...problems: string[]) => ({ claudeHook: { state: 'drift', problems, checkedAt: '' } });
    const armed = { claudeStart: { armedAt: '2026-12-23T10:00:00.000Z' } };

    it('says since when it is enforced, or that it is not yet', async () => {
      await renderLoaded(view(armed));
      expect(screen.getByText(/^modelRedaction\.claudeStart\.armed \{"when"/)).toBeTruthy();
      cleanup();
      await renderLoaded(view({ claudeStart: { armedAt: null } }));
      expect(screen.getByText('modelRedaction.claudeStart.notYet')).toBeTruthy();
    });

    it.each([['the switch is off', { ...armed, enabled: false }], ['an older or Windows server', {}], ['no value', { claudeStart: null }]])(
      'says nothing about it with %s', async (_name, overrides) => {
        await renderLoaded(view(overrides));
        expect(screen.queryByText(/modelRedaction\.claudeStart\./)).toBeNull();
      });

    it.each([
      ['redact_entry_missing', 'entries'], ['guard_entry_changed', 'entries'],
      ['bundle_missing', 'bundle'], ['bundle_tampered', 'bundle'], ['bundle_source_mismatch', 'bundle'],
      ['binary_missing:node', 'node'], ['binary_missing:env', 'tools'], ['binary_missing:timeout', 'tools'],
      ['hooks_disabled', 'hooks_disabled'], ['settings_env', 'settings_env'], ['foreign_output_hook', 'foreign_hook'], ['check_failed:policy_unreadable', 'check'],
      ['host_set_missing', 'secret_list'], ['host_set_off', 'secret_list'], ['host_set_stale', 'stale_list'],
      ['self_test:deadline', 'busy'], ['self_test:raw', 'self_test'], ['self_test:no_output', 'self_test'],
      ['something_new', 'other'],
    ])('%s is explained with its cause and its fix, beside the code', async (code, group) => {
      await renderLoaded(view({ ...armed, ...broken(code) }));
      expect(screen.getByText(`modelRedaction.claudeHook.causes.${group}.cause`)).toBeTruthy();
      expect(screen.getByText(`modelRedaction.claudeHook.causes.${group}.fix`)).toBeTruthy();
      expect(screen.getByText(code).closest('bdi')?.getAttribute('dir')).toBe('ltr');
      for (const locale of [arSettings, enSettings]) {
        const text = (locale as Record<string, any>).modelRedaction.claudeHook.causes[group];
        expect(text.cause.length > 10 && text.fix.length > 10).toBe(true);
      }
    });

    it('explains one cause once when several codes share it', async () => {
      await renderLoaded(view({ ...armed, ...broken('redact_entry_missing', 'guard_entry_missing') }));
      expect(screen.getAllByText('modelRedaction.claudeHook.causes.entries.cause')).toHaveLength(1);
      expect(screen.getByText('redact_entry_missing')).toBeTruthy();
      expect(screen.getByText('guard_entry_missing')).toBeTruthy();
    });

    it('once enforced, the warning no longer says that Claude sessions reach the model unhidden', async () => {
      await renderLoaded(view({ ...armed, ...broken('bundle_missing') }));
      expect(screen.getByText('modelRedaction.warnings.claudeHook.armed')).toBeTruthy();
      expect(screen.queryByText('modelRedaction.warnings.claudeHook.drift')).toBeNull();
      cleanup();
      await renderLoaded(view({ ...armed, claudeHook: { state: 'unknown', problems: [], checkedAt: '' } }));
      expect(screen.getByText('modelRedaction.warnings.claudeHook.unknown'), 'nothing was checked yet').toBeTruthy();
      cleanup();
      await renderLoaded(view({ ...armed, enabled: false, ...broken('bundle_missing') }));
      expect(screen.getByText('modelRedaction.warnings.claudeHook.drift'), 'the switch is off: nothing is refused').toBeTruthy();
    });
  });

  it('owner 2026-12-12: an unverified-version count from an older server shows no warning', async () => {
    await renderLoaded(view({ events: { windowHours: 24, withheld: 0, deadline: 0, unverified: 3, redacted: 0, writeDenied: 0,
      lastAt: null, readable: true } }));
    expect(screen.queryByText(/modelRedaction\.warnings\./)).toBeNull();
  });

  it('shows no warning card on a healthy node', async () => {
    await renderLoaded();
    expect(screen.queryByText(/modelRedaction\.warnings\./)).toBeNull();
  });

  it('shows a load failure', async () => {
    getRedaction.mockResolvedValue(json(500, {}));
    render(<ModelRedactionSection />);
    expect(await screen.findByText('modelRedaction.loadFailed')).toBeTruthy();
  });

  it('has the same keys in Arabic and English', () => {
    const keys = (node: unknown, prefix = ''): string[] =>
      node && typeof node === 'object'
        ? Object.entries(node as Record<string, unknown>).flatMap(([k, v]) => keys(v, `${prefix}${k}.`))
        : [prefix];
    const en = keys((enSettings as Record<string, unknown>).modelRedaction).sort();
    expect(en.length).toBeGreaterThan(20);
    expect(keys((arSettings as Record<string, unknown>).modelRedaction).sort()).toEqual(en);
  });
});
