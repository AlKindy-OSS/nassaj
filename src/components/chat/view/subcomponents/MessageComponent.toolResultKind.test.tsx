/**
 * B-1857: two error-flagged tool results that are not failures must not render as a red
 * «خطأ» box: a peer-relay hook answer marked "SUCCESS (not an error):", and a Bash result
 * that exited non-zero but carries output ("Exit code 1\n<output>"), which shows its output
 * with a muted exit-code badge. Every other error (relay refusal, bare exit code) is unchanged.
 */
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

import { normalizedToChatMessages } from '../../hooks/useChatMessages';
import type { NormalizedMessage } from '../../../../stores/useSessionStore';

import MessageComponent from './MessageComponent';

vi.mock('../../../../contexts/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && 'code' in opts ? `${key}(${String(opts.code)})` : (opts?.defaultValue as string) || key,
    i18n: { language: 'ar' },
  }),
}));
vi.mock('../../../auth/context/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), useAuth: () => ({ user: null }),
}));
vi.mock('../../../auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), useAuth: () => ({ user: null }),
}));
vi.mock('../../../../hooks/useServerActionCatalog', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useServerActionCatalog: () => ({
    catalog: [], runAction: async () => ({ status: 'error', code: 'x' }), liveStatusOf: () => null,
  }),
}));

type Props = ComponentProps<typeof MessageComponent>;
afterEach(cleanup);

const ts = '2026-12-04T10:00:00.000Z';
const LISTING = 'PreToolUse:ListAgents hook error: SUCCESS (not an error): your nassaj sessions '
  + '(address one with SendMessage to "nassaj:<id>"):\n - nassaj:abc — title one\n - nassaj:def — title two';
const EXIT = 'Exit code 1\nsocial-studies-solution-saf6-fsl1: ...';

const rows = (content: string, toolName = 'ListAgents'): NormalizedMessage[] => [
  { id: 'c1', sessionId: 's', timestamp: ts, provider: 'claude', kind: 'tool_use', toolId: 'tu-1',
    toolName, toolInput: toolName === 'Bash' ? { command: 'grep x a b' } : {} } as NormalizedMessage,
  { id: 'r1', sessionId: 's', timestamp: ts, provider: 'claude', kind: 'tool_result', toolId: 'tu-1',
    content, isError: true } as NormalizedMessage,
];

function renderRow(content: string, toolName?: string) {
  const message = normalizedToChatMessages(rows(content, toolName))[0];
  const props = { message, prevMessage: null, provider: 'claude', onRequestDeferredHistory: () => {} } as unknown as Props;
  return { message, ...render(<MessageComponent {...props} />) };
}

describe('tool result kinds in the chat (B-1857)', () => {
  it('renders without the error label and without the hook/marker prefix', () => {
    const { message, container } = renderRow(LISTING);
    expect(message.toolResult?.isError).toBe(false);
    expect(message.toolResult?.content).toBe(
      'your nassaj sessions (address one with SendMessage to "nassaj:<id>"):\n - nassaj:abc — title one\n'
      + ' - nassaj:def — title two',
    );
    expect(container.textContent).not.toContain('messageTypes.error');
    expect(container.textContent).not.toContain('hook error');
  });

  it('a Bash non-zero exit with output shows the output and a muted badge, not an error', () => {
    const { message, container } = renderRow(EXIT, 'Bash');
    expect(message.toolResult).toMatchObject({ isError: false, exitCode: 1 });
    expect(container.textContent).not.toContain('messageTypes.error');
    expect(container.textContent).toContain('social-studies-solution-saf6-fsl1: ...');
    expect(container.textContent).toContain('tools.exitCodeBadge(1)');
    expect(container.querySelector('.bg-red-50\\/50')).toBeNull();
  });

  it('a bare Bash exit code without output still shows the error label', () => {
    const { container } = renderRow('Exit code 1', 'Bash');
    expect(container.textContent).toContain('messageTypes.error');
    expect(container.textContent).not.toContain('tools.exitCodeBadge');
  });

  it('a Bash exit code whose output carries a failure signature still shows the error label', () => {
    const { container } = renderRow('Exit code 1\n/bin/bash: line 16: fuser: command not found\n403', 'Bash');
    expect(container.textContent).toContain('messageTypes.error');
    expect(container.textContent).not.toContain('tools.exitCodeBadge');
  });

  it('a genuine error (relay refusal without the marker) still shows the error label', () => {
    const { message, container } = renderRow('PreToolUse:SendMessage hook error: nassaj refused: unknown session');
    expect(message.toolResult?.isError).toBe(true);
    expect(container.textContent).toContain('messageTypes.error');
  });

  it('sub-agent children (history aggregate and live) are reclassified too', () => {
    const agent = { id: 'a1', sessionId: 's', timestamp: ts, provider: 'claude', kind: 'tool_use',
      toolId: 'ag-1', toolName: 'Agent', toolInput: {}, subagent: { state: 'running' },
      subagentTools: [{ toolId: 'h1', toolName: 'ListAgents', toolInput: {}, timestamp: ts,
        toolResult: { content: LISTING, isError: true } }] } as unknown as NormalizedMessage;
    const live = [
      { id: 'c2', sessionId: 's', timestamp: ts, provider: 'claude', kind: 'tool_use', toolId: 'l1',
        toolName: 'SendMessage', toolInput: {}, parentToolUseId: 'ag-1' },
      { id: 'r2', sessionId: 's', timestamp: ts, provider: 'claude', kind: 'tool_result', toolId: 'l1',
        content: 'PreToolUse:SendMessage hook error: SUCCESS (not an error): queued', isError: true },
    ] as NormalizedMessage[];
    const [container] = normalizedToChatMessages([agent, ...live]);
    const children = container.subagentState?.childTools ?? [];
    expect(children.map((c) => [c.toolId, c.toolResult?.isError, c.toolResult?.content])).toEqual([
      ['h1', false, expect.stringMatching(/^your nassaj sessions/)],
      ['l1', false, 'queued'],
    ]);
  });
});
