import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import enCommon from '../../../i18n/locales/en/common.json';
import arCommon from '../../../i18n/locales/ar/common.json';
import { UPDATE_ATTEMPT_STORAGE_KEY } from '../updateJobClient';

function lookup(obj: unknown, key: string): string | undefined {
  const value = key.split('.').reduce<unknown>(
    (node, part) => node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined,
    obj,
  );
  return typeof value === 'string' ? value : undefined;
}

// Real ar-locale interpolation (T-1553, م2) needs the actual ar/common.json
// text, not the English mock's fallback — switchable per test, reset in
// afterEach so it never leaks into an unrelated test.
let activeLocale: 'en' | 'ar' = 'en';

const tMock = (key: string, options?: Record<string, unknown>) => {
  const source = activeLocale === 'ar' ? arCommon : enCommon;
  const template = lookup(source, key) ?? (typeof options?.defaultValue === 'string' ? options.defaultValue : key);
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? `{{${name}}}`));
};

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: tMock, i18n: { language: 'en' } }) }));

const authenticatedFetch = vi.fn();
vi.mock('../../../utils/api', () => ({
  authenticatedFetch: (...args: unknown[]) => authenticatedFetch(...args),
}));

// B-1448 slice 2: the close-terminals action is owner-only; the role is switchable per test.
let authRole: string | null = 'owner';
vi.mock('../../auth/context/AuthContext', () => ({
  useOptionalAuth: () => (authRole ? { user: { id: 1, username: 'owner', role: authRole } } : null),
}));

const { VersionUpgradeModal } = await import('./VersionUpgradeModal');

const response = (status: number, body: Record<string, unknown>) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
}) as Response;

const PREFLIGHT_URL = '/api/system/update/preflight';
const CLEAR_PREFLIGHT = () => response(200, { ok: true, blocker: null, checks: [] });

/** Route authenticatedFetch by URL so the pre-flight call never consumes a job mock. */
const STORAGE_URL = '/api/system/update/storage';

function routeFetch(routes: {
  active?: () => Response;
  preflight?: () => Response;
  post?: () => Response;
  status?: () => Response;
  storage?: () => Response;
}) {
  authenticatedFetch.mockImplementation(async (url: string, options?: RequestInit) => {
    if (url === '/api/system/update/jobs/active') return routes.active?.() ?? response(200, { job: null });
    if (url === PREFLIGHT_URL) return (routes.preflight ?? CLEAR_PREFLIGHT)();
    if (url === STORAGE_URL) return routes.storage?.() ?? response(200, { ok: false, code: 'insufficient_disk', blockedStorage: null });
    if (options?.method === 'POST') return routes.post?.() ?? response(500, {});
    return routes.status?.() ?? response(500, {});
  });
}

const postCalls = () => authenticatedFetch.mock.calls.filter(([, options]) => options?.method === 'POST');

function renderModal() {
  return render(<VersionUpgradeModal
    isOpen
    onClose={vi.fn()}
    releaseInfo={null}
    currentVersion="1.44.0.1"
    latestVersion="1.45.0.0"
    installMode="git"
  />);
}

