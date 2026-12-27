/**
 * T-2203 acceptance — phone composer.
 *
 * Below `sm` the composer keeps one tidy row: the secondary controls (permission
 * mode, chat/agent mode, schedule, clear input) leave the row and live in one
 * "send options" menu, and a thin context bar sits above the composer showing
 * the same reading as the ring. From `sm` up the row is what it was.
 *
 * jsdom has no media queries, so "mobile" and "desktop" are asserted through the
 * responsive classes that decide visibility; the real widths are checked in the
 * browser gate (375px and 1280px, Arabic RTL).
 *
 * Run: NODE_ENV=test npx vitest run src/components/chat/view/subcomponents/ChatComposer.mobileSendOptions.test.tsx
 */

import { createRef } from 'react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { nativeSnapshot } from '../../hooks/contextUsagePresentation.fixtures';

import ChatComposer from './ChatComposer';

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
  useOptionalAuth: () => ({ user: { role: 'owner' } }),
}));
vi.mock('../../../../hooks/useRawExecConfig', () => ({
  useRawExecConfig: () => ({ canUseRaw: true, loading: false }),
}));
vi.mock('../../hooks/useScheduledMessages', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useScheduledMessages: () => ({
    messages: [], loading: false, busyId: null, error: null, errorKind: null,
    refresh: vi.fn(), create: vi.fn(), update: vi.fn(), retry: vi.fn(), cancel: vi.fn(),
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
    sessionId: 's1',
    sessionCurrentModel: 'm1',
    permissionMode: 'acceptEdits',
    onModeSwitch: noop,
    thinkingMode: 'none',
    setThinkingMode: noop,
    composerMode: 'chat',
    setComposerMode: noop,
    agentModeAvailable: true,
    coordinationLevel: 'direct',
    setCoordinationLevel: noop,
    coordinationLevelAvailable: false,
    tokenBudget: {
      contextSnapshot: nativeSnapshot({ provider: 'claude', usedTokens: 86_000, windowTokens: 200_000 }),
    },
    slashCommandsCount: 0,
    onToggleCommandMenu: noop,
    hasInput: true,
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
    input: 'hello',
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

it('keeps the last line visible when the keyboard shrinks a focused draft without moving selections', () => {
  const draft = 'رسالة طويلة\n'.repeat(24);
  const callbacks = new Map<Element, () => void>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: () => void) {}
    observe(el: Element) { callbacks.set(el, this.callback); }
    disconnect() {}
  });
  try {
    const { container } = render(<ChatComposer {...props({ input: draft })} />);
    const field = container.querySelector('textarea')!;
    let height = 300;
    Object.defineProperties(field, {
      clientHeight: { get: () => height },
      scrollHeight: { value: 520 },
    });
    field.focus();
    field.setSelectionRange(draft.length, draft.length);
    callbacks.get(field)?.();
    height = 150;
    callbacks.get(field)?.();
    expect(field.scrollTop).toBeGreaterThanOrEqual(520 - height);
    field.setSelectionRange(4, draft.length);
    field.scrollTop = 10;
    height = 120;
    callbacks.get(field)?.();
    expect(field.scrollTop).toBe(10);
  } finally {
    vi.unstubAllGlobals();
  }
});

/** Visible below `sm` only. */
const isMobileOnly = (el: Element) => el.classList.contains('sm:hidden');
/** Hidden below `sm`, shown from `sm` up — on the control itself or on its own wrapper in the row. */
const isDesktopOnly = (el: Element | null): boolean => {
  for (let node = el; node && node.getAttribute('data-slot') !== 'prompt-input-tools'; node = node.parentElement) {
    if (node.tagName === 'FORM') break;
    const reveals = [...node.classList].some((c) => /^sm:(inline-)?(flex|block)$/.test(c));
    if (node.classList.contains('hidden') && reveals) return true;
  }
  return false;
};

const footer = (container: HTMLElement) =>
  container.querySelector('[data-slot="prompt-input-tools"]')?.parentElement as HTMLElement;

