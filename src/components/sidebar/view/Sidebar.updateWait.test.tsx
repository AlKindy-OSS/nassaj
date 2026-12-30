/**
 * B-2284 — the owner's update line names what a prepared update waits for.
 *
 * The real Sidebar, footer, collapsed rail and locale files; only the network and the
 * unrelated sidebar parts are replaced. The job body is the shape of
 * GET /api/system/update/jobs/:jobId (server/index.js, update-auto-activator.js).
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import arCommon from '../../../i18n/locales/ar/common.json';
import arSidebar from '../../../i18n/locales/ar/sidebar.json';
import enCommon from '../../../i18n/locales/en/common.json';
import enSidebar from '../../../i18n/locales/en/sidebar.json';

const box = vi.hoisted(() => ({
  role: 'owner', collapsed: false, latestVersion: '2.4.0.13' as string | null, updatePrepared: false,
  actions: [] as unknown[], fetch: null as unknown as (url: string) => Promise<Response>,
}));

vi.mock('../../../utils/api', () => ({ authenticatedFetch: (url: string) => box.fetch(url) }));
vi.mock('../../auth/context/AuthContext', () => ({
  useAuth: () => ({ deviceAccountSessionsEnabled: false, logout: () => {}, user: { id: 1, username: 'nasser', role: box.role } }),
}));
vi.mock('../../../hooks/useVersionCheck', async (original) => ({
  ...await original<object>(),
  useVersionCheck: () => ({
    updateAvailable: box.latestVersion !== null, updatePrepared: box.updatePrepared,
    preparedSignals: { promoted: false, candidateBuildId: null }, latestVersion: box.latestVersion,
    prestage: null, prestageReady: false, currentVersion: '2.4.0.11', releaseInfo: null, restartRequired: false,
  }),
}));
vi.mock('../../../hooks/useServerActions', async (original) => ({
  ...await original<object>(), useServerActions: () => ({ actions: box.actions, history: [], loading: false }),
}));
vi.mock('../../../hooks/useRawExecConfig', () => ({ useRawExecQueue: () => ({ commands: [], refresh: () => {} }) }));
vi.mock('../../../hooks/useDeviceSettings', () => ({ useDeviceSettings: () => ({ isPWA: false }) }));
vi.mock('../../../hooks/useUiPreferences', () => ({ useUiPreferences: () => ({ preferences: {}, setPreference: () => {} }) }));
vi.mock('../../../contexts/PaletteOpsContext', () => ({ usePaletteOps: () => ({}) }));
vi.mock('../hooks/useSidebarController', () => ({ useSidebarController: () => ({ isSidebarCollapsed: box.collapsed }) }));
vi.mock('./subcomponents/SidebarModals', () => ({ default: () => null }));
vi.mock('./subcomponents/SidebarContent', async () => {
  const { default: SidebarFooter } = await import('./subcomponents/SidebarFooter');
  return { default: SidebarFooter };
});
vi.mock('./subcomponents/SystemStats', () => ({ SystemStatsFooter: () => null, SystemStatsCollapsed: () => null }));
vi.mock('./subcomponents/ClaudeUsageCollapsed', () => ({ ClaudeUsageCollapsed: () => null }));
vi.mock('./subcomponents/PresenceCountCollapsed', () => ({ PresenceCountCollapsed: () => null }));
vi.mock('./subcomponents/UpstreamReleaseNotice', () => ({ default: () => null }));
vi.mock('./subcomponents/PendingActionsPanel', () => ({ default: () => null }));
vi.mock('../../mention-notifications/Maintenance', () => ({ MaintenanceButton: () => null }));
vi.mock('../../mention-notifications/NotificationBell', () => ({ default: () => null }));

import Sidebar from './Sidebar';

const i18n = i18next.createInstance();
void i18n.use(initReactI18next).init({
  lng: 'ar', fallbackLng: 'en', initAsync: false, interpolation: { escapeValue: false },
  resources: { ar: { sidebar: arSidebar, common: arCommon }, en: { sidebar: enSidebar, common: enCommon } },
});

const STATUS_URL = '/api/system/update/jobs/job-1';
const RESTART_ROW = { id: 'row-1', actionType: 'safe-restart', status: 'pending', label: 'restart', expectedServerBuildId: 'b'.repeat(64) };
const CHECKED_AT = Date.parse('2026-12-29T12:00:00Z');

const terminals = (count: number) => ({
  state: 'waiting_terminals', code: 'open_terminals', liveSessions: 0,
  openTerminals: { count, attached: count, detached: 0, usernames: ['sara'], detachedClosesAt: null, snapshot: 'a'.repeat(32) },
});
const sessions = (liveSessions: number | null, code = 'live_sessions') => ({ state: 'waiting_sessions', code, liveSessions });
const scheduled = (count: number) => ({
  state: 'waiting_scheduled', code: 'scheduled_messages_due', liveSessions: 0, scheduledDueSoon: { count, earliestAt: null },
});

const jobBody = (autoActivation: object | null | undefined, extra: object = {}) => ({
  jobId: 'job-1', state: 'restart_queued', targetVersion: '2.4.0.12', autoActivate: true, serverNowMs: CHECKED_AT + 5_000,
  ...(autoActivation === undefined ? {} : { autoActivation: autoActivation && { deadlineAt: null, checkedAt: CHECKED_AT, ...autoActivation } }),
  ...extra,
});

let job: { status: number; body: unknown };
const requests: string[] = [];
const count = (url: string) => requests.filter((entry) => entry === url).length;

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const showSidebar = async (lng = 'ar') => {
  await i18n.changeLanguage(lng);
  render(<I18nextProvider i18n={i18n}><Sidebar {...({ projects: [], terminals: { items: [] } } as any)} /></I18nextProvider>);
  await settle();
};
const updateLine = () => screen.getByRole('button', { name: /2\.4\.0\.1[23]/ });

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(box, {
    role: 'owner', collapsed: false, latestVersion: '2.4.0.13', updatePrepared: false, actions: [RESTART_ROW],
    fetch: async (url: string) => {
      requests.push(url);
      if (url.endsWith('/active')) return Response.json({ job: { jobId: 'job-1', state: 'restart_queued', statusUrl: STATUS_URL } });
      return Response.json(job.body, { status: job.status });
    },
  });
  requests.length = 0;
  job = { status: 200, body: jobBody(terminals(1)) };
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('B-2284: the update line names what the prepared update waits for', () => {
  it('names one open terminal, in the visible line and in its accessible name', async () => {
    await showSidebar();
    expect(updateLine().textContent).toContain('جاهز، ينتظر إغلاق طرفية واحدة');
    // The version named is the prepared one, not a newer release that came out meanwhile.
    expect(updateLine().getAttribute('aria-label')).toBe('جاهز، ينتظر إغلاق طرفية واحدة — v2.4.0.12');
    expect(updateLine().textContent).toContain('v2.4.0.12');
    expect(updateLine().textContent).not.toContain('v2.4.0.13');
    expect(document.body.innerHTML).not.toContain('sara');
  });

  it.each([
    ['ar', terminals(2), 'جاهز، ينتظر إغلاق طرفيتين'],
    ['ar', terminals(3), 'جاهز، ينتظر إغلاق 3 طرفيات'],
    ['ar', terminals(11), 'جاهز، ينتظر إغلاق 11 طرفية'],
    ['ar', terminals(100), 'جاهز، ينتظر إغلاق 100 طرفية'],
    ['ar', sessions(1), 'جاهز، ينتظر انتهاء محادثة واحدة'],
    ['ar', sessions(2), 'جاهز، ينتظر انتهاء محادثتين'],
    ['ar', sessions(3), 'جاهز، ينتظر انتهاء 3 محادثات'],
    ['ar', sessions(11), 'جاهز، ينتظر انتهاء 11 محادثة'],
    ['ar', sessions(100), 'جاهز، ينتظر انتهاء 100 محادثة'],
    ['ar', scheduled(1), 'جاهز، ينتظر إرسال رسالة مجدولة واحدة'],
    ['ar', scheduled(2), 'جاهز، ينتظر إرسال رسالتين مجدولتين'],
    ['ar', scheduled(3), 'جاهز، ينتظر إرسال 3 رسائل مجدولة'],
    ['ar', scheduled(11), 'جاهز، ينتظر إرسال 11 رسالة مجدولة'],
    ['ar', scheduled(100), 'جاهز، ينتظر إرسال 100 رسالة مجدولة'],
    ['en', terminals(1), 'Ready, waiting for 1 terminal to close'],
    ['en', terminals(3), 'Ready, waiting for 3 terminals to close'],
    ['en', sessions(1), 'Ready, waiting for 1 chat to finish'],
    ['en', sessions(3), 'Ready, waiting for 3 chats to finish'],
    ['en', scheduled(1), 'Ready, waiting for 1 scheduled message'],
    ['en', scheduled(3), 'Ready, waiting for 3 scheduled messages'],
  ])('%s: %o', async (lng, autoActivation, text) => {
    job.body = jobBody(autoActivation);
    await showSidebar(lng);
    expect(updateLine().getAttribute('aria-label')).toBe(`${text} — v2.4.0.12`);
    expect(updateLine().textContent).toContain(text);
  });

  it('names it on the collapsed rail too', async () => {
    box.collapsed = true;
    await showSidebar();
    expect(screen.getByRole('button', { name: 'جاهز، ينتظر إغلاق طرفية واحدة' })).toBeTruthy();
  });

  it('still names it when the release check fails', async () => {
    box.latestVersion = null;
    await showSidebar();
    expect(updateLine().textContent).toContain('جاهز، ينتظر إغلاق طرفية واحدة');
  });

  it.each([
    ['an older server without the field', { status: 200, body: jobBody(undefined) }],
    ['no verdict yet', { status: 200, body: jobBody(null) }],
    ['an unknown state', { status: 200, body: jobBody({ state: 'waiting_for_godot', liveSessions: 1 }) }],
    ['a terminal wait without a count', { status: 200, body: jobBody({ ...terminals(1), openTerminals: null }) }],
    ['a session count the server could not read', { status: 200, body: jobBody(sessions(null)) }],
    ['a wait on the update lock', { status: 200, body: jobBody(sessions(1, 'update_lock_contended')) }],
    ['a scheduled wait the owner skipped', { status: 200, body: jobBody({ ...scheduled(1), scheduledOverride: true }) }],
    ['a queued row not seen yet', { status: 200, body: jobBody({ state: 'waiting_row', code: null, liveSessions: null }) }],
    ['a restart under way', { status: 200, body: jobBody({ state: 'restarting', code: null, liveSessions: 0 }) }],
    ['a refusal', { status: 200, body: jobBody({ state: 'refused', code: 'gate_failed', liveSessions: null }) }],
    ['an expired consent', { status: 200, body: jobBody({ state: 'expired', code: 'auto_activate_deadline', liveSessions: null }) }],
    ['a stale verdict', { status: 200, body: jobBody(terminals(1), { serverNowMs: CHECKED_AT + 10 * 60_000 }) }],
    ['a job that needs confirmation', { status: 200, body: jobBody(terminals(1), { autoActivate: false }) }],
    ['a job that is not prepared yet', { status: 200, body: jobBody(terminals(1), { state: 'staging' }) }],
    ['a failed read', { status: 500, body: {} }],
  ])('keeps today\'s text for %s', async (_name, response) => {
    box.updatePrepared = true;
    job = response;
    await showSidebar();
    expect(updateLine().getAttribute('aria-label')).toBe('مُحضَّر — بانتظار التفعيل — v2.4.0.13');
    expect(updateLine().textContent).not.toContain('ينتظر');
  });

  it.each(['admin', 'user'])('a member (%s) sees today\'s text and nothing is requested', async (role) => {
    Object.assign(box, { role, updatePrepared: true });
    await showSidebar();
    await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
    expect(updateLine().getAttribute('aria-label')).toBe('مُحضَّر — بانتظار التفعيل — v2.4.0.13');
    expect(requests).toEqual([]);
  });

  it('requests nothing while no prepared update is queued', async () => {
    box.actions = [];
    await showSidebar();
    await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
    expect(requests).toEqual([]);
  });
});

describe('B-2284: the line follows the reason', () => {
  it('changes with the server at one small request a minute, and drops a reason it can no longer read', async () => {
    await showSidebar();
    job.body = jobBody(sessions(2));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(updateLine().textContent).toContain('جاهز، ينتظر انتهاء محادثتين');
    expect([count('/api/system/update/jobs/active'), count(STATUS_URL)]).toEqual([1, 2]);
    job = { status: 404, body: {} };
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(updateLine().textContent).not.toContain('ينتظر');
  });

  it('asks nothing in a hidden tab and refreshes as soon as it is shown again', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    await showSidebar();
    visibility.mockReturnValue('hidden');
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
    expect(count(STATUS_URL)).toBe(1);
    job.body = jobBody(sessions(1));
    visibility.mockReturnValue('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await settle();
    expect(updateLine().textContent).toContain('جاهز، ينتظر انتهاء محادثة واحدة');
    visibility.mockRestore();
  });
});