describe('VersionUpgradeModal async updater', () => {
  beforeEach(() => {
    localStorage.clear();
    authenticatedFetch.mockReset();
    authenticatedFetch.mockResolvedValue(response(200, { job: null }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: {
        updaterProtocol: 'async-v2',
        updaterStrategy: 'atomic-release',
        updateReady: true,
      },
    })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    activeLocale = 'en';
  });

  it('discovers an active job in a fresh browser without creating or confirming anything', async () => {
    routeFetch({
      active: () => response(200, { job: { jobId: 'recovery-1', state: 'restart_queued',
        targetVersion: '2.2.0.1', statusUrl: '/api/system/update/jobs/recovery-1' } }),
      status: () => response(200, { state: 'restart_queued', targetVersion: '2.2.0.1' }),
    });
    renderModal();
    await waitFor(() => expect(authenticatedFetch.mock.calls.some(([url]) => url === '/api/system/update/jobs/recovery-1')).toBe(true));
    expect(postCalls()).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY)!)).toMatchObject({
      jobId: 'recovery-1', targetVersion: '2.2.0.1',
    });
  });

  it.each([401, 403])('does not resume discovery denied with %s', async (status) => {
    routeFetch({ active: () => response(status, {}) });
    renderModal();
    await screen.findByText(/permission|authorized|authorization|sign in/i);
    expect(authenticatedFetch.mock.calls.some(([url]) => url === '/api/system/update/jobs/recovery-1')).toBe(false);
    expect(postCalls()).toHaveLength(0);
  });

  it('ignores discovery after the modal has unmounted', async () => {
    let finish!: (value: Response) => void;
    authenticatedFetch.mockImplementation((url: string) => url === '/api/system/update/jobs/active'
      ? new Promise<Response>(resolve => { finish = resolve; }) : Promise.resolve(CLEAR_PREFLIGHT()));
    const view = renderModal();
    view.unmount();
    finish(response(200, { job: { jobId: 'late', state: 'restart_queued', targetVersion: '2.2.0.1',
      statusUrl: '/api/system/update/jobs/late' } }));
    await Promise.resolve();
    await Promise.resolve();
    expect(authenticatedFetch.mock.calls.some(([url]) => url === '/api/system/update/jobs/late')).toBe(false);
    expect(localStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY)).toBeNull();
  });

  it('clears a discovered job removed before its first status read', async () => {
    routeFetch({ active: () => response(200, { job: { jobId: 'gone', state: 'accepted',
      targetVersion: '2.2.0.1', statusUrl: '/api/system/update/jobs/gone' } }), status: () => response(404, {}) });
    renderModal();
    await waitFor(() => expect(authenticatedFetch.mock.calls.some(([url]) => url === '/api/system/update/jobs/gone')).toBe(true));
    await waitFor(() => expect(localStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY)).toBeNull());
    expect(postCalls()).toHaveLength(0);
  });

  it('keeps the POST result when an older discovery completes afterwards', async () => {
    let finish!: (value: Response) => void;
    authenticatedFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/api/system/update/jobs/active') return new Promise<Response>(resolve => { finish = resolve; });
      if (url === PREFLIGHT_URL) return CLEAR_PREFLIGHT();
      if (options?.method === 'POST') return response(409, { code: 'update_in_progress', jobId: 'newer',
        state: 'restart_queued', targetVersion: '2.2.0.1', statusUrl: '/api/system/update/jobs/newer' });
      return response(200, { state: 'restart_queued', targetVersion: '2.2.0.1' });
    });
    renderModal();
    await screen.findByText(/Readiness check passed/);
    fireEvent.click(screen.getByRole('button', { name: 'Update Now' }));
    await waitFor(() => expect(authenticatedFetch.mock.calls.some(([url]) => url === '/api/system/update/jobs/newer')).toBe(true));
    finish(response(200, { job: { jobId: 'older', state: 'accepted', targetVersion: '2.2.0.0',
      statusUrl: '/api/system/update/jobs/older' } }));
    await Promise.resolve();
    await Promise.resolve();
    expect(JSON.parse(localStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY)!)).toMatchObject({ jobId: 'newer', targetVersion: '2.2.0.1' });
    expect(authenticatedFetch.mock.calls.some(([url]) => url === '/api/system/update/jobs/older')).toBe(false);
    expect(postCalls()).toHaveLength(1);
  });

  it('never starts an update over a job discovered while the dialog was open (owner defect 2026-09)', async () => {
    let finishDiscovery!: (value: Response) => void;
    authenticatedFetch.mockImplementation(async (url: string) => {
      if (url === '/api/system/update/jobs/active') return new Promise<Response>(resolve => { finishDiscovery = resolve; });
      if (url === PREFLIGHT_URL) return CLEAR_PREFLIGHT();
      return response(200, { state: 'restart_queued', targetVersion: '2.2.0.1', autoActivate: true });
    });
    renderModal();
    await screen.findByText(/Readiness check passed/);

    // The discovery fetch (in flight since mount) resolves late with a job
    // that is already mid-restart — a job the owner never started from this
    // dialog. The start frame must give way to the running update.
    finishDiscovery(response(200, { job: { jobId: 'auto-1', state: 'restart_queued', autoActivate: true,
      targetVersion: '2.2.0.1', statusUrl: '/api/system/update/jobs/auto-1' } }));

    await screen.findByRole('heading', { name: enCommon.versionUpdate.heading.running });
    expect(screen.queryByRole('button', { name: 'Update Now' })).toBeNull();
    expect(postCalls()).toHaveLength(0);
  });

  it('never offers the start again once the discovered job finishes (M-b(1))', async () => {
    let statusCalls = 0;
    let finishDiscovery!: (value: Response) => void;
    authenticatedFetch.mockImplementation(async (url: string) => {
      if (url === '/api/system/update/jobs/active') return new Promise<Response>(resolve => { finishDiscovery = resolve; });
      if (url === PREFLIGHT_URL) return CLEAR_PREFLIGHT();
      if (url === '/api/system/update/jobs/auto-1') {
        statusCalls += 1;
        // First poll still running; second poll reports the restart finished.
        return statusCalls === 1
          ? response(200, { state: 'restart_queued', autoActivate: true, targetVersion: '2.2.0.1' })
          : response(200, { state: 'activated', targetVersion: '2.2.0.1' });
      }
      return response(200, { state: 'restart_queued', targetVersion: '2.2.0.1', autoActivate: true });
    });
    renderModal();
    await screen.findByText(/Readiness check passed/);

    finishDiscovery(response(200, { job: { jobId: 'auto-1', state: 'restart_queued', autoActivate: true,
      targetVersion: '2.2.0.1', statusUrl: '/api/system/update/jobs/auto-1' } }));

    await screen.findByRole('heading', { name: enCommon.versionUpdate.heading.running });
    // The job settles into 'activated' (jobActive turns false again): the done
    // frame, never the start button, and still no request from this dialog.
    await waitFor(() => expect(statusCalls).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    await screen.findByRole('heading', { name: enCommon.versionUpdate.heading.done });
    expect(screen.queryByRole('button', { name: 'Update Now' })).toBeNull();
    expect(postCalls()).toHaveLength(0);
  }, 10_000);

  it('does not begin polling when a POST completes after unmount', async () => {
    let finish!: (value: Response) => void;
    authenticatedFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/api/system/update/jobs/active') return response(200, { job: null });
      if (url === PREFLIGHT_URL) return CLEAR_PREFLIGHT();
      if (options?.method === 'POST') return new Promise<Response>(resolve => { finish = resolve; });
      return response(200, {});
    });
    const view = renderModal();
    await screen.findByText(/Readiness check passed/);
    fireEvent.click(screen.getByRole('button', { name: 'Update Now' }));
    await waitFor(() => expect(postCalls()).toHaveLength(1));
    view.unmount();
    finish(response(202, { jobId: 'late-post', state: 'accepted', statusUrl: '/api/system/update/jobs/late-post' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(authenticatedFetch.mock.calls.some(([url]) => url === '/api/system/update/jobs/late-post')).toBe(false);
  });

  it('a 429 POST rejection clears the stored attempt (M-b(2))', async () => {
    routeFetch({ post: () => response(429, { code: 'rate_limited' }) });
    renderModal();
    await screen.findByText(/Readiness check passed/);
    fireEvent.click(screen.getByRole('button', { name: 'Update Now' }));
    await waitFor(() => expect(postCalls()).toHaveLength(1));
    await waitFor(() => expect(localStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY)).toBeNull());
  });

  it('a general blocker POST rejection clears the stored attempt (M-b(2))', async () => {
    routeFetch({ post: () => response(409, { code: 'dirty_worktree', error: 'boom' }) });
    renderModal();
    await screen.findByText(/Readiness check passed/);
    fireEvent.click(screen.getByRole('button', { name: 'Update Now' }));
    await waitFor(() => expect(postCalls()).toHaveLength(1));
    await waitFor(() => expect(localStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY)).toBeNull());
  });

  it('B-1843: a refused update writer verdict names the cause in plain words', async () => {
    routeFetch({ post: () => response(409, { success: false, code: 'update_writers_disabled', reason: 'not_main_worktree' }) });
    renderModal();
    await screen.findByText(/Readiness check passed/);
    fireEvent.click(screen.getByRole('button', { name: 'Update Now' }));
    expect(await screen.findByText(/cannot run updates from this copy of the server/)).not.toBeNull();
    expect(screen.queryByText(/update_writers_disabled/)).toBeNull();
  });

  it('B-1843: a writer refusal for another reason does not send the owner to the main install', async () => {
    for (const reason of ['gate_unavailable', 'git_dir_unavailable', undefined, 'unknown_new_code']) {
      localStorage.clear();
      authenticatedFetch.mockReset();
      routeFetch({ post: () => response(409, { success: false, code: 'update_writers_disabled', reason }) });
      renderModal();
      await screen.findByText(/Readiness check passed/);
      fireEvent.click(screen.getByRole('button', { name: 'Update Now' }));
        expect(await screen.findByText(/could not verify its repository when it started/), String(reason)).not.toBeNull();
      expect(screen.queryByText(/main installation/)).toBeNull();
      cleanup();
    }
  });

  it('creates a UUID idempotency key and never calls the legacy endpoint', async () => {
    routeFetch({
      post: () => response(202, {
        jobId: 'job-1', state: 'candidate_sealed', statusUrl: '/api/system/update/jobs/job-1', reused: false,
      }),
      status: () => response(200, {
        state: 'candidate_sealed', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2',
      }),
    });
    renderModal();
    await screen.findByText(/Readiness check passed/);
    await waitFor(() => expect((screen.getByRole('button', { name: 'Update Now' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Update Now' }));

    await waitFor(() => expect(postCalls()).toHaveLength(1));
    const [url, options] = postCalls()[0];
    expect(url).toBe('/api/system/update/jobs');
    expect(options.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/i);
    expect(authenticatedFetch.mock.calls.some(([calledUrl]) => calledUrl === '/api/system/update')).toBe(false);
    expect(JSON.parse(localStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY) || '{}').jobId).toBe('job-1');
    // Stepper shows the phase name for candidate_sealed
    expect(await screen.findByText('Sealed, ready')).not.toBeNull();
    expect(screen.queryByText(/active and the running service has been verified/)).toBeNull();
  });

  it('diagnoses readiness on opening and again on the click, before the POST', async () => {
    routeFetch({
      post: () => response(202, { jobId: 'job-p', state: 'accepted', statusUrl: '/api/system/update/jobs/job-p' }),
      status: () => response(200, { state: 'accepted', targetVersion: '1.45.0.0' }),
    });
    renderModal();
    await screen.findByText(/Readiness check passed/);
    fireEvent.click(screen.getByRole('button', { name: 'Update Now' }));
    await waitFor(() => expect(postCalls()).toHaveLength(1));
    const urls = authenticatedFetch.mock.calls.map(([calledUrl]) => calledUrl);
    const postIndex = urls.indexOf('/api/system/update/jobs');
    expect(urls.slice(0, postIndex).filter(calledUrl => calledUrl === PREFLIGHT_URL)).toHaveLength(2);
  });

  it('shows one cause and one action for a blocker, and keeps Start disabled', async () => {
    routeFetch({
      preflight: () => response(200, {
        ok: false,
        blocker: {
          code: 'dirty_worktree',
          ar: 'شجرة المصدر فيها تعديلات.',
          en: 'The source tree has local changes.',
          action: { ar: 'احفظ التعديلات.', en: 'Commit or remove the local changes.', command: 'git status --short' },
        },
      }),
    });
    renderModal();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('This update cannot start yet');
    expect(alert.textContent).toContain('The source tree has local changes.');
    expect(alert.textContent).toContain('Commit or remove the local changes.');
    expect(screen.getByText('git status --short').getAttribute('dir')).toBe('ltr');
    expect((screen.getByRole('button', { name: 'Update Now' }) as HTMLButtonElement).disabled).toBe(true);
    expect(postCalls()).toHaveLength(0);
  });

  it('stops at the click when the fresh diagnosis finds a new blocker', async () => {
    let preflightCount = 0;
    routeFetch({
      preflight: () => (++preflightCount === 1
        ? CLEAR_PREFLIGHT()
        : response(200, { ok: false, blocker: { code: 'active_sessions', en: 'Sessions are active.', action: { en: 'End them.' } } })),
    });
    renderModal();
    await screen.findByText(/Readiness check passed/);
    fireEvent.click(screen.getByRole('button', { name: 'Update Now' }));
    expect(await screen.findByText('Sessions are active.')).not.toBeNull();
    expect(postCalls()).toHaveLength(0);
  });

  it('handles rate limiting explicitly and offers a re-check', async () => {
    routeFetch({
      preflight: () => ({ ...response(429, { code: 'rate_limited' }), headers: new Headers({ 'Retry-After': '30' }) }) as Response,
    });
    renderModal();
    expect(await screen.findByText(/Wait 30 seconds, then check again/)).not.toBeNull();
    expect((screen.getByRole('button', { name: 'Update Now' }) as HTMLButtonElement).disabled).toBe(true);
    routeFetch({});
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText(/Readiness check passed/)).not.toBeNull();
    expect((screen.getByRole('button', { name: 'Update Now' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('fails closed when the diagnosis itself is unavailable', async () => {
    routeFetch({ preflight: () => response(500, { code: 'update_preflight_unavailable' }) });
    renderModal();
    expect(await screen.findByText(/Update readiness could not be checked on the server/)).not.toBeNull();
    expect((screen.getByRole('button', { name: 'Update Now' }) as HTMLButtonElement).disabled).toBe(true);
    expect(postCalls()).toHaveLength(0);
  });

  it('shows the running version and names a differing source tree separately (M1)', async () => {
    routeFetch({});
    render(<VersionUpgradeModal
      isOpen
      onClose={vi.fn()}
      releaseInfo={null}
      currentVersion="1.44.0.1"
      sourceVersion="1.45.0.0"
      latestVersion="1.45.0.0"
      installMode="git"
    />);
    await screen.findByText(/Readiness check passed/);
    expect(screen.getByText('1.44.0.1')).not.toBeNull();
    expect(screen.getByText('Source tree (not the running build)')).not.toBeNull();
    expect(screen.getAllByText('1.45.0.0')).toHaveLength(2);
  });

  it('omits the source row when source and runtime agree', async () => {
    routeFetch({});
    renderModal();
    await screen.findByText(/Readiness check passed/);
    expect(screen.queryByText('Source tree (not the running build)')).toBeNull();
  });

  it('resumes a stored job after reload without issuing another POST', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: '8f844646-ff69-4db1-9fbc-bccb7688cccb',
      jobId: 'job-2',
      statusUrl: '/api/system/update/jobs/job-2',
      targetVersion: '1.45.0.0',
      createdAt: Date.now(),
    }));
    authenticatedFetch.mockResolvedValue(response(200, {
      state: 'restart_queued', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2',
    }));
    renderModal();
    // Phase stepper shows the restart_queued phase name
    expect(await screen.findByText('Awaiting your safe restart')).not.toBeNull();
    expect(authenticatedFetch).toHaveBeenCalledWith('/api/system/update/jobs/job-2', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(authenticatedFetch.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
  });

  it('blocks the button when health says the updater is not ready', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updateReady: false, blockedReasonCode: 'release_layout_required' },
    })));
    renderModal();
    expect(await screen.findByText(/complete its governed release-layout setup/)).not.toBeNull();
    expect((screen.getByRole('button', { name: 'Update Now' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('offers the owner the release-branch repair when /health says sourceAttachOffered (ADR-216)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      updaterProtocol: 'async-v2', updateReady: false, blockedReasonCode: 'detached_head', sourceAttachOffered: true, restartPending: false,
    })));
    routeFetch({ status: () => response(200, { eligible: true, reason: null, headCommit: 'b'.repeat(40), operation: null }) });
    renderModal();
    expect(await screen.findByText(/Use “Repair release-branch link” below/)).not.toBeNull();
    expect(await screen.findByRole('button', { name: 'Repair release-branch link' })).not.toBeNull();
    expect(authenticatedFetch.mock.calls.some(([url]) => url === '/api/system/update/source-attach')).toBe(true);
  });

  it('shows no repair section when /health does not offer it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      updaterProtocol: 'async-v2', updateReady: false, blockedReasonCode: 'detached_head', sourceAttachOffered: false,
    })));
    renderModal();
    expect(await screen.findByText(/Use “Repair release-branch link” below/)).not.toBeNull();
    expect(screen.queryByTestId('source-attach')).toBeNull();
  });

  it('fetches owner-only storage figures when /health blocks on insufficient_disk, and renders them', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updateReady: false, blockedReasonCode: 'insufficient_disk' },
    })));
    routeFetch({
      storage: () => response(200, {
        ok: false, code: 'insufficient_disk',
        blockedStorage: { availableBytes: 500 * 1024 * 1024, requiredBytes: 2 * 1024 * 1024 * 1024 },
      }),
    });
    renderModal();
    expect(await screen.findByText(/available 500 MB of 2 GB required/)).not.toBeNull();
    expect((screen.getByRole('button', { name: 'Update Now' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('falls back to the plain insufficient_disk text when the storage fetch fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updateReady: false, blockedReasonCode: 'insufficient_disk' },
    })));
    routeFetch({ storage: () => response(500, { success: false, code: 'update_storage_unavailable' }) });
    renderModal();
    expect(await screen.findByText(/Free space on the server, then retry\./)).not.toBeNull();
    expect(screen.queryByText(/short \(available/)).toBeNull();
  });

  it('ignores a malformed storage payload and falls back to the plain text', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updateReady: false, blockedReasonCode: 'insufficient_disk' },
    })));
    routeFetch({
      storage: () => response(200, { ok: false, code: 'insufficient_disk',
        blockedStorage: { availableBytes: -1, requiredBytes: 'nope' } }),
    });
    renderModal();
    expect(await screen.findByText(/Free space on the server, then retry\./)).not.toBeNull();
  });

  it('does not call the storage endpoint for a blocked reason other than insufficient_disk', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updateReady: false, blockedReasonCode: 'release_layout_required' },
    })));
    routeFetch({});
    renderModal();
    await screen.findByText(/complete its governed release-layout setup/);
    expect(authenticatedFetch.mock.calls.some(([url]) => url === STORAGE_URL)).toBe(false);
  });

  it('renders the real ar/common.json insufficient_disk_detail string with interpolated figures', async () => {
    activeLocale = 'ar';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updateReady: false, blockedReasonCode: 'insufficient_disk' },
    })));
    routeFetch({
      storage: () => response(200, {
        ok: false, code: 'insufficient_disk',
        blockedStorage: { availableBytes: 500 * 1024 * 1024, requiredBytes: 2 * 1024 * 1024 * 1024 },
      }),
    });
    renderModal();
    expect(await screen.findByText(
      'لا توجد مساحة كافية على القرص لتجهيز التحديث: ينقص 1.6 GB (المتاح 500 MB من 2 GB مطلوبة). حرّر مساحة ثم أعد المحاولة.',
    )).not.toBeNull();
  });

  it('consents to preparation and automatic activation when active sessions defer the update', async () => {
    routeFetch({
      preflight: () => response(200, { ok: false, blocker: { code: 'active_sessions', en: 'Sessions are active.', action: { en: 'Wait for them to finish.' } } }),
      post: () => response(202, { jobId: 'deferred', state: 'awaiting_sessions', statusUrl: '/api/system/update/jobs/deferred' }),
      status: () => response(200, { state: 'awaiting_sessions', targetVersion: '1.45.0.0' }),
    });
    renderModal();
    expect(postCalls()).toHaveLength(0);
    fireEvent.click(await screen.findByRole('button', { name: 'Prepare update when sessions end' }));
    await waitFor(() => expect(postCalls()).toHaveLength(1));
    expect(JSON.parse(postCalls()[0][1].body)).toEqual({
      expectedVersion: '1.45.0.0', deferUntilIdle: true, activateWhenIdle: true, consent: { version: '1.45.0.0' },
    });
  });

  it('renews consent only for the stored sealed target, without creating a new update', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: '8f844646-ff69-4db1-9fbc-bccb7688cccb', jobId: 'sealed',
      statusUrl: '/api/system/update/jobs/sealed', targetVersion: '1.44.0.9', createdAt: Date.now(),
    }));
    routeFetch({
      post: () => response(202, { success: true }),
      status: () => response(200, { state: 'restart_queued', targetVersion: '1.44.0.9',
        activationTargetDigest: 'a'.repeat(64), autoActivate: false }),
    });
    renderModal();
    expect(postCalls()).toHaveLength(0);
    fireEvent.click(await screen.findByRole('button', { name: enCommon.versionUpdate.local.activate }));
    await waitFor(() => expect(postCalls()).toHaveLength(1));
    expect(postCalls()[0][0]).toBe('/api/system/update/jobs/sealed/confirm');
    expect(JSON.parse(postCalls()[0][1].body)).toEqual({ expectedVersion: '1.44.0.9', targetDigest: 'a'.repeat(64) });
  });

  it('shows rollback and manual recovery without claiming installation', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: '8f844646-ff69-4db1-9fbc-bccb7688cccb',
      statusUrl: '/api/system/update/jobs/job-3',
      targetVersion: '1.45.0.0',
      createdAt: Date.now(),
    }));
    authenticatedFetch.mockResolvedValue(response(200, { state: 'manual_recovery_required', reason: 'verification_failed' }));
    renderModal();
    expect(await screen.findByText(/Operator intervention is required/)).not.toBeNull();
    expect(screen.queryByText(/active and the running service has been verified/)).toBeNull();
    expect(localStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY)).not.toBeNull();
  });

  it('shows stepper and determinate progress bar for restart_queued (git-checkout-v2 → 56%: 5 of 9 stages done)', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: '8f844646-ff69-4db1-9fbc-bccb7688cccb',
      jobId: 'job-4',
      statusUrl: '/api/system/update/jobs/job-4',
      targetVersion: '1.45.0.0',
      createdAt: Date.now(),
    }));
    authenticatedFetch.mockResolvedValue(response(200, {
      state: 'restart_queued', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2',
    }));
    renderModal();
    await screen.findByText('Awaiting your safe restart');
    // Determinate progress bar must be present with valuenow=56 and an accessible label
    const progressbar = screen.getByRole('progressbar');
    expect(progressbar).not.toBeNull();
    expect(progressbar.getAttribute('aria-valuenow')).toBe('56');
    expect(progressbar.getAttribute('aria-valuemin')).toBe('0');
    expect(progressbar.getAttribute('aria-valuemax')).toBe('100');
    expect(progressbar.getAttribute('aria-label')).toBeTruthy();
    // Percentage text is visible in the UI
    expect(screen.getAllByText('56%').length).toBeGreaterThan(0);
    // Owner action required status is shown
    expect(screen.getByRole('status')).toBeDefined();
    // No spinning Loader2 for restart_queued (Clock is used instead)
    expect(document.querySelector('svg.animate-spin')).toBeNull();
  });

  it('hides spinner and progress bar once the job reaches the activated terminal state', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: '8f844646-ff69-4db1-9fbc-bccb7688cccb',
      jobId: 'job-5',
      statusUrl: '/api/system/update/jobs/job-5',
      targetVersion: '1.45.0.0',
      createdAt: Date.now(),
    }));
    authenticatedFetch.mockResolvedValue(response(200, { state: 'activated', targetVersion: '1.45.0.0' }));
    renderModal();
    await screen.findByRole('heading', { name: enCommon.versionUpdate.heading.done });
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(document.querySelector('svg.animate-spin')).toBeNull();
  });

  it('hides spinner and progress bar for a failed terminal state', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: '8f844646-ff69-4db1-9fbc-bccb7688cccb',
      jobId: 'job-6',
      statusUrl: '/api/system/update/jobs/job-6',
      targetVersion: '1.45.0.0',
      createdAt: Date.now(),
    }));
    authenticatedFetch.mockResolvedValue(response(200, { state: 'failed', targetVersion: '1.45.0.0' }));
    renderModal();
    await screen.findByText(/The update stopped before a verified activation/);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(document.querySelector('svg.animate-spin')).toBeNull();
  });

  it('starts a distinct update job when retrying a terminal failure (B-1218)', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: '8f844646-ff69-4db1-9fbc-bccb7688cccb',
      jobId: 'failed-job',
      statusUrl: '/api/system/update/jobs/failed-job',
      targetVersion: '1.44.0.9',
      createdAt: Date.now(),
    }));
    routeFetch({
      post: () => response(202, {
        jobId: 'retry-job', state: 'candidate_sealed',
        statusUrl: '/api/system/update/jobs/retry-job', reused: false,
      }),
      status: () => postCalls().length > 0
        ? response(200, { state: 'candidate_sealed', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2' })
        : response(200, { state: 'failed', targetVersion: '1.44.0.9', errorCode: 'candidate_build_failed' }),
    });
    renderModal();

    fireEvent.click(await screen.findByRole('button', { name: 'Start a New Attempt' }));
    // Back on the start frame: nothing is sent until the consenting click.
    const start = await screen.findByRole('button', { name: 'Update Now' });
    expect(postCalls()).toHaveLength(0);
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);

    await waitFor(() => expect(postCalls()).toHaveLength(1));
    expect(postCalls()[0][0]).toBe('/api/system/update/jobs');
    expect(JSON.parse(postCalls()[0][1].body)).toMatchObject({
      expectedVersion: '1.45.0.0',
      activateWhenIdle: true,
      consent: { version: '1.45.0.0' },
    });
    expect(JSON.parse(localStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY) || '{}').jobId).toBe('retry-job');
  });

  it('shows phase stepper for active staging state', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: 'abc',
      jobId: 'job-7',
      statusUrl: '/api/system/update/jobs/job-7',
      targetVersion: '1.45.0.0',
      createdAt: Date.now(),
    }));
    authenticatedFetch.mockResolvedValue(response(200, {
      state: 'staging', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2',
    }));
    renderModal();
    await screen.findByText('Building candidate');
    // Phase description for current phase is shown
    expect(screen.getByText(/Fetching the release, checking tree/)).not.toBeNull();
    // Progress bar has aria-valuenow=33 (3 of 9 stages done in git-checkout-v2)
    const progressbar = screen.getByRole('progressbar');
    expect(progressbar.getAttribute('aria-valuenow')).toBe('33');
  });

  it('shows error panel with error code title and hint for failed state (flat shape)', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: 'abc',
      jobId: 'job-8',
      statusUrl: '/api/system/update/jobs/job-8',
      targetVersion: '1.45.0.0',
      createdAt: Date.now(),
    }));
    // New flat shape with errorCode and failedPhase
    authenticatedFetch.mockResolvedValue(response(200, {
      state: 'failed',
      targetVersion: '1.45.0.0',
      strategy: 'git-checkout-v2',
      errorCode: 'dirty_worktree',
      message: 'Local changes detected in src/',
      failedPhase: 'staging',
    }));
    renderModal();
    // Error title from errorCodes mapping
    expect(await screen.findByText('Uncommitted local changes')).not.toBeNull();
    // Error hint
    expect(screen.getByText(/Commit or stash all local changes/)).not.toBeNull();
    // Server message shown
    expect(screen.getByText('Local changes detected in src/')).not.toBeNull();
    // Failed before activation: the header says which version still runs.
    expect(document.querySelector('[data-version-line]')?.textContent).toBe(`${enCommon.versionUpdate.versionLine.stillOn}1.44.0.1`);
    expect(screen.getByText('Building candidate').closest('li')?.getAttribute('data-step-tone')).toBe('failed');
  });

  it('marks the reported failing phase and never guesses one (B-1381)', async () => {
    const storeAttempt = () => localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: 'abc',
      jobId: 'job-b1381',
      statusUrl: '/api/system/update/jobs/job-b1381',
      targetVersion: '2.3.0.10',
      createdAt: Date.now(),
    }));
    storeAttempt();
    const failedStep = () => document.querySelector('[data-step-tone="failed"] strong')?.textContent;
    authenticatedFetch.mockResolvedValue(response(200, {
      state: 'failed', targetVersion: '2.3.0.10', strategy: 'git-checkout-v2',
      errorCode: 'candidate_build_failed', failedPhase: 'staging',
    }));
    renderModal();
    await screen.findByText('Build failed');
    expect(failedStep()).toBe('Building candidate');
    expect(screen.queryByText('Verifying runtime')).toBeNull();
    cleanup();

    storeAttempt();
    authenticatedFetch.mockResolvedValue(response(200, {
      state: 'failed', targetVersion: '2.3.0.10', strategy: 'git-checkout-v2',
      errorCode: 'candidate_build_failed', failedPhase: null,
    }));
    renderModal();
    await screen.findByText('Build failed');
    // No step is named: the reason itself titles the failed row.
    expect(failedStep()).toBe('Build failed');
    expect(screen.queryByText('Verifying runtime')).toBeNull();
    expect(screen.queryByText('Building candidate')).toBeNull();
  });

  it('shows error panel with nested old-shape error code', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: 'abc',
      jobId: 'job-9',
      statusUrl: '/api/system/update/jobs/job-9',
      targetVersion: '1.45.0.0',
      createdAt: Date.now(),
    }));
    // Old nested shape from server
    authenticatedFetch.mockResolvedValue(response(200, {
      state: 'failed',
      expectedVersion: '1.45.0.0',
      strategy: 'git-checkout-v2',
      error: { code: 'candidate_build_failed', message: 'Build exited with code 1' },
    }));
    renderModal();
    expect(await screen.findByText('Build failed')).not.toBeNull();
    expect(screen.getByText(/release candidate build failed/)).not.toBeNull();
  });

  it('shows all 9 git-checkout-v2 phase names in the stepper', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: 'abc',
      jobId: 'job-10',
      statusUrl: '/api/system/update/jobs/job-10',
      targetVersion: '1.45.0.0',
      createdAt: Date.now(),
    }));
    authenticatedFetch.mockResolvedValue(response(200, {
      state: 'staging', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2',
    }));
    renderModal();
    await screen.findByText('Building candidate');
    fireEvent.click(screen.getByRole('button', { name: /3 steps completed/ }));
    const expectedPhaseNames = [
      'Queued', 'Finding release', 'Release locked', 'Building candidate',
      'Sealed, ready', 'Awaiting your safe restart', 'Activating',
      'Verifying runtime', 'Done',
    ];
    for (const name of expectedPhaseNames) {
      expect(screen.getByText(name)).not.toBeNull();
    }
  });
});