describe('T-2203 phone composer: one send-options menu', () => {
  it('shows a mobile-only send-options trigger', () => {
    render(<ChatComposer {...props()} />);
    const trigger = screen.getByRole('button', { name: 'input.sendOptions.open' });
    expect(isMobileOnly(trigger)).toBe(true);
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
  });

  it('gathers mode, chat/agent mode, schedule and clear into the menu', () => {
    const onModeSwitch = vi.fn();
    const onClearInput = vi.fn();
    const setComposerMode = vi.fn();
    render(<ChatComposer {...props({ onModeSwitch, onClearInput, setComposerMode })} />);
    fireEvent.click(screen.getByRole('button', { name: 'input.sendOptions.open' }));
    const menu = screen.getByRole('menu', { name: 'input.sendOptions.title' });
    const items = within(menu).getAllByRole('menuitem').map((el) => el.textContent);
    expect(items).toEqual([
      expect.stringContaining('codex.modes.acceptEdits'),
      expect.stringContaining('composerMode.chat'),
      expect.stringContaining('scheduled.open'),
      expect.stringContaining('input.clearInput'),
    ]);
    fireEvent.click(within(menu).getByRole('menuitem', { name: /codex\.modes\.acceptEdits/ }));
    expect(onModeSwitch).toHaveBeenCalledTimes(1);
    fireEvent.click(within(menu).getByRole('menuitem', { name: /composerMode\.chat/ }));
    expect(setComposerMode).toHaveBeenCalledWith('agent');
    fireEvent.click(within(menu).getByRole('menuitem', { name: /input\.clearInput/ }));
    expect(onClearInput).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  // ADR-275 S12: OpenCode has no classifier, so its auto mode asks like the default mode.
  it.each([['opencode', 'auto', true], ['dsh', 'auto', true], ['opencode', 'default', false], ['claude', 'auto', false]])(
    'says whether auto asks like default (%s, %s)', (displayProvider, permissionMode, says) => {
      const { container } = render(<ChatComposer {...props({ displayProvider, provider: displayProvider, permissionMode } as never)} />);
      const button = within(footer(container)).getByRole('button', { name: /input\.clickToChangeMode/ });
      expect(button.title.includes('codex.autoAsksLikeDefault')).toBe(says);
      expect(button.getAttribute('aria-label')?.includes('codex.autoAsksLikeDefault')).toBe(says);
      fireEvent.click(screen.getByRole('button', { name: 'input.sendOptions.open' }));
      const item = within(screen.getByRole('menu')).getByRole('menuitem', { name: new RegExp(`codex\\.modes\\.${permissionMode}`) });
      expect(item.textContent?.includes('codex.autoAsksLikeDefault')).toBe(says);
    });

  it('drops clear input from the menu when there is nothing to clear', () => {
    render(<ChatComposer {...props({ hasInput: false, input: '' })} />);
    fireEvent.click(screen.getByRole('button', { name: 'input.sendOptions.open' }));
    const menu = screen.getByRole('menu');
    expect(within(menu).queryByRole('menuitem', { name: /input\.clearInput/ })).toBeNull();
  });

  it('keeps the desktop row: the same controls stay in it, hidden only below sm', () => {
    const { container } = render(<ChatComposer {...props()} />);
    const row = footer(container);
    const mode = within(row).getByRole('button', { name: /input\.clickToChangeMode/ });
    const agent = within(row).getByRole('button', { name: 'composerMode.chat', pressed: false });
    const schedule = within(row).getByRole('button', { name: 'scheduled.open' });
    const clear = within(row).getByRole('button', { name: 'input.clearInput' });
    for (const el of [mode, agent, schedule, clear]) expect(isDesktopOnly(el)).toBe(true);
    // The ring stays in the row from sm up; below sm the bar replaces it.
    const ringSlot = container.querySelector('[data-testid="context-ring-slot"]') as HTMLElement;
    expect(isDesktopOnly(ringSlot)).toBe(true);
  });
});

describe('T-2203 phone composer: context bar above the composer', () => {
  it('renders a mobile-only bar with the same reading as the ring', () => {
    const { container } = render(<ChatComposer {...props()} />);
    const bar = container.querySelector('[data-testid="context-usage-bar"]') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(isMobileOnly(bar)).toBe(true);
    const ring = container.querySelector('[data-testid="context-ring-slot"] [role="progressbar"]');
    const barGauge = bar.querySelector('[role="progressbar"]');
    expect(ring?.getAttribute('aria-valuenow')).toBe('43');
    expect(barGauge?.getAttribute('aria-valuenow')).toBe(ring?.getAttribute('aria-valuenow'));
    expect(bar.textContent).toContain('43%');
  });

  it('sits above the composer box, not inside its tools row', () => {
    const { container } = render(<ChatComposer {...props()} />);
    const bar = container.querySelector('[data-testid="context-usage-bar"]') as HTMLElement;
    expect(bar.closest('[data-slot="prompt-input-tools"]')).toBeNull();
    const form = container.querySelector('form') as HTMLElement;
    expect(bar.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('T-2203 send-options menu: keyboard', () => {
  it('moves focus into the menu on open and returns it to the trigger on Escape', async () => {
    render(<ChatComposer {...props()} />);
    const trigger = screen.getByRole('button', { name: 'input.sendOptions.open' });
    trigger.focus();
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu');
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toContain('composerMode.chat');
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
