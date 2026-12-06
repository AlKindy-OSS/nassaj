/**
 * B-1832: an `output` frame carrying `errorCode` is rendered in the user's
 * language (red, with the `[code]` suffix kept for support); unknown or absent
 * codes still write the server `data` untouched.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { useRef } from 'react';
import type { MutableRefObject } from 'react';

import i18n from '../../../i18n/config';
import arTerminals from '../../../i18n/locales/ar/terminals.json';
import enTerminals from '../../../i18n/locales/en/terminals.json';
import {
  SHELL_ERROR_DIAGNOSTICS,
  SHELL_ERROR_UNCLASSIFIED,
} from '../../../../server/modules/websocket/services/shell-error-frame';

import { SHELL_ERROR_CODE_PATTERN, useShellConnection } from './useShellConnection';

const CODES = [
  'shell_claude_binary_missing',
  'shell_harness_cli_missing',
  'shell_session_binding_missing',
  'shell_error_unclassified',
] as const;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static readonly OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send() {}
  close() {}
  emit(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

function Harness({ writes }: { writes: string[] }) {
  const terminalRef = useRef({ write: (d: string) => writes.push(d) }) as unknown as MutableRefObject<never>;
  useShellConnection({
    wsRef: useRef<WebSocket | null>(null),
    terminalRef,
    fitAddonRef: useRef({ fit: () => {} }) as unknown as MutableRefObject<never>,
    selectedProjectRef: useRef({ name: 'p', path: '/p', fullPath: '/p' }) as never,
    selectedSessionRef: useRef(null) as never,
    initialCommandRef: useRef<string | null>(null),
    isPlainShellRef: useRef(true),
    onProcessCompleteRef: useRef(() => {}),
    isInitialized: true,
    autoConnect: true,
    closeSocket: () => {},
    clearTerminalScreen: () => {},
    setAuthUrl: () => {},
  } as never);
  return null;
}

function mount() {
  const writes: string[] = [];
  render(<Harness writes={writes} />);
  return { writes, socket: FakeWebSocket.instances.at(-1)! };
}

const SERVER_DATA = '\r\n\u001b[31mClaude executable not found. [shell_claude_binary_missing]\u001b[0m\r\n';

beforeEach(async () => {
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
  window.localStorage.setItem('auth-token', 'test-token');
  await i18n.changeLanguage('ar');
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  await i18n.changeLanguage('en');
});

describe('useShellConnection — translated errorCode output frames', () => {
  it('has exactly one ar and en string per code the server can emit (B-1839)', () => {
    const serverCodes = [...SHELL_ERROR_DIAGNOSTICS.map(entry => entry.code), SHELL_ERROR_UNCLASSIFIED].sort();
    for (const code of serverCodes) expect(code).toMatch(SHELL_ERROR_CODE_PATTERN);
    expect(Object.keys(enTerminals.shellErrors).sort()).toEqual(serverCodes);
    expect(Object.keys(arTerminals.shellErrors).sort()).toEqual(serverCodes);
  });

  it('has ar and en strings for every server code', () => {
    for (const code of CODES) {
      expect(enTerminals.shellErrors[code]).toBeTruthy();
      expect(arTerminals.shellErrors[code]).toBeTruthy();
      expect(arTerminals.shellErrors[code]).not.toMatch(/\//);
    }
  });

  it('writes the translated text in red with the code suffix instead of data', () => {
    const { writes, socket } = mount();
    act(() => {
      socket.emit({ type: 'output', data: SERVER_DATA, errorCode: 'shell_claude_binary_missing' });
    });
    const out = writes.join('');
    expect(out).toContain(arTerminals.shellErrors.shell_claude_binary_missing);
    expect(out).toContain('[shell_claude_binary_missing]');
    expect(out).toContain('\u001b[31m');
    expect(out).not.toContain('Claude executable not found.');
  });

  it('never uses an errorCode outside [a-z0-9_]{1,64} as an i18n key', () => {
    const hostile = ['x\u001b]0;pwn\u0007', 'Shell_Upper', 'shell.nested', `s${'a'.repeat(64)}`];
    for (const code of hostile) i18n.addResource('ar', 'terminals', `shellErrors.${code}`, 'نص');
    const { writes, socket } = mount();
    act(() => {
      for (const errorCode of hostile) socket.emit({ type: 'output', data: 'raw', errorCode });
    });
    expect(writes).toEqual(hostile.map(() => 'raw'));
  });

  it('writes data unchanged for an unknown code or no code', () => {
    const { writes, socket } = mount();
    act(() => {
      socket.emit({ type: 'output', data: SERVER_DATA, errorCode: 'shell_future_code' });
      socket.emit({ type: 'output', data: 'plain output' });
    });
    expect(writes).toEqual([SERVER_DATA, 'plain output']);
  });
});