// ─── T-1912: scheduled-message wait on restart_queued ────────────────────────

describe('VersionUpgradeModal scheduled-message wait (T-1912)', () => {
  beforeEach(() => {
    localStorage.clear();
    authenticatedFetch.mockReset();
    authenticatedFetch.mockResolvedValue(response(200, { job: null }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updaterStrategy: 'atomic-release', updateReady: true },
    })));
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: '8f844646-ff69-4db1-9fbc-bccb7688cccb',
      jobId: 'sched-1',
      statusUrl: '/api/system/update/jobs/sched-1',
      targetVersion: '1.45.0.0',
      createdAt: Date.now(),
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const waitingJob = (extra: Record<string, unknown> = {}) => response(200, {
    state: 'restart_queued', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2',
    autoActivate: true,
    autoActivation: {
      state: 'waiting_scheduled', code: 'scheduled_messages_due', liveSessions: 0,
      scheduledDueSoon: { count: 2, earliestAt: '2026-09-28T10:15:00.000Z' },
      ...extra,
    },
  });

  it('shows the scheduled-wait panel with count, time and the cap note', async () => {
    routeFetch({ status: () => waitingJob() });
    renderModal();
    expect(await screen.findByText('Waiting for a scheduled message…')).not.toBeNull();
    expect(screen.getByText(/2 scheduled messages/)).not.toBeNull();
    expect(screen.getByText('The wait is capped at one hour.')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Update Now' })).not.toBeNull();
  });

  it('does not render the phase-stepper autoActivate box for waiting_scheduled', async () => {
    routeFetch({ status: () => waitingJob() });
    renderModal();
    await screen.findByText('Waiting for a scheduled message…');
    expect(screen.queryByText(/Activating automatically with a safe restart/)).toBeNull();
  });

  it('calls skip-scheduled-wait and shows the confirmation once overridden', async () => {
    routeFetch({
      status: () => waitingJob(),
      post: () => response(200, { jobId: 'sched-1', state: 'restart_queued', scheduledOverride: true }),
    });
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: 'Update Now' }));
    await waitFor(() => expect(postCalls()).toHaveLength(1));
    expect(postCalls()[0][0]).toBe('/api/system/update/jobs/sched-1/skip-scheduled-wait');
    expect(await screen.findByText(/Skipped/)).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Update Now' })).toBeNull();
  });

  it('shows an error and keeps the button when the skip is refused (409)', async () => {
    routeFetch({
      status: () => waitingJob(),
      post: () => response(409, { success: false, code: 'update_not_overridable' }),
    });
    renderModal();
    const button = await screen.findByRole('button', { name: 'Update Now' });
    fireEvent.click(button);
    expect(await screen.findByText('The scheduled wait cannot be skipped in this state.')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Update Now' })).not.toBeNull();
  });

  it('does not show the update-now button once scheduledOverride is already true', async () => {
    routeFetch({ status: () => waitingJob({ scheduledOverride: true }) });
    renderModal();
    expect(await screen.findByText(/Skipped/)).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Update Now' })).toBeNull();
  });
});

