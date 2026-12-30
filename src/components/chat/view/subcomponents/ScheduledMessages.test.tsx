import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetHarnessAvailabilityStore, applyHarnessAvailabilityResponse } from '../../../../stores/harnessAvailabilityStore';
import type { ScheduledMessage } from '../../hooks/useScheduledMessages';
import { useUiPreferences } from '../../../../hooks/useUiPreferences';
import QuickSettingsContent from '../../../quick-settings-panel/view/QuickSettingsContent';

import { ScheduleMessageButton, ScheduleMessageDialog, ScheduledMessagesPanel } from './ScheduledMessages';

vi.mock('../../../quick-settings-panel/view/ClaudeUsageSection', () => ({ default: () => null }));
vi.mock('../../../quick-settings-panel/view/SubscriptionsSection', () => ({ default: () => null }));
vi.mock('../../../../contexts/ThemeContext', () => ({ useTheme: () => ({ themeMode: 'light' }) }));
vi.mock('../../../../shared/view/ui/LanguageSelector', () => ({ default: () => null }));

function ScheduleControls() {
  const { preferences, setPreference } = useUiPreferences();
  return <>
    <QuickSettingsContent isDarkMode={false} isOpen preferences={preferences}
      onPreferenceChange={setPreference} enterBehavior="auto" onEnterBehaviorChange={vi.fn()} enterAutoSends />
    <ScheduleMessageButton disabled={false} onClick={vi.fn()} />
  </>;
}

let testLanguage = 'en';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => values?.value ? `${key}:${values.value}` : key,
    i18n: { language: testLanguage },
  }),
}));

