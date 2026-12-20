/**
 * T-2166: the team-chat composer mode is gone. Talking to a colleague is the
 * `@name` person note (ADR-243); a stored team room stays readable only.
 *
 * Run: NODE_ENV=test npx vitest run src/components/internal-session-chat/TeamChatRemoval.test.tsx
 */
import { createRef } from 'react';
import type { ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../utils/api', () => ({ authenticatedFetch }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, options?: { to?: string }) => (options?.to ? `${key}:${options.to}` : key),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../contexts/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));
vi.mock('../../hooks/useRawExecConfig', () => ({ useRawExecConfig: () => ({ canUseRaw: true, loading: false }) }));

import ChatComposer from '../chat/view/subcomponents/ChatComposer';

import { useTeamRoomHistory } from './useTeamRoomHistory';

const noop = () => {};
const composerProps = {
  pendingPermissionRequests: [], handlePermissionDecision: noop, handleGrantToolPermission: () => ({ success: true }),
  claudeStatus: null, isLoading: false, onAbortSession: noop, provider: 'claude', displayProvider: 'claude',
  permissionMode: 'default', onModeSwitch: noop, thinkingMode: 'none', setThinkingMode: noop, composerMode: 'chat',
  setComposerMode: noop, agentModeAvailable: false, coordinationLevel: 'direct', setCoordinationLevel: noop,
  coordinationLevelAvailable: false, tokenBudget: null, slashCommandsCount: 0, onToggleCommandMenu: noop,
  hasInput: true, onClearInput: noop, isDragActive: false, attachedImages: [], onRemoveImage: noop,
  uploadingImages: new Map(), imageErrors: new Map(), showFileDropdown: false, filteredFiles: [], selectedFileIndex: 0,
  onSelectFile: noop, filteredCommands: [], selectedCommandIndex: 0, onCommandSelect: noop, onCloseCommandMenu: noop,
  isCommandMenuOpen: false, frequentCommands: [], attachedFiles: [], onRemoveFile: noop, uploadingFiles: new Map(),
  fileErrors: new Map(), getRootProps: () => ({}), getInputProps: () => ({}), openImagePicker: noop,
  inputHighlightRef: createRef<HTMLDivElement>(), renderInputWithMentions: (text: string) => text,
  onTextareaClick: noop, onTextareaPaste: noop, onTextareaScrollSync: noop, onTextareaInput: noop,
  placeholder: 'provider placeholder', isTextareaExpanded: false, textareaRef: createRef<HTMLTextAreaElement>(),
  input: '@sara please check', onInputChange: noop, onSubmit: noop, onTextareaKeyDown: noop,
  // A caller still handing the old team controller must not bring the toggle back.
  teamChat: { sessionId: 's1', active: false, toggle: noop, exit: noop },
  noteAddressees: ['sara'],
} as unknown as ComponentProps<typeof ChatComposer>;

const response = (payload: unknown, ok = true) => ({ ok, status: ok ? 200 : 404, json: async () => payload });
const stored = { id: 'm1', sequence: 1, body: '@sara old room note', authorUserId: 7, authorName: 'sara', createdAt: '2026-11-01T10:00:00Z' };
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

class CountingSocket { static opened = 0; constructor() { CountingSocket.opened += 1; } close() {} }

beforeEach(() => { CountingSocket.opened = 0; vi.stubGlobal('WebSocket', CountingSocket); });
afterEach(() => { cleanup(); authenticatedFetch.mockReset(); vi.unstubAllGlobals(); });

describe('composer without the team-chat mode (T-2166)', () => {
  it('renders no team toggle and keeps the @name person-note strip', () => {
    authenticatedFetch.mockResolvedValue(response({}));
    const { container } = render(<ChatComposer {...composerProps} />);
    expect(screen.queryByTestId('composer-team-toggle')).toBeNull();
    expect(screen.queryByTestId('composer-team-panel')).toBeNull();
    expect(container.querySelector('[data-note-banner]')?.textContent).toContain('chatNotes.banner');
  });

  // Harvested from the team mode: a colleague can be written to while the model replies.
  it('keeps the send button usable for a person note while a reply streams', () => {
    authenticatedFetch.mockResolvedValue(response({}));
    const onSubmit = vi.fn((event: { preventDefault(): void }) => event.preventDefault());
    const streaming = { ...composerProps, onSubmit, isLoading: true, isWsConnected: true, sessionId: 's1' } as typeof composerProps;
    const { container, rerender } = render(<ChatComposer {...streaming} />);
    const submit = () => container.querySelector('button[aria-label="input.send"], button[aria-label="input.sendBusy"]') as HTMLButtonElement;
    expect(submit().type).toBe('submit');
    expect(submit().disabled).toBe(false);
    expect(submit().getAttribute('aria-label')).toBe('input.send');
    fireEvent.click(submit());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    rerender(<ChatComposer {...({ ...streaming, noteAddressees: null } as typeof composerProps)} />);
    // A model prompt still waits for the running reply (busy glyph, disabled).
    expect(submit().getAttribute('aria-label')).toBe('input.sendBusy');
    expect(submit().disabled).toBe(true);
    fireEvent.click(submit());
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe('useTeamRoomHistory (read-only)', () => {
  it('loads a stored room with GET only and opens no room socket', async () => {
    authenticatedFetch.mockImplementation(async (url: string) => (
      response(url.endsWith('/internal-room') ? { members: [], unreadMentionCount: 0, lastReadSequence: 0 } : { messages: [stored] })
    ));
    const { result } = renderHook(() => useTeamRoomHistory({ sessionId: 's1', enabled: true }));
    await flush();
    expect(result.current?.messages.map((message) => message.body)).toEqual(['@sara old room note']);
    const methods = authenticatedFetch.mock.calls.map(([, init]) => (init as RequestInit | undefined)?.method ?? 'GET');
    expect(methods.every((method) => method === 'GET')).toBe(true);
    expect(CountingSocket.opened).toBe(0);
  });

  it('answers a deep-link lookup by id for the current session only', async () => {
    authenticatedFetch.mockImplementation(async (url: string) => (
      url.endsWith('/internal-room') ? response({ members: [] }) : url.endsWith('/m1') ? response({ message: stored }) : response([])
    ));
    const { result } = renderHook(() => useTeamRoomHistory({ sessionId: 's1', enabled: true }));
    await flush();
    const signal = new AbortController().signal;
    await expect(result.current!.deepLink.fetchMessage('s1', 'm1', signal)).resolves.toMatchObject({ id: 'm1' });
    await expect(result.current!.deepLink.fetchMessage('other', 'm1', signal)).resolves.toBeNull();
  });

  it('is null and silent while the capability is off', () => {
    const { result } = renderHook(() => useTeamRoomHistory({ sessionId: 's1', enabled: false }));
    expect(result.current).toBeNull();
    expect(authenticatedFetch).not.toHaveBeenCalled();
  });
});
