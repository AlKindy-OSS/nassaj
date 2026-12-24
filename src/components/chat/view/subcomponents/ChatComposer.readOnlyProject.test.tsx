/**
 * T-2278 / ADR-282: whoever was not added to the project gets a notice asking to be added instead
 * of the message box; a running turn's status stays visible to them.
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

describe('ChatComposer in a project the viewer only reads', () => {
  it('shows the notice instead of the message box', () => {
    const { container } = render(<ChatComposer {...props({ readOnlyProject: true })} />);
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('button[type="submit"]')).toBeNull();
    const notice = container.querySelector('[data-project-read-only]');
    expect(notice?.getAttribute('role')).toBe('status');
    expect(notice?.textContent).toContain('projectReadOnly.notice');
    expect(notice?.textContent).toContain('projectReadOnly.next');
  });

  it('keeps the message box for everyone else', () => {
    const { container } = render(<ChatComposer {...props()} />);
    expect(container.querySelector('textarea')).not.toBeNull();
    expect(container.querySelector('[data-project-read-only]')).toBeNull();
  });
});
