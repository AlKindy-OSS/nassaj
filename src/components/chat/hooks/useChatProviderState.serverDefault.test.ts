/**
 * useChatProviderState.serverDefault.test.ts — owner 2026-12-19, T-2236.
 *
 * «وكيل افتراضي واحد للخادم»: every new chat of every member starts on the
 * server default (Settings → «الوكيل الافتراضي للمحادثات الجديدة»), not on the
 * agent the member used last. A pick inside a chat belongs to that chat only.
 *
 * RUNNER: NODE_ENV=test npx vitest run src/components/chat/hooks/useChatProviderState.serverDefault.test.ts
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project, ProjectSession } from '../../../types/app';

vi.mock('../../../utils/api', () => ({
  authenticatedFetch: vi.fn(async () => ({ ok: false, json: async () => ({}) })),
}));

vi.mock('../../../preferences/preferencesSync', () => ({
  onApplyServerPreference: () => () => {},
}));

import {
  __resetHarnessAvailabilityStore,
  applyHarnessAvailabilityResponse,
} from '../../../stores/harnessAvailabilityStore';
import { useChatProviderState } from './useChatProviderState';

const SERVER_DEFAULT = { enabled: ['antigravity', 'claude', 'codex', 'opencode'], default: 'codex', revision: 7 };

type Args = { selectedSession: ProjectSession | null; selectedProject: Project | null; newSessionTrigger?: number };

function renderChat(initial: Args = { selectedSession: null, selectedProject: null }) {
  return renderHook((args: Args) => useChatProviderState(args), { initialProps: initial });
}

beforeEach(() => {
  window.localStorage.clear();
  __resetHarnessAvailabilityStore();
  applyHarnessAvailabilityResponse(SERVER_DEFAULT);
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('a new chat starts on the server default agent', () => {
  it("server default = codex and the member last used claude: the new chat is on codex", () => {
    window.localStorage.setItem('selected-provider', 'claude');
    const { result } = renderChat();
    expect(result.current.provider).toBe('codex');
  });

  it('picking another agent changes this chat only, not what the next new chat starts on', () => {
    const first = renderChat();
    act(() => first.result.current.setProvider('opencode'));
    expect(first.result.current.provider).toBe('opencode');
    first.unmount();

    const next = renderChat();
    expect(next.result.current.provider).toBe('codex');
  });

  it('leaving a chat for a new one goes back to the server default', () => {
    const chat = renderChat();
    act(() => chat.result.current.setProvider('opencode'));
    const session = { id: 's-1', __provider: 'opencode' } as ProjectSession;
    chat.rerender({ selectedSession: session, selectedProject: null });
    chat.rerender({ selectedSession: null, selectedProject: null });
    expect(chat.result.current.provider).toBe('codex');
  });

  it('the owner changing the server default moves the next new chat with it', () => {
    const { result } = renderChat();
    act(() => { applyHarnessAvailabilityResponse({ ...SERVER_DEFAULT, default: 'claude', revision: 8 }); });
    expect(result.current.provider).toBe('claude');
  });

  it('a saved default changes an untouched new chat but preserves an explicit selection', () => {
    const untouched = renderChat();
    const picked = renderChat();
    act(() => picked.result.current.setProvider('opencode'));
    act(() => { applyHarnessAvailabilityResponse({ ...SERVER_DEFAULT, default: 'claude', revision: 8 }); });
    expect(untouched.result.current.provider).toBe('claude');
    expect(picked.result.current.provider).toBe('opencode');
  });

  // M1: a new chat that never sent keeps `selectedSession` null, and the chat
  // view is not remounted, so only the trigger / project tells a new chat began.
  it('a second "new chat" after an unsent one starts on the server default again', () => {
    const chat = renderChat({ selectedSession: null, selectedProject: null, newSessionTrigger: 1 });
    act(() => chat.result.current.setProvider('opencode'));
    expect(chat.result.current.provider).toBe('opencode');
    chat.rerender({ selectedSession: null, selectedProject: null, newSessionTrigger: 2 });
    expect(chat.result.current.provider).toBe('codex');
  });

  // ADR-273: "new chat on this credential" opens the next new chat on the same harness, once.
  it('a new chat started on a credential keeps its harness, and the one after it does not', () => {
    const session = { id: 's1', __provider: 'opencode' } as ProjectSession;
    const chat = renderChat({ selectedSession: session, selectedProject: null, newSessionTrigger: 1 });
    act(() => chat.result.current.keepProviderForNextChat('opencode'));
    chat.rerender({ selectedSession: null, selectedProject: null, newSessionTrigger: 2 });
    expect(chat.result.current.provider).toBe('opencode');
    chat.rerender({ selectedSession: null, selectedProject: null, newSessionTrigger: 3 });
    expect(chat.result.current.provider).toBe('codex');
  });

  it('switching project while a new chat is open drops the pick', () => {
    const projectA = { projectId: 'a', name: 'a', displayName: 'a', fullPath: '/p/a' } as Project;
    const projectB = { projectId: 'b', name: 'b', displayName: 'b', fullPath: '/p/b' } as Project;
    const chat = renderChat({ selectedSession: null, selectedProject: projectA, newSessionTrigger: 1 });
    act(() => chat.result.current.setProvider('opencode'));
    chat.rerender({ selectedSession: null, selectedProject: projectA, newSessionTrigger: 1 });
    expect(chat.result.current.provider).toBe('opencode');
    chat.rerender({ selectedSession: null, selectedProject: projectB, newSessionTrigger: 1 });
    expect(chat.result.current.provider).toBe('codex');
  });

  it('no stored server default: a new chat starts on claude', () => {
    __resetHarnessAvailabilityStore();
    const { result } = renderChat();
    expect(result.current.provider).toBe('claude');
  });
});
