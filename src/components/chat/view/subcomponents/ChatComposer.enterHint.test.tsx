/**
 * B-1970: the composer hint follows the Enter behaviour resolved for this
 * device (auto on a touch tablet = new line), not the legacy synced mirror.
 */

import { createRef } from 'react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

import ChatComposer from './ChatComposer';

const access = vi.hoisted(() => ({
  role: 'owner' as string | null,
  canUseRaw: true,
  loading: false,
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../../../contexts/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));
vi.mock('../../../auth/context/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useOptionalAuth: () => (access.role ? { user: { role: access.role } } : null),
}));
vi.mock('../../../../hooks/useRawExecConfig', () => ({
  useRawExecConfig: (enabled: boolean) => ({
    canUseRaw: enabled && access.canUseRaw,
    loading: enabled && access.loading,
  }),
}));

const noop = () => {};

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

afterEach(cleanup);

const hint = (container: HTMLElement) => container.querySelector('.chat-input-hint')?.textContent;

describe('ChatComposer Enter hint (B-1970)', () => {
  it('says Ctrl+Enter sends when Enter makes a new line here (touch tablet in auto mode)', () => {
    const { container } = render(<ChatComposer {...props({ enterSends: false })} />);
    expect(hint(container)).toBe('input.hintText.ctrlEnter');
  });

  it('says Enter sends when Enter sends here', () => {
    const { container } = render(<ChatComposer {...props({ enterSends: true })} />);
    expect(hint(container)).toBe('input.hintText.enter');
  });
});