// ─── i18n coverage ────────────────────────────────────────────────────────────

// ─── B-1448: open terminals and the update lock on restart_queued ───────────

describe('VersionUpgradeModal terminal wait (B-1448)', () => {
  beforeEach(() => {
    localStorage.clear();
    authenticatedFetch.mockReset();
    authenticatedFetch.mockResolvedValue(response(200, { job: null }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updaterStrategy: 'atomic-release', updateReady: true },
    })));
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: '9a844646-ff69-4db1-9fbc-bccb7688cccb',
      jobId: 'term-1',
      statusUrl: '/api/system/update/jobs/term-1',
      targetVersion: '1.45.0.0',
      createdAt: Date.now(),
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    activeLocale = 'en';
  });

  const queued = (autoActivation: Record<string, unknown>) => response(200, {
    state: 'restart_queued', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2', autoActivate: true, autoActivation,
  });

  it('names the count and the holders of the open terminals', async () => {
    routeFetch({ status: () => queued({ state: 'waiting_terminals', code: 'open_terminals', liveSessions: 0,
      openTerminals: { count: 2, attached: 2, detached: 0, usernames: ['owner', 'sara'], detachedClosesAt: null } }) });
    renderModal();
    const step = (await screen.findByText('Waiting for 2 open terminals')).closest('li') as HTMLElement;
    expect(step.getAttribute('aria-current')).toBe('step');
    expect(step.textContent).toContain('Held by: owner, sara');
  });

  it('says when detached Shell tabs close by themselves, in Arabic too', async () => {
    activeLocale = 'ar';
    routeFetch({ status: () => queued({ state: 'waiting_terminals', code: 'open_terminals', liveSessions: 0,
      openTerminals: { count: 1, attached: 0, detached: 1, usernames: [], detachedClosesAt: Date.UTC(2026, 8, 30, 12, 0, 0) } }) });
    renderModal();
    const step = (await screen.findByText('بانتظار إغلاق 1 طرفية مفتوحة')).closest('li') as HTMLElement;
    expect(step.textContent).toMatch(/منها 1 تبويب Shell مغلق ينتهي وحده عند/);
  });

  it('explains a lock-contention deferral instead of "0 live sessions"', async () => {
    routeFetch({ status: () => queued({ state: 'waiting_sessions', code: 'update_lock_contended', liveSessions: null }) });
    renderModal();
    expect(await screen.findByText(/Waiting for another operation to release the update lock/)).not.toBeNull();
    expect(screen.queryByText(/live session\(s\)/)).toBeNull();
  });

  it('an unmapped failure code is shown, never hidden behind "unexpected error"', async () => {
    routeFetch({ status: () => response(200, {
      state: 'failed', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2', errorCode: 'some_new_code',
    }) });
    renderModal();
    expect(await screen.findByText(/An unexpected error occurred \(some_new_code\)/)).not.toBeNull();
  });

  it('a failed job with no errorCode never shows a raw {{code}} placeholder (en and ar)', async () => {
    for (const locale of ['en', 'ar'] as const) {
      activeLocale = locale;
      localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
        idempotencyKey: '9a844646-ff69-4db1-9fbc-bccb7688cccb', jobId: 'term-1',
        statusUrl: '/api/system/update/jobs/term-1', targetVersion: '1.45.0.0', createdAt: Date.now(),
      }));
      routeFetch({ status: () => response(200, {
        state: 'failed', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2',
      }) });
      const { container } = renderModal();
      await screen.findByText(/An unexpected error occurred|حدث خطأ غير متوقَّع/);
      expect(container.ownerDocument.body.textContent).not.toContain('{{code}}');
      expect(container.ownerDocument.body.textContent).toContain('(unknown)');
      cleanup();
    }
  });

  it('a mapped activation refusal gets its own words', async () => {
    routeFetch({ status: () => response(200, {
      state: 'failed', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2', errorCode: 'update_lock_contended',
    }) });
    renderModal();
    expect(await screen.findByText('Update lock busy')).not.toBeNull();
  });
});