describe('scheduled messages UI', () => {
  beforeEach(() => {
    vi.useRealTimers();
    testLanguage = 'en';
  });
  afterEach(cleanup);

  it('hides and restores the schedule button from quick settings and saves the choice', () => {
    render(<ScheduleControls />);
    const button = () => screen.queryByRole('button', { name: 'scheduled.open' });
    expect(button()).toBeTruthy();
    const toggle = screen.getByText('quickSettings.hideSchedulingTools');
    fireEvent.click(toggle);
    expect(button()).toBeNull();
    expect(JSON.parse(localStorage.getItem('uiPreferences')!).hideSchedulingTools).toBe(true);
    fireEvent.click(toggle);
    expect(button()).toBeTruthy();
  });

  const failed: ScheduledMessage = {
    id: 'old', sessionId: 's1', content: 'تابع المهمة', status: 'failed',
    scheduledFor: new Date(Date.now() - 3_600_000).toISOString(), attempts: 1, maxAttempts: 3,
    lastErrorCode: 'unsupported_effort', sentAt: null, createdAt: '', updatedAt: '',
    provider: 'codex', options: { effort: 'max', coordinationLevel: 'delegate_review', mode: 'agent' },
  };

  it('allows an existing schedule to return to the current session without losing settings', () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const message = { ...failed, status: 'pending' as const, scheduledFor: new Date(Date.now() + 3600000).toISOString(),
      options: { sessionTarget: 'new', model: 'saved', excerptInclude: ['id'] } };
    render(<ScheduleMessageDialog open message={message} initialContent="" onOpenChange={vi.fn()} busy={false} onSave={onSave} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'scheduled.newSession' }));
    fireEvent.click(screen.getByRole('button', { name: 'scheduled.saveChanges' }));
    expect(onSave).toHaveBeenCalledWith(message.content, expect.any(String), { ...message.options, sessionTarget: 'current' });
  });

  it('opens correction from the conversation instead of submitting an invalid retry', () => {
    const onEdit = vi.fn();
    const onRetry = vi.fn();
    render(<ScheduledMessagesPanel messages={[failed]} loading={false} busyId={null} error={null}
      onEdit={onEdit} onRetry={onRetry} onCancel={vi.fn()} onRefresh={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'scheduled.retry' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'scheduled.fixOptions' }));
    expect(onEdit).toHaveBeenCalledWith(failed);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it.each([
    ['opencode', 'medium', ['auto']],
    ['antigravity', 'medium', ['auto']],
    ['codex', 'max', ['auto', 'low', 'medium', 'high', 'xhigh']],
  ] as const)('only offers supported effort replacements for %s when rescheduling', async (provider, effort, choices) => {
    const onSave = vi.fn();
    const kept = { coordinationLevel: 'delegate_review', mode: 'agent', model: 'test-model' };
    const message = { ...failed, provider, options: { ...kept, effort } };
    render(<ScheduleMessageDialog open message={message} initialContent="" busy={false} onOpenChange={vi.fn()} onSave={onSave} />);
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'effortMode.selector.title' });
    expect([...select.options].map(o => o.value)).toEqual(['', ...choices]);
    fireEvent.click(screen.getByRole('button', { name: 'scheduled.presets.15m' }));
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'scheduled.reschedule' });
    expect(save.disabled).toBe(true);
    const choice = choices.at(-1);
    fireEvent.change(select, { target: { value: choice } });
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(save);
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(failed.content, expect.any(String),
      choice === 'auto' ? kept : { ...kept, effort: choice }));
  });

  // B-2043: the picker offers exactly the composer bar's modes for the harness.
  it('asks a saved Codex plan schedule to pick one of the modes the Codex composer offers', async () => {
    const onSave = vi.fn();
    const kept = { mode: 'agent', model: 'test-model' };
    const message = { ...failed, lastErrorCode: 'unsupported_permission_mode', options: { ...kept, permissionMode: 'plan' } };
    render(<ScheduleMessageDialog open message={message} initialContent="" busy={false} onOpenChange={vi.fn()} onSave={onSave} />);
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'codex.permissionMode' });
    expect([...select.options].map(o => o.value)).toEqual(['', 'default', 'acceptEdits', 'bypassPermissions']);
    expect(select.options[0].textContent).toBe('scheduled.replaceValue:codex.modes.plan');
    const retry = screen.getByRole<HTMLButtonElement>('button', { name: 'scheduled.retryNow' });
    expect(retry.disabled).toBe(true);
    fireEvent.change(select, { target: { value: 'acceptEdits' } });
    fireEvent.click(retry);
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(failed.content, undefined, { ...kept, permissionMode: 'acceptEdits' }));
  });

  it('blocks a pending Codex plan schedule in the panel until it is corrected', () => {
    const pending = { ...failed, status: 'pending' as const, lastErrorCode: null,
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(), options: { permissionMode: 'plan' } };
    render(<ScheduledMessagesPanel messages={[pending]} loading={false} busyId={null} error={null}
      onEdit={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()} onRefresh={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'scheduled.fixOptions' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'scheduled.edit' })).toBeNull();
  });

  it('keeps a Claude schedule saved with bypass permissions as it is', () => {
    const message = { ...failed, provider: 'claude', options: { permissionMode: 'bypassPermissions' } };
    render(<ScheduleMessageDialog open message={message} initialContent="" busy={false} onOpenChange={vi.fn()} onSave={vi.fn()} />);
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('names an unsupported permission mode when the server refuses the save', async () => {
    const onSave = vi.fn(async () => { throw new Error('unsupported_permission_mode'); });
    render(<ScheduleMessageDialog open message={null} initialContent="تابع" busy={false} onOpenChange={vi.fn()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'scheduled.presets.1h' }));
    fireEvent.click(screen.getByRole('button', { name: 'scheduled.schedule' }));
    expect((await screen.findByRole('alert')).textContent).toContain('scheduled.errors.unsupportedPermissionMode');
  });

  it('preserves supported DSH effort and only asks for coordination', () => {
    const onSave = vi.fn();
    const message = { ...failed, provider: 'dsh', options: { coordinationLevel: 'delegate', effort: 'high' } };
    render(<ScheduleMessageDialog open message={message} initialContent="" busy={false} onOpenChange={vi.fn()} onSave={onSave} />);
    const select = screen.getByRole('combobox');
    fireEvent.change(select, { target: { value: 'direct' } });
    fireEvent.click(screen.getByRole('button', { name: 'scheduled.retryNow' }));
    expect(onSave).toHaveBeenCalledWith(failed.content, undefined, { coordinationLevel: 'direct', effort: 'high' });
  });

  it('keeps unreadable messages available to copy and cancel without allowing retry or edit', () => {
    const message = { ...failed, options: {}, invalidOptions: true };
    const onCancel = vi.fn();
    render(<ScheduledMessagesPanel messages={[message]} loading={false} busyId={null} error={null}
      onEdit={vi.fn()} onRetry={vi.fn()} onCancel={onCancel} onRefresh={vi.fn()} />);
    expect(screen.getByText('scheduled.unreadableOptions')).toBeTruthy();
    expect(screen.getByText(failed.content)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'scheduled.retry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'scheduled.edit' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'scheduled.cancel' }));
    expect(onCancel).toHaveBeenCalledWith(failed.id);
  });

  it('creates a local preset as an ISO timestamp and keeps the message text', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onOpenChange = vi.fn();
    render(<ScheduleMessageDialog open message={null} initialContent="Follow up" busy={false} onOpenChange={onOpenChange} onSave={onSave} />);

    expect(screen.getByRole('dialog', { name: 'scheduled.title' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'scheduled.presets.1h' }));
    fireEvent.click(screen.getByRole('button', { name: 'scheduled.schedule' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toBe('Follow up');
    expect(new Date(onSave.mock.calls[0][1]).toISOString()).toBe(onSave.mock.calls[0][1]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('shows pending and failed rows with accessible edit, retry, and cancel actions', () => {
    const onEdit = vi.fn();
    const onRetry = vi.fn();
    const onCancel = vi.fn();
    render(<ScheduledMessagesPanel messages={[
      { id: 'pending-1', sessionId: 's1', content: 'First', options: {}, scheduledFor: new Date(Date.now() + 3_600_000).toISOString(), status: 'pending', attempts: 0, maxAttempts: 3, lastErrorCode: null, sentAt: null, createdAt: '', updatedAt: '' },
      { id: 'failed-1', sessionId: 's1', content: 'Second', options: {}, scheduledFor: new Date(Date.now() + 7_200_000).toISOString(), status: 'failed', attempts: 3, maxAttempts: 3, lastErrorCode: 'PROVIDER_BUSY', sentAt: null, createdAt: '', updatedAt: '' },
    ]} loading={false} busyId={null} error={null} onEdit={onEdit} onRetry={onRetry} onCancel={onCancel} onRefresh={() => undefined} />);

    expect(screen.getByText('First')).toBeTruthy();
    expect(screen.getByText('Second')).toBeTruthy();
    expect(screen.getByText('PROVIDER_BUSY').tagName).toBe('BDI');
    expect(screen.getByText('PROVIDER_BUSY').parentElement?.textContent).not.toContain('[object Object]');
    fireEvent.click(screen.getAllByRole('button', { name: 'scheduled.edit' })[0]);
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'pending-1' }));
    fireEvent.click(screen.getByRole('button', { name: 'scheduled.retry' }));
    expect(onRetry).toHaveBeenCalledWith('failed-1');
    fireEvent.click(screen.getAllByRole('button', { name: 'scheduled.cancel' })[0]);
    expect(onCancel).toHaveBeenCalledWith('pending-1');
  });

  it('explains an invalid time inline while the save action is disabled', () => {
    render(<ScheduleMessageDialog open message={null} initialContent="Follow up" busy={false} onOpenChange={() => undefined} onSave={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('scheduled.date'), { target: { value: '2000-01-01' } });

    expect(screen.getByRole('alert').textContent).toContain('scheduled.errors.tooSoon');
    expect(screen.getByRole('button', { name: 'scheduled.schedule' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByLabelText('scheduled.date').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByLabelText('scheduled.date').getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id);
  });

  it('associates the dialog description and empty-content error with their controls', () => {
    render(<ScheduleMessageDialog open message={null} initialContent="" busy={false} onOpenChange={() => undefined} onSave={vi.fn()} />);
    const dialog = screen.getByRole('dialog');
    expect(document.getElementById(dialog.getAttribute('aria-describedby') ?? '')?.textContent).toBe('scheduled.description');
    fireEvent.change(screen.getByLabelText('scheduled.message'), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText('scheduled.message'), { target: { value: '' } });
    const message = screen.getByLabelText('scheduled.message');
    expect(message.getAttribute('aria-invalid')).toBe('true');
    expect(message.getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id);
  });

  it('keeps the dialog open and announces a save failure', async () => {
    const onOpenChange = vi.fn();
    render(<ScheduleMessageDialog open message={null} initialContent="Follow up" busy={false} onOpenChange={onOpenChange} onSave={vi.fn().mockRejectedValue(new Error('offline'))} />);

    fireEvent.click(screen.getByRole('button', { name: 'scheduled.presets.15m' }));
    fireEvent.click(screen.getByRole('button', { name: 'scheduled.schedule' }));

    expect((await screen.findByRole('alert')).textContent).toContain('scheduled.errors.save');
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('uses RTL dialog direction for Arabic while preserving the narrow-screen layout', () => {
    testLanguage = 'ar-SA';
    render(<ScheduleMessageDialog open message={null} initialContent="تابع المهمة" busy={false} onOpenChange={() => undefined} onSave={vi.fn()} />);

    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('dir')).toBe('rtl');
    expect(dialog.className).toContain('w-[calc(100vw-1rem)]');
    expect(screen.getByLabelText('scheduled.message').getAttribute('dir')).toBe('auto');
  });

  // B-2043 (owner 2026-12-17): a schedule runs unattended, so its permission mode is always shown.
  const modeChip = (root: ParentNode = document) => root.querySelector<HTMLElement>('[data-scheduled-permission-mode]');

  it.each([
    ['bypassPermissions', true],
    ['auto', true],
    ['acceptEdits', false],
    ['default', false],
  ] as const)('shows the %s mode on the scheduled row with the composer bar label', (permissionMode, warns) => {
    const pending = { ...failed, status: 'pending' as const, lastErrorCode: null, provider: 'claude', options: { mode: 'agent', permissionMode } };
    render(<ScheduledMessagesPanel messages={[pending]} loading={false} busyId={null} error={null}
      onEdit={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()} onRefresh={vi.fn()} />);
    const chip = modeChip(screen.getByRole('article'));
    expect(chip?.dataset.scheduledPermissionMode).toBe(permissionMode);
    expect(chip?.textContent).toBe(`scheduled.permissionMode.label: codex.modes.${permissionMode}`);
    expect(chip?.querySelector('.sr-only')?.textContent).toBe('scheduled.permissionMode.label: ');
    expect(chip?.className.includes('text-warning')).toBe(warns);
    expect(chip?.dataset.unattendedRisk).toBe(warns ? 'true' : undefined);
  });

  it('labels an older schedule without a stored mode as the default mode', () => {
    const pending = { ...failed, status: 'pending' as const, lastErrorCode: null, provider: 'claude', options: { mode: 'agent' } };
    render(<ScheduledMessagesPanel messages={[pending]} loading={false} busyId={null} error={null}
      onEdit={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()} onRefresh={vi.fn()} />);
    expect(modeChip()?.textContent).toContain('codex.modes.default');
  });

  it('shows the composer mode a new schedule will run with and warns for bypass', () => {
    render(<ScheduleMessageDialog open message={null} initialContent="Follow up" permissionMode="bypassPermissions" busy={false} onOpenChange={vi.fn()} onSave={vi.fn()} />);
    const dialog = screen.getByRole('dialog');
    const chip = modeChip(dialog);
    expect(chip?.dataset.scheduledPermissionMode).toBe('bypassPermissions');
    expect(chip?.textContent).toContain('codex.modes.bypassPermissions');
    expect(chip?.className).toContain('text-warning');
    expect(screen.getByText('scheduled.permissionMode.unattendedWarning')).toBeTruthy();
  });

  it('shows a calm default-mode label without a warning on a new schedule', () => {
    render(<ScheduleMessageDialog open message={null} initialContent="Follow up" permissionMode="default" busy={false} onOpenChange={vi.fn()} onSave={vi.fn()} />);
    expect(modeChip()?.textContent).toContain('codex.modes.default');
    expect(modeChip()?.className).not.toContain('text-warning');
    expect(screen.queryByText('scheduled.permissionMode.unattendedWarning')).toBeNull();
  });

  // ADR-275 S12: OpenCode and DSH have no classifier, so auto stops to ask there.
  it.each([['opencode', false], ['dsh', false], ['claude', true]] as const)('auto on %s: says it will not stop to ask = %s', (provider, unattended) => {
    render(<ScheduleMessageDialog open message={null} provider={provider} initialContent="Follow up" permissionMode="auto" busy={false} onOpenChange={vi.fn()} onSave={vi.fn()} />);
    expect(screen.queryByText('scheduled.permissionMode.unattendedWarning') !== null).toBe(unattended);
    expect(screen.queryByText('codex.autoAsksLikeDefault') !== null).toBe(!unattended);
    expect(modeChip()?.dataset.unattendedRisk).toBe(unattended ? 'true' : undefined);
    cleanup();
    const pending = { ...failed, status: 'pending' as const, lastErrorCode: null, provider, options: { mode: 'agent', permissionMode: 'auto' } };
    render(<ScheduleMessageDialog open message={pending} initialContent="" busy={false} onOpenChange={vi.fn()} onSave={vi.fn()} />);
    expect(screen.queryByText('scheduled.permissionMode.unattendedWarning') !== null).toBe(unattended);
    cleanup();
    render(<ScheduledMessagesPanel messages={[pending]} loading={false} busyId={null} error={null}
      onEdit={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()} onRefresh={vi.fn()} />);
    expect(modeChip()?.dataset.unattendedRisk).toBe(unattended ? 'true' : undefined);
  });

  it('shows the stored mode when editing, not the composer mode', () => {
    const pending = { ...failed, status: 'pending' as const, lastErrorCode: null, provider: 'claude', options: { mode: 'agent', permissionMode: 'auto' } };
    render(<ScheduleMessageDialog open message={pending} initialContent="" permissionMode="default" busy={false} onOpenChange={vi.fn()} onSave={vi.fn()} />);
    expect(modeChip()?.dataset.scheduledPermissionMode).toBe('auto');
    expect(screen.getByText('scheduled.permissionMode.unattendedWarning')).toBeTruthy();
  });

  it('shows the replacement mode once picked while correcting a Codex plan schedule', () => {
    const message = { ...failed, lastErrorCode: 'unsupported_permission_mode', options: { mode: 'agent', permissionMode: 'plan' } };
    render(<ScheduleMessageDialog open message={message} initialContent="" busy={false} onOpenChange={vi.fn()} onSave={vi.fn()} />);
    expect(modeChip()).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'codex.permissionMode' }), { target: { value: 'bypassPermissions' } });
    expect(modeChip()?.dataset.scheduledPermissionMode).toBe('bypassPermissions');
    expect(screen.getByText('scheduled.permissionMode.unattendedWarning')).toBeTruthy();
  });

  it('describes an action failure as an action failure rather than a load failure', () => {
    render(<ScheduledMessagesPanel messages={[]} loading={false} busyId={null} error="request_failed" errorKind="action" onEdit={() => undefined} onRetry={() => undefined} onCancel={() => undefined} onRefresh={() => undefined} />);

    expect(screen.getByRole('alert').textContent).toContain('scheduled.errors.save');
  });
});

describe('T-1006 — schedules track the same Antigravity permission choices as chat', () => {
  afterEach(() => { cleanup(); __resetHarnessAvailabilityStore(); });
  it('requires an explicit replacement, and withdraws stale choices when the transport changes', () => {
    const announce = (antigravityPermissionModes?: unknown) => act(() => {
      applyHarnessAvailabilityResponse({ enabled: ['antigravity'], default: 'antigravity', revision: 1, antigravityPermissionModes });
    });
    const message: ScheduledMessage = {
      id: 'a', sessionId: 's1', content: 'تابع المهمة', status: 'failed',
      scheduledFor: new Date(Date.now() - 1000).toISOString(), attempts: 1, maxAttempts: 3,
      lastErrorCode: 'unsupported_permission_mode', sentAt: null, createdAt: '', updatedAt: '',
      provider: 'antigravity', options: { permissionMode: 'plan' },
    };
    const onSave = vi.fn();
    announce(['bypassPermissions']);
    render(<ScheduleMessageDialog open message={message} initialContent="" busy={false} onOpenChange={vi.fn()} onSave={onSave} />);
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'codex.permissionMode' });
    expect([...select.options].map(o => o.value)).toEqual(['', 'bypassPermissions']);
    expect(select.value).toBe('');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'scheduled.retryNow' }).disabled).toBe(true);
    fireEvent.change(select, { target: { value: 'bypassPermissions' } });
    announce();
    expect(screen.queryByRole('combobox')).toBeNull();
    announce(['bypassPermissions']);
    expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('');
    expect(message.options.permissionMode).toBe('plan');
    expect(onSave).not.toHaveBeenCalled();
  });
});
