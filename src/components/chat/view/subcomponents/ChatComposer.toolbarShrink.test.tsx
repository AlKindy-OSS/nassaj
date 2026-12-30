/**
 * Composer toolbar overlap — T-910 keeps every child of the tools row at its
 * content width and lets the row scroll instead. A child that can shrink (the
 * context ring wrapper was `min-w-0`) collapses to 0px once the row overflows
 * while its fixed 32px ring still paints, so it lands on the next control
 * (the clear-input button at sm+ with text typed, measured 15px on a 720px
 * phone). Real overlap is verified in the browser; this pins the invariant.
 *
 * Run: NODE_ENV=test npx vitest run src/components/chat/view/subcomponents/ChatComposer.toolbarShrink.test.tsx
 */

import { createRef } from 'react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';


import { __resetHarnessAvailabilityStore, applyHarnessAvailabilityResponse } from '../../../../stores/harnessAvailabilityStore';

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


afterEach(() => {
  cleanup();
  __resetHarnessAvailabilityStore();
});

describe('DSH toolbar model selection', () => {
  it('uses the open-chat selector only when the host supplies a verified selection', () => {
    const base = props({ displayProvider: 'dsh', sessionId: 'cloud', sessionCurrentModel: 'deepseek-v4-flash',
      providerModelCatalog: { dsh: { OPTIONS: [{ value: 'deepseek-v4-pro', label: 'Pro' }], DEFAULT: 'deepseek-v4-pro' } } });
    const { rerender } = render(<ChatComposer {...base} />);
    const trigger = () => screen.queryByRole('button', { name: 'inlineModelSwitcher.ariaLabel' });
    expect(trigger()).toBeNull();
    rerender(<ChatComposer {...base} onChangeSessionModel={vi.fn()} />);
    expect(trigger()).toBeTruthy();
    rerender(<ChatComposer {...base} sessionId={null} onChangeSessionModel={vi.fn()} />);
    expect(trigger()).toBeNull();
  });
});

it('hands the model switcher the read it makes when opened (B-2133)', () => {
  const onRefreshProviderModels = vi.fn(async () => {});
  render(<ChatComposer {...props({
    sessionId: 'open', sessionCurrentModel: 'sonnet', onChangeSessionModel: vi.fn(), onRefreshProviderModels,
    providerModelCatalog: { claude: { OPTIONS: [{ value: 'sonnet', label: 'Sonnet' }], DEFAULT: 'sonnet' } },
  })} />);
  expect(onRefreshProviderModels).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'inlineModelSwitcher.ariaLabel' }));
  expect(onRefreshProviderModels).toHaveBeenCalledOnce();
});

describe('execution limits in the composer', () => {
  it.each(['codex', 'claude', 'antigravity', 'dsh', 'opencode'])('opens separately from %s permissions', (displayProvider) => {
    applyHarnessAvailabilityResponse({
      enabled: ['antigravity'], default: 'antigravity', revision: 1,
      antigravityPermissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    });
    const onModeSwitch = vi.fn();
    render(<ChatComposer {...props({ displayProvider, onModeSwitch })} />);
    const info = screen.getByRole('button', { name: 'executionLimits.title' });
    fireEvent.click(info);
    expect(screen.getByText('executionLimits.unverified')).toBeTruthy();
    expect(onModeSwitch).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(info.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: /input.clickToChangeMode/ }));
    expect(onModeSwitch).toHaveBeenCalledOnce();
  });
});

describe('ChatComposer tools row (T-910 overlap invariant)', () => {
  // A flex item's `min-width: auto` stops it shrinking below its content only while
  // its own overflow is visible. With `overflow` other than visible (`overflow-hidden`,
  // and `truncate`, which sets it) the automatic minimum resolves to 0, exactly like an
  // explicit `min-w-0`. Any such child without `shrink-0` collapses once the row
  // overflows while its painted content (a fixed-size icon or ring) lands on the next
  // control. So every direct child that can reach a zero minimum must pin shrink-0.
  const ZERO_MIN = ['min-w-0', 'truncate', 'overflow-hidden', 'overflow-clip', 'overflow-auto', 'overflow-x-hidden', 'overflow-x-auto'];
  const PINNED = ['shrink-0', 'flex-shrink-0'];

  it('lets no tools-row child shrink below its content (zero-min child without shrink-0)', () => {
    const { container } = render(
      <ChatComposer {...props({ hasInput: true, input: 'hello', tokenBudget: { used: 7000, total: 200000 } })} />,
    );
    const tools = container.querySelector('[data-slot="prompt-input-tools"]');
    expect(tools).not.toBeNull();
    const shrinkable = [...(tools as HTMLElement).children]
      .filter((child) => ZERO_MIN.some((cls) => child.classList.contains(cls)))
      .filter((child) => !PINNED.some((cls) => child.classList.contains(cls)))
      .map((child) => child.outerHTML.slice(0, 80));
    expect(shrinkable).toEqual([]);
  });

  it('marks the row for the edge fade and starts with no faded edge when nothing is hidden', () => {
    const { container } = render(<ChatComposer {...props()} />);
    const tools = container.querySelector('[data-slot="prompt-input-tools"]') as HTMLElement;
    expect(tools.classList.contains('composer-tools-fade')).toBe(true);
    // jsdom has no layout: scrollWidth === clientWidth, so neither edge hides controls.
    expect(tools.hasAttribute('data-fade-start')).toBe(false);
    expect(tools.hasAttribute('data-fade-end')).toBe(false);
  });
});