describe('VersionUpgradeModal close terminals and update (B-1448 slice 2)', () => {
  const SNAP_A = 'a'.repeat(32);
  const SNAP_B = 'b'.repeat(32);
  const CLOSE_URL = '/api/system/update/jobs/term-1/close-terminals';
  const terminalsA = { count: 2, attached: 2, detached: 0, usernames: ['owner', 'sara'], detachedClosesAt: null, snapshot: SNAP_A };
  const terminalsB = { count: 3, attached: 3, detached: 0, usernames: ['owner', 'sara', 'omar'], detachedClosesAt: null, snapshot: SNAP_B };

  const waiting = () => response(200, {
    state: 'restart_queued', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2', autoActivate: true,
    autoActivation: { state: 'waiting_terminals', code: 'open_terminals', liveSessions: 0, openTerminals: terminalsA },
  });

  /** Route the status poll to the waiting job and every close-terminals POST to `close`. */
  function routeClose(close: () => Response) {
    authenticatedFetch.mockImplementation(async (url: string) => {
      if (url === '/api/system/update/jobs/active') return response(200, { job: null });
      if (url === PREFLIGHT_URL) return CLEAR_PREFLIGHT();
      if (url === CLOSE_URL) return close();
      return waiting();
    });
  }

  const closeCalls = () => authenticatedFetch.mock.calls.filter(([url]) => url === CLOSE_URL);
  const sentSnapshot = (index: number) => JSON.parse(String(closeCalls()[index][1].body)).expectedSnapshot;
  const BUTTON = /Close 2 terminals and update/;

  beforeEach(() => {
    localStorage.clear();
    authenticatedFetch.mockReset();
    authRole = 'owner';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updaterStrategy: 'atomic-release', updateReady: true },
    })));
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: '9a844646-ff69-4db1-9fbc-bccb7688cccb', jobId: 'term-1',
      statusUrl: '/api/system/update/jobs/term-1', targetVersion: '1.45.0.0', createdAt: Date.now(),
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    activeLocale = 'en';
    authRole = 'owner';
  });

  it('shows the button to the owner', async () => {
    routeClose(() => response(500, {}));
    renderModal();
    expect(await screen.findByRole('button', { name: BUTTON })).not.toBeNull();
  });

  it('never shows the button to a non-owner, nor without a signed-in user', async () => {
    for (const role of ['member', null]) {
      authRole = role;
      routeClose(() => response(500, {}));
      renderModal();
      await screen.findByText('Waiting for 2 open terminals');
      expect(screen.queryByRole('button', { name: BUTTON })).toBeNull();
      cleanup();
    }
  });

  it('asks first: the click lists count and holders, warns, and calls nothing', async () => {
    routeClose(() => response(500, {}));
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: BUTTON }));
    const group = screen.getByRole('group', { name: 'Close the open terminals and start the update?' });
    expect(group.textContent).toContain('This closes 2 open terminals');
    expect(within(group).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['owner', 'sara']);
    expect(group.textContent).toContain('unsaved work in them is lost');
    expect(closeCalls()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group')).toBeNull();
    expect(closeCalls()).toHaveLength(0);
  });

  it('the confirm calls the API with the snapshot the owner saw, then reports the close', async () => {
    routeClose(() => response(200, { jobId: 'term-1', status: 'closed', closed: 2, remaining: 0, activation: 'triggered' }));
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: BUTTON }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: BUTTON }));
    expect(await screen.findByText(/^Closed 2 terminals\. The safe restart starts as soon as/)).not.toBeNull();
    expect(closeCalls()).toHaveLength(1);
    expect(closeCalls()[0][1].method).toBe('POST');
    expect(sentSnapshot(0)).toBe(SNAP_A);
    expect(screen.queryByRole('button', { name: BUTTON })).toBeNull();
  });

  it('is disabled and busy while the request runs, so it cannot be sent twice', async () => {
    let release: (value: Response) => void = () => {};
    routeClose(() => new Promise<Response>((resolve) => { release = resolve; }) as unknown as Response);
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: BUTTON }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: BUTTON }));
    const busy = await screen.findByRole('button', { name: /Closing terminals/ });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    expect(busy.getAttribute('aria-busy')).toBe('true');
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(busy);
    expect(closeCalls()).toHaveLength(1);
    release(response(200, { jobId: 'term-1', status: 'closed', closed: 2, remaining: 0, activation: 'triggered' }));
    expect(await screen.findByText(/Closed 2 terminals/)).not.toBeNull();
  });

  it('409 terminals_changed shows the new set and asks again, then sends the NEW snapshot', async () => {
    let calls = 0;
    routeClose(() => {
      calls += 1;
      return calls === 1
        ? response(409, { success: false, code: 'terminals_changed', openTerminals: terminalsB })
        : response(200, { jobId: 'term-1', status: 'closed', closed: 3, remaining: 0, activation: 'triggered' });
    });
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: BUTTON }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: BUTTON }));
    expect(await screen.findByText(/The open terminals changed since you looked\. Nothing was closed\./)).not.toBeNull();
    const group = screen.getByRole('group');
    expect(group.textContent).toContain('This closes 3 open terminals');
    expect(group.textContent).toContain('omar');
    // Nothing is re-sent on its own: the owner confirms the new set.
    expect(closeCalls()).toHaveLength(1);
    fireEvent.click(within(group).getByRole('button', { name: /Close 3 terminals and update/ }));
    expect(await screen.findByText(/Closed 3 terminals/)).not.toBeNull();
    expect(sentSnapshot(0)).toBe(SNAP_A);
    expect(sentSnapshot(1)).toBe(SNAP_B);
  });

  it.each([
    [409, { code: 'update_not_overridable' }, /can no longer be started this way/],
    [404, { code: 'update_job_not_found' }, /no longer exists/],
    [400, { code: 'terminal_snapshot_invalid' }, /terminal list could not be read/],
    [403, { code: 'owner_identity_unavailable' }, /owner identity could not be confirmed/],
    [403, { error: 'Insufficient permissions' }, /Only the owner can close terminals/],
    [429, { error: 'Too many requests' }, /Too many attempts/],
    [500, { code: 'boom' }, /Closing the terminals failed \(boom\)/],
  ])('HTTP %i %j gets its own clear error and keeps the confirmation open', async (status, body, text) => {
    routeClose(() => response(status, body));
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: BUTTON }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: BUTTON }));
    expect((await screen.findByRole('alert')).textContent).toMatch(text);
    expect(screen.getByRole('group')).not.toBeNull();
  });

  it.each([
    ['sessions_active', /Chat sessions are still running/],
    ['scheduled_wait', /A scheduled message is pending\. Skip the scheduled wait first/],
    ['not_waiting_terminals', /no longer waiting for terminals/],
    ['activator_failed', /automatic restart could not be started/],
    ['local_main', /local main branch/],
    [undefined, /can no longer be started this way/],
  ])('409 update_not_overridable reason %s gets its own words', async (reason, text) => {
    routeClose(() => response(409, { success: false, code: 'update_not_overridable', ...(reason ? { reason } : {}) }));
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: BUTTON }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: BUTTON }));
    expect((await screen.findByRole('alert')).textContent).toMatch(text);
  });

  it('T4a: a partial close says how many are still open, not that the update starts', async () => {
    routeClose(() => response(200, { jobId: 'term-1', status: 'closed', closed: 2, remaining: 1, activation: 'triggered' }));
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: BUTTON }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: BUTTON }));
    expect(await screen.findByText(/Closed 2 terminals, but 1 are still open\. The update keeps waiting/)).not.toBeNull();
    expect(screen.queryByText(/The safe restart starts/)).toBeNull();
  });

  it('B-1843: a close whose activator is not running says the update did not start', async () => {
    routeClose(() => response(200, { jobId: 'term-1', status: 'closed', closed: 2, remaining: 0, activation: 'not_running' }));
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: BUTTON }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: BUTTON }));
    expect(await screen.findByText(/Closed 2 terminals, but the automatic restart is not running/)).not.toBeNull();
    expect(screen.queryByText(/The update is starting/)).toBeNull();
  });

  it('B-1843: a stopped activator wins over still-open terminals (never "keeps waiting")', async () => {
    routeClose(() => response(200, { jobId: 'term-1', status: 'closed', closed: 2, remaining: 1, activation: 'not_running' }));
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: BUTTON }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: BUTTON }));
    expect(await screen.findByText(/the automatic restart is not running/)).not.toBeNull();
    expect(screen.queryByText(/keeps waiting/)).toBeNull();
  });

  it('T4a: the Arabic partial-close text names both counts', async () => {
    activeLocale = 'ar';
    routeClose(() => response(200, { jobId: 'term-1', status: 'closed', closed: 2, remaining: 1, activation: 'triggered' }));
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: /أغلق 2 طرفية وحدّث/ }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: /أغلق 2 طرفية وحدّث/ }));
    expect(await screen.findByText(/أُغلق: 2 طرفية، وما زالت 1 طرفية مفتوحة/)).not.toBeNull();
  });

  it('T5: the warning says the tabs and their output/scrollback are deleted (en and ar)', async () => {
    routeClose(() => response(500, {}));
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: BUTTON }));
    expect(screen.getByRole('group').textContent).toMatch(/terminal tabs are deleted, not just disconnected: their output and scrollback are erased/);
    cleanup();
    activeLocale = 'ar';
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: /أغلق 2 طرفية وحدّث/ }));
    expect(screen.getByRole('group').textContent).toMatch(/ستُحذف تبويبات الطرفيات نفسها.*يُمحى مخرجها وسجلّ التمرير/);
  });

  it('a network failure is named, not swallowed', async () => {
    routeClose(() => { throw new TypeError('Failed to fetch'); });
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: BUTTON }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: BUTTON }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not reach the server/);
  });

  it('never sends a request when the set carries no snapshot', async () => {
    authenticatedFetch.mockImplementation(async (url: string) => {
      if (url === '/api/system/update/jobs/active') return response(200, { job: null });
      if (url === PREFLIGHT_URL) return CLEAR_PREFLIGHT();
      if (url === CLOSE_URL) return response(500, {});
      return response(200, {
        state: 'restart_queued', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2', autoActivate: true,
        autoActivation: { state: 'waiting_terminals', code: 'open_terminals', liveSessions: 0,
          openTerminals: { ...terminalsA, snapshot: 'not-hex' } },
      });
    });
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: BUTTON }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: BUTTON }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/terminal list could not be read/);
    expect(closeCalls()).toHaveLength(0);
  });

  it('renders the Arabic strings', async () => {
    activeLocale = 'ar';
    routeClose(() => response(500, {}));
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: /أغلق 2 طرفية وحدّث/ }));
    const group = screen.getByRole('group');
    expect(group.textContent).toContain('ويضيع كل عمل غير محفوظ');
    expect(group.textContent).toContain('sara');
  });

  it('has every close-terminals string in ar and en, with the Arabic plural forms', () => {
    const en = (enCommon as { versionUpdate: { closeTerminals: Record<string, unknown> } }).versionUpdate.closeTerminals;
    const ar = (arCommon as { versionUpdate: { closeTerminals: Record<string, unknown> } }).versionUpdate.closeTerminals;
    const flat = (node: Record<string, unknown>, prefix = ''): string[] => Object.entries(node).flatMap(([key, value]) =>
      value && typeof value === 'object' ? flat(value as Record<string, unknown>, `${prefix}${key}.`) : [`${prefix}${key}`]);
    const base = (keys: string[]) => new Set(keys.map((key) => key.replace(/_(zero|one|two|few|many|other)$/, '')));
    expect([...base(flat(ar))].sort()).toEqual([...base(flat(en))].sort());
    for (const key of ['button', 'confirm', 'confirmMessage', 'done']) {
      for (const form of ['zero', 'one', 'two', 'few', 'many', 'other']) expect(ar[`${key}_${form}`], `ar ${key}_${form}`).toBeTruthy();
      for (const form of ['one', 'other']) expect(en[`${key}_${form}`], `en ${key}_${form}`).toBeTruthy();
    }
    expect(lookup(en, 'doneNotRunning'), 'en doneNotRunning').toBeTruthy();
    expect(lookup(ar, 'doneNotRunning'), 'ar doneNotRunning').toBeTruthy();
    const errorKeys = ['notOverridable', 'jobNotFound', 'snapshotInvalid', 'forbidden', 'ownerIdentity', 'rateLimited', 'network', 'unknown',
      ...['sessions_active', 'scheduled_wait', 'not_waiting_terminals', 'activator_failed', 'local_main']
        .map((reason) => `notOverridableReasons.${reason}`)];
    for (const form of ['zero', 'one', 'two', 'few', 'many', 'other']) {
      expect(ar[`doneRemaining_${form}`], `ar doneRemaining_${form}`).toBeTruthy();
      expect(ar[`terminalsUnit_${form}`], `ar terminalsUnit_${form}`).toBeTruthy();
    }
    for (const key of errorKeys) {
      expect(lookup(en, `errors.${key}`), `en errors.${key}`).toBeTruthy();
      expect(lookup(ar, `errors.${key}`), `ar errors.${key}`).toBeTruthy();
    }
    expect(lookup(ar, 'errors.unknown')).toContain('{{code}}');
  });
});

