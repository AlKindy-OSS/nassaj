import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import { createScheduledTurnDispatcher } from '@/modules/scheduled-messages/index.js';
import type { WebSocketWriter } from '@/modules/websocket/services/websocket-writer.service.js';

import { reviewEnvelopeDatabaseLinkStubs } from '../../../../tests/helpers/review-envelope-link-stubs.js';
import { chatImageStoreDatabaseLinkStubs } from '../../../../tests/helpers/chat-image-store-link-stubs.js';

import { mockProjectFolders } from './__tests__/mock-project-folders.js';
import { createPermissionTestWorkspaceModule, dispatchAuthorizedProviderCommand } from './chat-websocket.permission-test-helper.js';

await mockProjectFolders(() => ({ project_id: 'test-project' }));
mock.module('@/modules/database/index.js', {
  namedExports: {
    ...reviewEnvelopeDatabaseLinkStubs(),
    ...chatImageStoreDatabaseLinkStubs(),
    projectsDb: { getProjectPath: () => ({ project_id: 'test-project' }), isProjectVisibleToUser: () => true, isProjectWritableByUser: () => true },
    sessionsDb: { getSessionById: (id: string) => id.startsWith('test-')
      ? { session_id: id, project_path: process.cwd(), provider: id.slice(5) } : null },
    sessionWorkspaceModesDb: { readLegacyEligibility: () => null, markOverlay: () => undefined },
    sessionOutcomesDb: {},
    userDb: { getUserById: () => null, getFirstUser: () => null },
  },
});
mock.module('@/modules/session-workspaces/index.js', { namedExports: createPermissionTestWorkspaceModule() });

const { dispatchProviderCommand: rawDispatchProviderCommand } = await import('./chat-websocket.service.js');
const dispatchProviderCommand = dispatchAuthorizedProviderCommand.bind(null, rawDispatchProviderCommand as never);

const writer = { send: () => undefined } as unknown as WebSocketWriter;

test('Claude coordination input is narrowed by the websocket boundary', async () => {
  const received: unknown[] = [];
  const dependencies = {
    queryClaudeSDK: async (_command: string, options: unknown) => { received.push(options); },
    queryCodex: async () => {},
    spawnAntigravity: async () => {},
    spawnKimi: async () => {},
    spawnGlm: async () => {},
    spawnOpenCode: async () => {},
    getSessionProvider: () => null,
    getActiveClaudeSDKSessions: () => [],
  } as never;

  for (const coordinationLevel of ['direct', 'delegate', 'delegate_review', 'surprise', undefined]) {
    await dispatchProviderCommand(
      'claude-command',
      { type: 'claude-command', command: 'x', options: { coordinationLevel } } as never,
      writer,
      dependencies,
    );
  }

  assert.deepEqual(
    received.map((options) => (options as { coordinationLevel: string }).coordinationLevel),
    ['direct', 'delegate', 'delegate_review', 'direct', 'delegate'],
  );
  assert.ok(received.every(Object.isFrozen), 'launcher receives an immutable per-turn snapshot');
});

test('DSH defaults to direct on resume and refuses explicit delegation before launch, including retry', async () => {
  type Frame = Record<string, unknown>;
  const sent: Frame[] = [];
  const launches: Frame[] = [];
  const writer = { send: (frame: Frame) => sent.push(frame) } as unknown as WebSocketWriter;
  const sendTurn = (options: Frame) => dispatchProviderCommand(
    'dsh-command',
    { command: 'turn', options: { sessionId: 'test-dsh', resume: true, ...options } }, writer,
    { getSessionProvider: () => 'dsh', spawnDsh: async (_: string, input: Frame) => { launches.push(input); } }, 1,
  );
  for (const coordinationLevel of ['delegate', 'delegate_review', 'delegate_review']) {
    await sendTurn({ coordinationLevel, clientMsgId: 'unsupported' });
    assert.equal(launches.length, 0);
    assert.equal(sent.at(-1)?.code, 'dsh_coordination_unsupported');
    assert.equal(sent.at(-1)?.notStarted, true);
    // B-2029: the code alone; the client localizes it (no server-side language).
    assert.equal(sent.at(-1)?.error, undefined);
    assert.doesNotMatch(JSON.stringify(sent.at(-1)), /[\u0600-\u06FF]/);
  }
  await sendTurn({ reasoningEffort: 'off' });
  assert.equal(launches.length, 1, JSON.stringify(sent));
  assert.equal(launches[0].coordinationLevel, 'direct');
  assert.equal(launches[0].reasoningEffort, 'off');
});

test('scheduled settings reach each authorized launcher in its native format', async () => {
  for (const [provider, adapter, effort, expected] of [
    ['claude', 'queryClaudeSDK', 'ultracode', { effort: 'ultracode' }],
    ['codex', 'queryCodex', 'xhigh', { reasoningEffort: 'xhigh' }],
    ['dsh', 'spawnDsh', 'high', { reasoningEffort: 'high' }],
    ['dsh', 'spawnDsh', undefined, {}],
    ['antigravity', 'spawnAntigravity', undefined, {}],
    ['opencode', 'spawnOpenCode', undefined, {}],
  ] as const) {
    const calls: Record<string, unknown>[] = [];
    const scheduled = createScheduledTurnDispatcher({
      getSession: () => ({ provider, project_path: process.cwd() }),
      acquireWriterLease: async () => ({ release() {} }),
      createWriter: () => ({ send(_frame: unknown) {} }),
      isAcceptanceFrame: () => false,
      dispatchProviderCommand: (type, data, sink) => dispatchProviderCommand(
        type, data, sink as unknown as WebSocketWriter, {
          [adapter]: async (_: string, input: Record<string, unknown>) => {
            calls.push(input);
            sink.send({ kind: 'complete', success: true });
          },
          getSessionProvider: () => provider, getActiveClaudeSDKSessions: () => [],
        },
      ),
    });
    const verdict = await scheduled({
      id: provider + (effort ?? 'auto'), sessionId: 'test-' + provider, content: 'x', userId: 1,
      options: { effort },
    } as never, { id: 1, role: 'user', authorization_generation: 1 });
    assert.equal(verdict.success, true, JSON.stringify(verdict));
    assert.equal(calls.length, 1, provider);
    assert.equal(calls[0].coordinationLevel, provider === 'dsh' ? 'direct' : 'delegate');
    const fields = Object.entries(calls[0]).filter(([key]) => key === 'effort' || key === 'reasoningEffort');
    assert.deepEqual(Object.fromEntries(fields), expected, provider);
  }
});
