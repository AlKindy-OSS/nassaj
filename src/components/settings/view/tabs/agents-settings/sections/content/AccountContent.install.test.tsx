/**
 * T-2062 — the maintenance Install button on the missing-CLI banner.
 * RUNNER: vitest (jsdom).
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let role: string = 'owner';
const installState = { current: { status: 'idle', percent: 0, log: [] as string[] } as Record<string, unknown> };
const start = vi.fn();
const cancel = vi.fn();

let language: 'ar' | 'en' = 'ar';
const fetchMock = vi.fn();

type Dict = Record<string, unknown>;
function lookup(key: string): string | undefined {
  const value = key.split('.').reduce<unknown>((node, part) => (node as Dict | undefined)?.[part], language === 'ar' ? arSettings : enSettings);
  return typeof value === 'string' ? value : undefined;
}
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => lookup(key) ?? options?.defaultValue ?? key,
    i18n: { language },
  }),
}));
vi.mock('../../../../../../../utils/api', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
vi.mock('../../../../../../auth/context/AuthContext', () => ({ useOptionalAuth: () => ({ user: { role } }) }));
vi.mock('../../../../../../../hooks/useHarnessInstall', () => ({
  useHarnessInstall: () => ({ state: installState.current, start, cancel }),
}));
vi.mock('../../../../../../quick-settings-panel/hooks/useProviderCycles', () => ({ useProviderCycles: () => ({ status: 'idle' }) }));
vi.mock('./LinkModeSection', () => ({ default: () => null }));

import { offersFor, WINDOWS_CLAUDE_COMMAND, WINDOWS_PATH_COMMAND } from '../../../../../../../hooks/__fixtures__/harnessInstallOffers';
import arSettings from '../../../../../../../i18n/locales/ar/settings.json';
import enSettings from '../../../../../../../i18n/locales/en/settings.json';
import type { AuthStatus } from '../../../../../types/types';

import AccountContent from './AccountContent';

const missing = { installed: false, authenticated: false, loading: false } as unknown as AuthStatus;

type Agent = 'codex' | 'opencode' | 'antigravity' | 'claude' | 'dsh';
const onLogin = vi.fn();
const card = (authStatus: AuthStatus, agent: Agent) => (
  <AccountContent agent={agent} authStatus={authStatus} onLogin={onLogin} onRefreshAuthStatus={() => {}} />
);
const answer = (body: unknown, status = 200) => () => Promise.resolve({ ok: status < 300, status, json: async () => body } as Response);
const offersSettled = () => waitFor(() => expect(screen.queryByText(arSettings.harnessInstall.offer.loading)).toBeNull());

async function mount(authStatus: AuthStatus = missing, agent: Agent = 'codex') {
  const view = render(card(authStatus, agent));
  await offersSettled();
  return view;
}

describe('AccountContent install button', () => {
  beforeEach(() => { role = 'owner'; language = 'ar'; onLogin.mockReset(); fetchMock.mockReset().mockImplementation(answer(offersFor('linux'))); installState.current = { status: 'idle', percent: 0, log: [] }; start.mockReset(); cancel.mockReset(); });
  afterEach(cleanup);

  it.each(['owner', 'admin'])('shows the shared install command and an Install button to %s', async viewer => {
    role = viewer;
    await mount();
    expect(screen.getByText('curl -fsSL https://chatgpt.com/codex/install.sh | sh')).toBeTruthy();
    const button = screen.getByRole('button', { name: /تثبيت/ });
    // Same row as the command and the copy button, after the copy button.
    const row = screen.getByText('curl -fsSL https://chatgpt.com/codex/install.sh | sh').parentElement!;
    const children = Array.from(row.children);
    expect(button.parentElement).toBe(row);
    expect(children.indexOf(button)).toBeGreaterThan(children.indexOf(screen.getByRole('button', { name: 'نسخ الأمر' })));
    expect(screen.queryByTestId('harness-install-progress-codex')).toBeNull();
    fireEvent.click(button);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('hides the button from a member but keeps the copyable command', async () => {
    role = 'member';
    await mount(missing, 'opencode');
    expect(screen.getByText('curl -fsSL https://opencode.ai/install | bash')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'نسخ الأمر' })).toBeTruthy();
    expect(screen.queryByTestId('harness-install-opencode')).toBeNull();
    expect(screen.getByText('التثبيت من هنا متاح للمالك ومدير النظام.')).toBeTruthy();
  });

  it('hides the banner and button unless installed is exactly false', async () => {
    await mount({ ...missing, installed: undefined } as unknown as AuthStatus);
    expect(screen.queryByTestId('harness-install-codex')).toBeNull();
    cleanup();
    await mount({ ...missing, installed: true } as AuthStatus);
    expect(screen.queryByTestId('harness-install-codex')).toBeNull();
  });

  it('disables the button and shows progress + phase while running', async () => {
    installState.current = { status: 'running', phase: 'installing', percent: 42, log: ['line one'] };
    await mount();
    const button = screen.getByRole('button', { name: /جارٍ التثبيت/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    const progress = screen.getByRole('progressbar');
    expect(progress.getAttribute('aria-valuenow')).toBe('42');
    // Feedback sits below the row, outside it.
    expect(button.parentElement!.contains(progress)).toBe(false);
    expect(screen.getByText('line one')).toBeTruthy();
  });

  it('shows the agy command and the same inline Install button to the owner (ADR-215)', async () => {
    await mount(missing, 'antigravity');
    const command = screen.getByText('curl -fsSL https://antigravity.google/cli/install.sh | bash');
    const button = screen.getByTestId('harness-install-antigravity');
    expect(button.parentElement).toBe(command.parentElement);
    fireEvent.click(button);
    expect(start).toHaveBeenCalledTimes(1);
    cleanup();
    role = 'member';
    await mount(missing, 'antigravity');
    expect(screen.queryByTestId('harness-install-antigravity')).toBeNull();
  });

  it('shows the claude command with the inline Install button, and the server-built confirm dialog (ADR-215 B)', async () => {
    await mount(missing, 'claude');
    expect(screen.getByText('curl -fsSL https://claude.ai/install.sh | bash')).toBeTruthy();
    expect(screen.getByTestId('harness-install-claude')).toBeTruthy();
    cleanup();
    installState.current = { status: 'confirming', percent: 0, log: [], required: [
      { kind: 'systemCopy', token: 'tok', expiresAt: Date.now() + 60_000, textEn: 'sys en', textAr: 'نص الخادم', facts: {} },
    ] };
    await mount(missing, 'claude');
    expect(screen.getByText('نص الخادم')).toBeTruthy();
    const confirm = screen.getByRole('button', { name: 'تأكيد' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(confirm);
    expect(start).toHaveBeenCalledWith([{ kind: 'systemCopy', token: 'tok' }]);
    fireEvent.click(screen.getByRole('button', { name: 'إلغاء' }));
    expect(cancel).toHaveBeenCalled();
  });

  it('keeps the confirm dialog up and disabled while the confirmed POST is in flight (qa M3)', async () => {
    installState.current = { status: 'starting', percent: 0, log: [], required: [
      { kind: 'npmRemoval', token: 'tok', expiresAt: Date.now() + 60_000, textEn: 'npm en', textAr: 'سيُزال من ~/.npm-global/lib.', facts: {} },
    ] };
    await mount(missing, 'claude');
    // The path is isolated LTR so the bidi algorithm cannot reorder `~/.` inside Arabic.
    const path = screen.getByText('~/.npm-global/lib');
    expect(path.tagName).toBe('BDI');
    expect(path.getAttribute('dir')).toBe('ltr');
    const confirm = screen.getByRole('button', { name: 'تأكيد' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(start).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: 'إلغاء' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the sentence of the failure code and a retry button', async () => {
    installState.current = { status: 'failed', percent: 30, log: [], errorCode: 'file_held', errorMessage: 'Harness install failed (file_held).', errorMessageAr: 'فشل تحديث الواجهة.' };
    await mount();
    expect(screen.getByRole('alert').textContent).toBe(arSettings.harnessInstall.error.file_held);
    fireEvent.click(screen.getByRole('button', { name: /إعادة المحاولة/ }));
    expect(start).toHaveBeenCalledTimes(1);
  });
});

const succeeded = { status: 'succeeded', phase: 'done', percent: 100, log: [], version: '2.1.358' };

describe('AccountContent install card follows the offer of the computer (ADR-276 D10)', () => {
  beforeEach(() => { role = 'owner'; language = 'ar'; onLogin.mockReset(); fetchMock.mockReset().mockImplementation(answer(offersFor('linux'))); installState.current = { status: 'idle', percent: 0, log: [] }; });
  afterEach(cleanup);
  const buttons = () => screen.queryAllByRole('button').map((button) => button.getAttribute('data-testid') ?? '').filter((id) => id.startsWith('harness-install'));

  it('Windows, Claude: button, the command of Windows and a note that fits it', async () => {
    fetchMock.mockImplementation(answer(offersFor('windows')));
    await mount(missing, 'claude');
    expect(buttons()).toEqual(['harness-install-claude']);
    expect(screen.getByText(WINDOWS_CLAUDE_COMMAND)).toBeTruthy();
    expect(screen.queryByText(/curl/)).toBeNull();
    expect(screen.getByText(arSettings.harnessInstall.info.claude.windowsNote)).toBeTruthy();
    expect(screen.queryByText(WINDOWS_PATH_COMMAND)).toBeNull();
  });

  it.each(['codex', 'antigravity', 'dsh'] as const)('Windows, %s: the reason, no button and no command', async (agent) => {
    fetchMock.mockImplementation(answer(offersFor('windows')));
    await mount(missing, agent);
    expect(screen.getByText(arSettings.harnessInstall.unavailable.not_ready_on_windows)).toBeTruthy();
    expect(buttons()).toEqual([]);
    // Signing in to a program that cannot be here would open a terminal that fails.
    expect(screen.queryByRole('button', { name: 'تسجيل الدخول' })).toBeNull();
    expect(document.querySelector('code')).toBeNull();
  });

  it('macOS, Claude: the reason and the command that works there by hand', async () => {
    fetchMock.mockImplementation(answer(offersFor('macos')));
    await mount(missing, 'claude');
    expect(screen.getByText(arSettings.harnessInstall.unavailable.not_supported_on_macos)).toBeTruthy();
    expect(screen.getByText('curl -fsSL https://claude.ai/install.sh | bash').getAttribute('dir')).toBe('ltr');
    expect(buttons()).toEqual([]);
  });

  it('says that no build fits the processor, in English too', async () => {
    language = 'en';
    fetchMock.mockImplementation(answer(offersFor('linux', { dsh: { install: { state: 'unavailable', reason: 'no_build_for_processor' } } })));
    render(card(missing, 'dsh'));
    expect(await screen.findByText(enSettings.harnessInstall.unavailable.no_build_for_processor)).toBeTruthy();
  });

  it('while the offer loads: neither button nor command nor a reason', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    render(card(missing, 'claude'));
    expect(screen.getByText(arSettings.harnessInstall.offer.loading)).toBeTruthy();
    expect(buttons()).toEqual([]);
    expect(document.querySelector('code')).toBeNull();
  });

  it('when the offer cannot be read: says so, never "unavailable", and retry reads it again', async () => {
    fetchMock.mockImplementation(answer({}, 500));
    await mount(missing, 'claude');
    expect(screen.getByRole('alert').textContent).toBe(arSettings.harnessInstall.offer.failed);
    expect(document.querySelector('code')).toBeNull();
    fetchMock.mockImplementation(answer(offersFor('linux')));
    fireEvent.click(screen.getByRole('button', { name: 'إعادة المحاولة' }));
    expect(await screen.findByTestId('harness-install-claude')).toBeTruthy();
  });

  it('after the install the card stays: version, sign-in as the one next step, then the PATH command', async () => {
    fetchMock.mockImplementation(answer(offersFor('windows')));
    const view = await mount(missing, 'claude');
    installState.current = succeeded;
    view.rerender(card({ ...missing, installed: true } as AuthStatus, 'claude'));
    const result = screen.getByText('2.1.358').closest('p')!;
    expect(result.getAttribute('role')).toBe('status');
    expect(document.activeElement).toBe(result);
    const signIn = screen.getAllByRole('button', { name: 'تسجيل الدخول' });
    expect(signIn).toHaveLength(1);
    fireEvent.click(signIn[0]);
    expect(onLogin).toHaveBeenCalledTimes(1);
    expect(screen.getByText(WINDOWS_PATH_COMMAND).getAttribute('dir')).toBe('ltr');
    expect(screen.getByText(arSettings.harnessInstall.pathCommand)).toBeTruthy();
  });

  it.each([['windows', 'لم يُجب Windows PowerShell.'], ['linux', arSettings.harnessInstall.error.verifier_unavailable]] as const)(
    '%s: a missing signature check names the cause of that system', async (system, sentence) => {
      fetchMock.mockImplementation(answer(offersFor(system)));
      installState.current = { status: 'failed', percent: 10, log: [], errorCode: 'verifier_unavailable', errorMessage: 'No PowerShell.', errorMessageAr: 'لم يُجب Windows PowerShell.' };
      await mount(missing, 'claude');
      expect(screen.getByRole('alert').textContent).toBe(sentence);
    });

  it('hands the focus back to Retry when the install fails', async () => {
    const view = await mount(missing, 'codex');
    screen.getByTestId('harness-install-codex').focus();
    installState.current = { status: 'running', phase: 'downloading', percent: 10, log: [] };
    view.rerender(card(missing, 'codex'));
    // A browser drops the focus of a disabled button; jsdom keeps it.
    (document.activeElement as HTMLElement).blur();
    installState.current = { status: 'failed', percent: 10, log: [], errorCode: 'install_timeout' };
    view.rerender(card(missing, 'codex'));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /إعادة المحاولة/ }));
  });

  it('after the install on Linux: no PATH command; an account that is signed in is not asked again', async () => {
    const view = await mount(missing, 'codex');
    installState.current = succeeded;
    view.rerender(card({ ...missing, installed: true, authenticated: true } as AuthStatus, 'codex'));
    expect(screen.getByText('2.1.358')).toBeTruthy();
    expect(screen.queryByText(arSettings.harnessInstall.pathCommand)).toBeNull();
    expect(screen.queryByText(arSettings.harnessInstall.nextSignIn)).toBeNull();
  });
});