describe('i18n coverage — all mapped error codes have ar+en keys', () => {
  const ERROR_CODES = [
    'dirty_worktree', 'wrong_branch', 'detached_head', 'non_fast_forward',
    'remote_mismatch', 'remote_unavailable', 'ambiguous_remote', 'unsafe_remote',
    'release_fetch_failed', 'release_identity_mismatch', 'gitlink_change_unsupported',
    'activation_gitlink_unsupported', 'exchange_capability', 'activation_filesystem_mismatch',
    'candidate_build_failed', 'candidate_manifest_invalid', 'restart_queue_failed',
    'candidate_memory_insufficient',
    'tmpfs_candidate_root', 'tmpfs_build_tmpdir', 'tmpfs_database_root',
    'insufficient_disk', 'storage_probe_failed', 'update_database_state_unknown',
    'runtime_verification_failed', 'release_layout_retired', 'sealed_release_identity_mismatch',
    'unsupported_install_mode', 'update_source_state_degraded', 'unknown',
    // B-1448: activation refusals that used to fall back to "unexpected error".
    'update_lock_contended', 'update_maintenance_active', 'update_lock_unavailable',
    'source_update_activation_interrupted',
  ];

  // B-1448: the terminal and lock waits exist in both languages with the same placeholders.
  for (const key of ['detachedTerminals', 'waitingLock']) {
    it(`has ar+en autoActivate.${key} with matching placeholders`, () => {
      const en = lookup(enCommon, `versionUpdate.autoActivate.${key}`);
      const ar = lookup(arCommon, `versionUpdate.autoActivate.${key}`);
      expect(en).toBeTruthy();
      expect(ar).toBeTruthy();
      const placeholders = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
      expect(placeholders(ar!)).toEqual(placeholders(en!));
    });
  }

  for (const code of ERROR_CODES) {
    it(`has en title+hint for "${code}"`, () => {
      expect(lookup(enCommon, `versionUpdate.errorCodes.${code}.title`)).toBeTruthy();
      expect(lookup(enCommon, `versionUpdate.errorCodes.${code}.hint`)).toBeTruthy();
    });

    it(`has ar title+hint for "${code}"`, () => {
      expect(lookup(arCommon, `versionUpdate.errorCodes.${code}.title`)).toBeTruthy();
      expect(lookup(arCommon, `versionUpdate.errorCodes.${code}.hint`)).toBeTruthy();
    });
  }

  const BLOCKED_REASON_CODES = [
    'protocol_unavailable', 'capability_unavailable', 'release_layout_required',
    'release_layout_configuration_absent', 'release_layout_retired', 'release_layout_not_ready',
    'unsupported_deployment', 'update_job_active', 'update_source_state_degraded',
    'unsupported_install_mode', 'verified_update_runtime_absent', 'release_source_lock_mismatch',
    // T-1553 (م1): storage pre-flight blockers reaching /health's blockedReasonCode.
    'release_source_lock_invalid', 'invalid_release_source', 'invalid_update_source',
    'detached_head', 'wrong_branch', 'remote_unavailable', 'ambiguous_remote', 'unsafe_remote',
    'platform_update_unsupported', 'tmpfs_candidate_root', 'tmpfs_build_tmpdir',
    'tmpfs_database_root', 'insufficient_disk', 'insufficient_disk_detail', 'storage_probe_failed',
    // B-1843: POST /api/system/update/jobs refuses where the update writers are off.
    'update_writers_disabled', 'update_writers_disabled_not_main_worktree',
    // B-2136: the host cannot swap directories in one step.
    'exchange_capability',
  ];

  for (const code of BLOCKED_REASON_CODES) {
    it(`has en blockedReason for "${code}"`, () => {
      expect(lookup(enCommon, `versionUpdate.blockedReasons.${code}`)).toBeTruthy();
    });

    it(`has ar blockedReason for "${code}"`, () => {
      expect(lookup(arCommon, `versionUpdate.blockedReasons.${code}`)).toBeTruthy();
    });
  }

  it('has en + ar phase names and descriptions for all git-checkout-v2 phases', () => {
    const phases = [
      'accepted', 'resolving', 'resolved', 'staging', 'candidate_sealed',
      'restart_queued', 'activating', 'runtime_verifying', 'activated',
    ];
    for (const phase of phases) {
      expect(lookup(enCommon, `versionUpdate.phases.${phase}.name`)).toBeTruthy();
      expect(lookup(enCommon, `versionUpdate.phases.${phase}.description`)).toBeTruthy();
      expect(lookup(arCommon, `versionUpdate.phases.${phase}.name`)).toBeTruthy();
      expect(lookup(arCommon, `versionUpdate.phases.${phase}.description`)).toBeTruthy();
    }
  });

  it('has en + ar phase names and descriptions for release-layout-v2-exclusive phases', () => {
    const phases = ['downloading', 'archive_verified', 'extracting'];
    for (const phase of phases) {
      expect(lookup(enCommon, `versionUpdate.phases.${phase}.name`)).toBeTruthy();
      expect(lookup(enCommon, `versionUpdate.phases.${phase}.description`)).toBeTruthy();
      expect(lookup(arCommon, `versionUpdate.phases.${phase}.name`)).toBeTruthy();
      expect(lookup(arCommon, `versionUpdate.phases.${phase}.description`)).toBeTruthy();
    }
  });
});


