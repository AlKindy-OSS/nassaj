/**
 * The composer shows, in words, where a send with attachments stands and why
 * a file was refused — never only a console line or a red overlay.
 *
 * Run: NODE_ENV=test npx vitest run src/components/chat/view/subcomponents/ChatComposer.attachmentStatus.test.tsx
 */

import { createRef } from 'react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import ChatComposer from './ChatComposer';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}:${JSON.stringify(options)}` : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../../../contexts/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));
vi.mock('../../../auth/context/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useOptionalAuth: () => ({ user: { role: 'owner' } }),
}));
vi.mock('../../../../hooks/useRawExecConfig', () => ({
  useRawExecConfig: () => ({ canUseRaw: false, loading: false }),
}));

const noop = () => {};
const shot = new File(['x'], 'shot.png', { type: 'image/png' });

const props = (overrides: Partial<ComponentProps<typeof ChatComposer>> = {}) =>
  ({
    pendingPermissionRequests: [],
    handlePermissionDecision: noop,
    handleGrantToolPermission: () => ({ success: true }),
    claudeStatus: null,
    isLoading: false,
    onAbortSession: noop,
    provider: 'claude',
    displayProvider: 'claude',
    permissionMode: 'default',
    onModeSwitch: noop,
    thinkingMode: 'none',
    setThinkingMode: noop,
    composerMode: 'chat',
    setComposerMode: noop,
    agentModeAvailable: false,
    coordinationLevel: 'direct',
    setCoordinationLevel: noop,
    coordinationLevelAvailable: false,
    tokenBudget: null,
    slashCommandsCount: 0,
    onToggleCommandMenu: noop,
    hasInput: false,
    onClearInput: noop,
    onSubmit: noop,
    isDragActive: false,
    attachedImages: [],
    onRemoveImage: noop,
    uploadingImages: new Map(),
    imageErrors: new Map(),
    showFileDropdown: false,
    filteredFiles: [],
    selectedFileIndex: 0,
    onSelectFile: noop,
    filteredCommands: [],
    selectedCommandIndex: 0,
    onCommandSelect: noop,
    onCloseCommandMenu: noop,
    isCommandMenuOpen: false,
    frequentCommands: [],
    attachedFiles: [],
    onRemoveFile: noop,
    uploadingFiles: new Map(),
    fileErrors: new Map(),
    getRootProps: () => ({}),
    getInputProps: () => ({}),
    openImagePicker: noop,
    inputHighlightRef: createRef<HTMLDivElement>(),
    renderInputWithMentions: (text: string) => text,
    textareaRef: createRef<HTMLTextAreaElement>(),
    input: '',
    onInputChange: noop,
    onTextareaClick: noop,
    onTextareaKeyDown: noop,
    onTextareaPaste: noop,
    onTextareaScrollSync: noop,
    onTextareaInput: noop,
    placeholder: 'Type your message',
    isTextareaExpanded: false,
    ...overrides,
  }) as unknown as ComponentProps<typeof ChatComposer>;

afterEach(() => cleanup());

describe('composer attachment status area', () => {
  it('while uploading, the user sees an uploading indicator', () => {
    render(<ChatComposer {...props({ attachedImages: [shot], attachmentSendStatus: { phase: 'uploading' } })} />);
    const region = screen.getByTestId('attachment-send-status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toContain('composer.attachments.uploading');
    expect(screen.getByRole('progressbar')).toBeTruthy();
  });

  it('when the image upload fails, the user sees the step and the reason', () => {
    const onDismiss = vi.fn();
    render(<ChatComposer {...props({
      attachedImages: [shot],
      attachmentSendStatus: { phase: 'failed', step: 'upload', reason: 'HTTP 413 — File too large' },
      onDismissAttachmentAlerts: onDismiss,
    })} />);
    const region = screen.getByTestId('attachment-send-status');
    expect(region.textContent).toContain('composer.attachments.step.upload');
    expect(region.textContent).toContain('HTTP 413 — File too large');
    fireEvent.click(screen.getByRole('button', { name: 'composer.attachments.dismiss' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('a rejected oversized image shows an error even though it was never attached', () => {
    render(<ChatComposer {...props({ imageErrors: new Map([['big.png', 'too large']]) })} />);
    const region = screen.getByTestId('attachment-send-status');
    expect(region.textContent).toContain('big.png');
    expect(region.textContent).toContain('too large');
  });

  it('a disabled Send with an image attached says why (connection lost)', () => {
    render(<ChatComposer {...props({ attachedImages: [shot], isWsConnected: false })} />);
    expect(screen.getByTestId('attachment-send-status').textContent)
      .toContain('composer.attachments.blockedOffline');
  });

  it('a file attached alone enables Send', () => {
    const pdf = new File(['x'], 'a.pdf', { type: 'application/pdf' });
    const { container } = render(<ChatComposer {...props({ attachedFiles: [pdf] })} />);
    const submit = container.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
  });

  it('shows nothing when there is nothing to report', () => {
    render(<ChatComposer {...props()} />);
    expect(screen.getByTestId('attachment-send-status').textContent).toBe('');
  });
});

describe('composer save recovery', () => {
  it('requires an explicit recovery offer, even when the error text matches', () => {
    render(<ChatComposer {...props({ sendError: 'outbox.saveTimedOut' })} />);
    expect(screen.getByRole('alert').textContent).toBe('outbox.saveTimedOut');
    expect(screen.queryByText('outbox.sendWithoutSaving')).toBeNull();
  });

  it('explains the risk in the same alert and invokes only the chosen action', () => {
    const saveRecovery = { retry: vi.fn(), sendDirect: vi.fn() };
    const onSubmit = vi.fn();
    render(<ChatComposer {...props({ sendError: 'outbox.saveTimedOut', saveRecovery, onSubmit })} />);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('outbox.unsavedRisk');
    const [retry, direct] = alert.querySelectorAll('button');
    expect(retry.textContent).toBe('outbox.retrySave');
    expect(direct.textContent).toBe('outbox.sendWithoutSaving');
    fireEvent.click(retry);
    expect(saveRecovery.retry).toHaveBeenCalledOnce();
    expect(saveRecovery.sendDirect).not.toHaveBeenCalled();
    fireEvent.click(direct);
    expect(saveRecovery.sendDirect).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