describe('unified local update dialog', () => {
  beforeEach(() => {
    localStorage.clear(); authenticatedFetch.mockReset();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, { updateMode: 'local-main' })));
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('prepares from the displayed main revision and confirms the sealed pair only after a second click', async () => {
    const oid = 'a'.repeat(40), digest = 'b'.repeat(64);
    let update: Record<string, unknown> | null = null;
    authenticatedFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.endsWith('/prepare')) { update = { sequence: 1, revision: 2, oid, phase: 'prepared', targetDigest: digest }; return response(202, { update }); }
      if (url.endsWith('/confirm')) { update = { ...update, phase: 'awaiting_sessions' }; return response(202, {}); }
      return response(200, { mode: 'local-main', oid, available: true, activationReady: true, update });
    });
    renderModal();
    await screen.findByText(/Uncommitted changes are excluded/);
    fireEvent.click(await screen.findByRole('button', { name: 'Update Now' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Activate update' }));
    expect(postCalls()).toHaveLength(1);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm update' }));
    await screen.findByText(/Waiting for sessions to finish/);
    expect(postCalls().map(([url]) => url)).toEqual(['/api/system/update/local/prepare', '/api/system/update/local/1/confirm']);
    expect(JSON.parse(postCalls()[0][1].body)).toEqual({ expectedOid: oid });
    expect(JSON.parse(postCalls()[1][1].body)).toEqual({ expectedRevision: 2, targetDigest: digest });
  });

  it('never offers a server-only fallback when the pair protocol is unavailable', async () => {
    authenticatedFetch.mockResolvedValue(response(200, { mode: 'local-main', oid: 'a'.repeat(40), available: true,
      activationReady: false, update: { sequence: 2, revision: 3, oid: 'a'.repeat(40), phase: 'prepared', targetDigest: 'b'.repeat(64) } }));
    renderModal();
    const button = await screen.findByRole('button', { name: 'Activate update' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button); expect(postCalls()).toHaveLength(0);
    expect(await screen.findByText(/Local activation is not ready/)).not.toBeNull();
  });
  it('enables development policy explicitly and keeps actual loaded commit distinct', async () => {
    let policy = { mode: 'disabled', revision: 0, available: true };
    authenticatedFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (options?.method === 'PUT') {
        expect(url).toBe('/api/system/update/local/policy');
        expect(JSON.parse(options.body as string)).toEqual({ mode: 'dev-full-auto', expectedRevision: 0 });
        policy = { ...policy, mode: 'dev-full-auto', revision: 1 };
        return response(200, policy);
      }
      return response(200, { mode: 'local-main', oid: 'a'.repeat(40), serverLoadedOid: 'b'.repeat(40),
        available: true, activationReady: true, policy, update: null });
    });
    renderModal();
    const enable = await screen.findByRole('button', { name: 'Enable automatic main updates' });
    expect(authenticatedFetch.mock.calls.filter(([, opts]) => opts?.method === 'PUT')).toHaveLength(0);
    expect(screen.getByText('bbbbbbbbbbbb')).not.toBeNull();
    fireEvent.click(enable);
    await screen.findByRole('button', { name: 'Disable automatic updates' });
    expect(authenticatedFetch.mock.calls.filter(([, opts]) => opts?.method === 'PUT')).toHaveLength(1);
  });

  it('allows disabling an enabled policy when loaded capability is unavailable', async () => {
    authenticatedFetch.mockResolvedValue(response(200, { mode: 'local-main', oid: 'a'.repeat(40), available: false,
      activationReady: false, policy: { mode: 'dev-full-auto', revision: 1, available: false },
      update: { sequence: 1, revision: 3, oid: 'a'.repeat(40), phase: 'awaiting_sessions', authorityKind: 'policy' } }));
    renderModal();
    const disable = await screen.findByRole('button', { name: 'Disable automatic updates' });
    expect((disable as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Activate update' })).toBeNull();
  });

});

describe('VersionUpgradeModal cancel-update button across polling', () => {
  const STATUS_URL = '/api/system/update/jobs/job-1';
  const activeJob = (extra: Record<string, unknown> = {}) => ({
    job: { jobId: 'job-1', state: 'restart_queued', targetVersion: '2.2.0.1', statusUrl: STATUS_URL,
      abandonable: true, abandonBlockedReason: null, ...extra },
  });
  const statusCalls = () => authenticatedFetch.mock.calls.filter(([url]) => url === STATUS_URL).length;
  const STOP = { name: 'Cancel update' };

  beforeEach(() => {
    localStorage.clear();
    authRole = 'owner';
    authenticatedFetch.mockReset();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updaterStrategy: 'atomic-release', updateReady: true },
    })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    authRole = 'owner';
  });

  it('discovery then polls that omit the flag keep the button visible', async () => {
    routeFetch({
      active: () => response(200, activeJob()),
      // The job endpoint predates the abandon fields: it never states them.
      status: () => response(200, { state: 'restart_queued', targetVersion: '2.2.0.1', statusUrl: STATUS_URL }),
    });
    renderModal();
    await screen.findByRole('button', STOP);
    await waitFor(() => expect(statusCalls()).toBeGreaterThanOrEqual(2), { timeout: 6000 });
    expect(screen.getByRole('button', STOP)).not.toBeNull();
  });

  it('an attempt restored from localStorage shows the button once discovery states the flag', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: 'k', jobId: 'job-1', statusUrl: STATUS_URL, targetVersion: '2.2.0.1', createdAt: Date.now(),
    }));
    routeFetch({
      active: () => response(200, activeJob()),
      status: () => response(200, { state: 'restart_queued', targetVersion: '2.2.0.1', statusUrl: STATUS_URL }),
    });
    renderModal();
    await screen.findByRole('button', STOP);
    await waitFor(() => expect(statusCalls()).toBeGreaterThanOrEqual(1));
    expect(screen.getByRole('button', STOP)).not.toBeNull();
  });

  it('a poll that states abandonable:false removes the button', async () => {
    routeFetch({
      active: () => response(200, activeJob()),
      status: () => response(200, { state: 'restart_queued', targetVersion: '2.2.0.1', statusUrl: STATUS_URL,
        abandonable: false, abandonBlockedReason: 'in_flight_restart' }),
    });
    renderModal();
    await waitFor(() => expect(statusCalls()).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(screen.queryByRole('button', STOP)).toBeNull());
  });

  it('shows no button to a non-owner', async () => {
    authRole = 'user';
    routeFetch({ active: () => response(200, activeJob()), status: () => response(200, { state: 'restart_queued', statusUrl: STATUS_URL }) });
    renderModal();
    await waitFor(() => expect(statusCalls()).toBeGreaterThanOrEqual(1));
    expect(screen.queryByRole('button', STOP)).toBeNull();
  });
});

describe('VersionUpgradeModal tidy bottom area (T-2022)', () => {
  const STATUS_URL = '/api/system/update/jobs/tidy-1';
  const PENDING_PHASE_TEXT = 'تجري إعادة تشغيل آمنة تلقائياً فور خلوّ العقدة';

  beforeEach(() => {
    localStorage.clear();
    authRole = 'owner';
    activeLocale = 'ar';
    authenticatedFetch.mockReset();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updaterStrategy: 'git-checkout-v2', updateReady: true },
    })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    authRole = 'owner';
    activeLocale = 'en';
  });

  const serve = (job: Record<string, unknown>) => routeFetch({
    active: () => response(200, { job: { jobId: 'tidy-1', targetVersion: '2.2.0.1', statusUrl: STATUS_URL, ...job } }),
    status: () => response(200, { targetVersion: '2.2.0.1', statusUrl: STATUS_URL, ...job }),
  });

  it('never prints the updater strategy line', async () => {
    serve({ state: 'restart_queued', autoActivate: true, strategy: 'git-checkout-v2' });
    renderModal();
    await screen.findByText('يُفعَّل عند خلوّ العقدة');
    expect(document.body.textContent).not.toContain('استراتيجية التحديث');
    expect(document.body.textContent).not.toContain('git-checkout-v2');
  });

  it('waiting for an idle node: no stuck wording, no duplicated banner, a neutral cancel action', async () => {
    serve({ state: 'restart_queued', autoActivate: true, autoActivation: null, abandonable: true, abandonBlockedReason: null });
    renderModal();
    await screen.findByText('يُفعَّل عند خلوّ العقدة');
    expect(screen.getByRole('button', { name: 'إلغاء التحديث' })).not.toBeNull();
    expect(document.body.textContent).not.toContain('عالق');
    // The plain "will activate automatically" sentence appears once (stage description only).
    expect(screen.queryByRole('status')).toBeNull();
    expect(document.body.textContent!.split(PENDING_PHASE_TEXT)).toHaveLength(2);
    expect(document.body.textContent).not.toContain('سيُفعَّل الإصدار تلقائياً');
  });

  it('a specific wait (live sessions) shows one scheduled notice with the count (ADR-252 S6)', async () => {
    serve({ state: 'restart_queued', autoActivate: true,
      autoActivation: { state: 'waiting_sessions', liveSessions: 2, code: null, deadlineAt: null } });
    renderModal();
    await screen.findByRole('heading', { name: arCommon.versionUpdate.heading.scheduled });
    const waits = document.querySelectorAll('[data-step-tone="wait"]');
    expect(waits).toHaveLength(1);
    expect(waits[0].textContent).toContain('بانتظار 2 جلسات مفتوحة');
  });

  it('waiting_scheduled without a due-soon panel adds no duplicate banner', async () => {
    serve({ state: 'restart_queued', autoActivate: true,
      autoActivation: { state: 'waiting_scheduled', liveSessions: null, code: null, deadlineAt: null,
        scheduledDueSoon: null, scheduledOverride: false } });
    renderModal();
    await screen.findByRole('heading', { name: arCommon.versionUpdate.heading.scheduled });
    // ADR-252 S6: the wait is the one current step, with no banner beside it.
    const waits = document.querySelectorAll('[data-step-tone="wait"]');
    expect(waits).toHaveLength(1);
    expect(waits[0].textContent).toContain(arCommon.versionUpdate.wait.scheduledTitle);
    expect(screen.queryByRole('status')).toBeNull();
    expect(document.body.textContent).not.toContain('سيُفعَّل الإصدار تلقائياً');
  });

  it('cancel action sits in the footer beside Close, the terminal-output toggle above it', async () => {
    serve({ state: 'restart_queued', autoActivate: true, abandonable: true, abandonBlockedReason: null });
    renderModal();
    const cancel = await screen.findByRole('button', { name: 'إلغاء التحديث' });
    const footer = cancel.closest('footer') as HTMLElement;
    expect(within(footer).getByRole('button', { name: 'إغلاق' })).not.toBeNull();
    const toggle = screen.getByRole('button', { name: 'مخرجات الطرفية' });
    expect(footer.contains(toggle)).toBe(false);
  });

  it('shows the missing protocol warning before starting an update', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {})));
    routeFetch({});
    renderModal();
    expect(await screen.findByText(arCommon.versionUpdate.blockedReasons.protocol_unavailable)).not.toBeNull();
  });

  it('omits the missing protocol warning when a resumed update has succeeded', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {})));
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: 'k', jobId: 'tidy-1', statusUrl: STATUS_URL, targetVersion: '2.2.0.1', createdAt: Date.now(),
    }));
    serve({ state: 'activated', abandonable: false, abandonBlockedReason: 'terminal' });
    renderModal();
    await screen.findByRole('button', { name: 'إعادة تحميل' });
    expect(screen.getByRole('button', { name: /9 خطوات مكتملة/ })).not.toBeNull();
    expect(screen.queryByText(arCommon.versionUpdate.blockedReasons.protocol_unavailable)).toBeNull();
  });

  it('success state: reload button, no cancel action, no resumed note, no strategy line', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: 'k', jobId: 'tidy-1', statusUrl: STATUS_URL, targetVersion: '2.2.0.1', createdAt: Date.now(),
    }));
    serve({ state: 'activated', abandonable: false, abandonBlockedReason: 'terminal' });
    renderModal();
    await screen.findByRole('button', { name: 'إعادة تحميل' });
    expect(screen.queryByRole('button', { name: 'إلغاء التحديث' })).toBeNull();
    // The done frame stays quiet: the console sits behind the opened step list.
    expect(screen.queryByRole('button', { name: 'مخرجات الطرفية' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /9 خطوات مكتملة/ }));
    expect(screen.getByRole('button', { name: 'مخرجات الطرفية' })).not.toBeNull();
    expect(document.body.textContent).not.toContain('استراتيجية التحديث');
    expect(document.body.textContent).not.toContain('عالق');
  });

});

/**
 * B-1448 coherence (owner 2026-11-24): "at any moment I look at this screen I
 * don't want contradictory messages". Every pair of lines that can be shown
 * together in the restart_queued stepper must agree with each other.
 */
describe('VersionUpgradeModal never shows contradictory lines (B-1448)', () => {
  const SNAP_A = 'a'.repeat(32);
  const SNAP_B = 'b'.repeat(32);
  const SNAP_C = 'c'.repeat(32);
  const CLOSE_URL = '/api/system/update/jobs/term-1/close-terminals';
  const terminals = (count: number, snapshot: string) => ({
    count, attached: count, detached: 0, usernames: ['Nader'], detachedClosesAt: null, snapshot,
  });
  const queuedJob = (autoActivation: Record<string, unknown> | null, extra: Record<string, unknown> = {}) => ({
    state: 'restart_queued', targetVersion: '1.45.0.0', strategy: 'git-checkout-v2', autoActivate: true,
    activationTargetDigest: 'd'.repeat(64), retryAfterMs: 500, autoActivation, ...extra,
  });
  const waitingTerminals = (count: number, snapshot: string) => queuedJob({
    state: 'waiting_terminals', code: 'open_terminals', liveSessions: 0, openTerminals: terminals(count, snapshot),
  });

  /** The status poll serves `status.current`; every close POST answers `close`. */
  function serve(status: { current: Record<string, unknown> }, close: () => Response = () => response(500, {})) {
    authenticatedFetch.mockImplementation(async (url: string) => {
      if (url === '/api/system/update/jobs/active') return response(200, { job: null });
      if (url === PREFLIGHT_URL) return CLEAR_PREFLIGHT();
      if (url === CLOSE_URL) return close();
      return response(200, status.current);
    });
  }

  async function closeOne(label: RegExp) {
    fireEvent.click(await screen.findByRole('button', { name: label }));
    fireEvent.click(within(screen.getByRole('group')).getByRole('button', { name: label }));
  }

  beforeEach(() => {
    localStorage.clear();
    authenticatedFetch.mockReset();
    authRole = 'owner';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updaterStrategy: 'atomic-release', updateReady: true },
    })));
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: '9a844646-ff69-4db1-9fbc-bccb7688cccb', jobId: 'term-1',
      statusUrl: '/api/system/update/jobs/term-1', targetVersion: '1.45.0.0', createdAt: Date.now(),
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    activeLocale = 'en';
    authRole = 'owner';
  });

  it('the owner\'s screen: after the close, a poll still carrying the closed set never shows "waiting" beside "closed" (ar)', async () => {
    activeLocale = 'ar';
    // The activator's cached reading keeps the closed set until its next tick settles.
    serve({ current: waitingTerminals(1, SNAP_A) },
      () => response(200, { jobId: 'term-1', status: 'closed', closed: 1, remaining: 0, activation: 'triggered' }));
    renderModal();
    const waiting = (await screen.findByText('بانتظار إغلاق 1 طرفية مفتوحة')).closest('li') as HTMLElement;
    expect(waiting.textContent).toContain('أصحابها: Nader');
    await closeOne(/أغلق 1 طرفية وحدّث/);
    expect(await screen.findByText(/أُغلقت 1 طرفية/)).not.toBeNull();
    // Let a few polls land with the same (now stale) set.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(screen.queryByText(/بانتظار إغلاق/)).toBeNull();
    // The step says "activates when the node is idle"; the result must not say "starting now".
    expect(document.body.textContent).not.toContain('يبدأ التحديث الآن');
  }, 10_000);

  it('the close result never claims the update is starting while the step still waits for an idle node (en)', async () => {
    serve({ current: waitingTerminals(2, SNAP_A) },
      () => response(200, { jobId: 'term-1', status: 'closed', closed: 2, remaining: 0, activation: 'triggered' }));
    renderModal();
    await closeOne(/Close 2 terminals and update/);
    const line = await screen.findByText(/^Closed 2 terminals\./);
    expect(line.textContent).toMatch(/safe restart starts as soon as the server confirms the node is idle/);
    expect(screen.queryByText(/The update is starting/)).toBeNull();
    expect(screen.queryByText(/Waiting for 2 open terminal/)).toBeNull();
  });

  it('a new set after the close drops the old result and shows only the server\'s new wait', async () => {
    const status = { current: waitingTerminals(2, SNAP_A) };
    serve(status, () => response(200, { jobId: 'term-1', status: 'closed', closed: 2, remaining: 0, activation: 'triggered' }));
    renderModal();
    await closeOne(/Close 2 terminals and update/);
    await screen.findByText(/^Closed 2 terminals\./);
    status.current = waitingTerminals(3, SNAP_B);
    expect(await screen.findByText(/Waiting for 3 open terminal/, undefined, { timeout: 3000 })).not.toBeNull();
    expect(screen.queryByText(/^Closed 2 terminals/)).toBeNull();
    expect(screen.getByRole('button', { name: /Close 3 terminals and update/ })).not.toBeNull();
  });

  it('a partial close keeps only lines that agree on how many terminals are still open', async () => {
    const status = { current: waitingTerminals(3, SNAP_A) };
    serve(status, () => response(200, { jobId: 'term-1', status: 'closed', closed: 2, remaining: 1, activation: 'triggered' }));
    renderModal();
    await closeOne(/Close 3 terminals and update/);
    expect(await screen.findByText(/Closed 2 terminals, but 1 are still open/)).not.toBeNull();
    // The poll still shows the pre-close set of 3: its banner is stale.
    expect(screen.queryByText(/Waiting for 3 open terminal/)).toBeNull();
    // The poll catches up with the one left: both lines say 1.
    status.current = waitingTerminals(1, SNAP_C);
    expect(await screen.findByText(/Waiting for 1 open terminal/, undefined, { timeout: 3000 })).not.toBeNull();
    expect(screen.getByText(/Closed 2 terminals, but 1 are still open/)).not.toBeNull();
    // A different count than the close reported: the old partial result goes.
    status.current = waitingTerminals(2, SNAP_B);
    expect(await screen.findByText(/Waiting for 2 open terminal/, undefined, { timeout: 3000 })).not.toBeNull();
    expect(screen.queryByText(/but 1 are still open/)).toBeNull();
  });

  it('a specific hold is the one current step: no generic "activates when idle" line beside it', async () => {
    serve({ current: waitingTerminals(1, SNAP_A) });
    renderModal();
    const step = (await screen.findByText(/Waiting for 1 open terminal/)).closest('li') as HTMLElement;
    expect(step.getAttribute('aria-current')).toBe('step');
    expect(document.querySelectorAll('[aria-current="step"]')).toHaveLength(1);
    expect(screen.queryByText('Activating when the node is idle')).toBeNull();
    expect(screen.queryByText(/runs automatically once no session is live/)).toBeNull();
  });

  it('the plain automatic step still names every hold it can meet (sessions, terminals, scheduled messages)', async () => {
    serve({ current: queuedJob(null) });
    renderModal();
    const step = (await screen.findByText('Activating when the node is idle')).closest('li') as HTMLElement;
    expect(step.textContent).toMatch(/session/);
    expect(step.textContent).toMatch(/terminal/);
    expect(step.textContent).toMatch(/scheduled message/);
  });

  it.each([
    ['expired', { state: 'expired', code: 'auto_activate_deadline', liveSessions: null }],
    ['a terminal refusal', { state: 'refused', code: 'gate_failed', liveSessions: null, terminal: true }],
  ])('%s: the step no longer claims it activates automatically', async (_label, autoActivation) => {
    serve({ current: queuedJob(autoActivation) });
    renderModal();
    await screen.findByText(/onfirm activation again in this dialog/);
    expect(screen.queryByText('Activating when the node is idle')).toBeNull();
    expect(screen.queryByText(/runs automatically/)).toBeNull();
    expect(screen.getByText('Awaiting your safe restart')).not.toBeNull();
  });

  it('a manual activation step never sends the owner to the command board while the box says "in this dialog"', async () => {
    serve({ current: queuedJob(null, { autoActivate: false }) });
    renderModal();
    await screen.findByText(/Confirm activation in this dialog/);
    expect(screen.queryByText(/command board/)).toBeNull();
  });

  it('the stage label and the percent use the same basis: stage 6 of 9 has 5 of 9 stages done', async () => {
    // ADR-252 S6: a terminal wait reads as scheduled (no percent), so a lock wait carries the stage.
    serve({ current: queuedJob({ state: 'waiting_sessions', code: 'update_lock_contended', liveSessions: null }) });
    renderModal();
    await screen.findByText(/Step 6 of 9/);
    expect(screen.getByText('56%')).not.toBeNull();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('56');
  });
});
