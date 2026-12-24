/**
 * ADR-280 §6: the one release step of every provider. What a Stop parked is released when a
 * signed-in member writes in the session AND the provider accepted that turn; a refused turn, a
 * scheduled message or a relayed delivery releases nothing.
 */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { WebSocketWriter } from '@/modules/websocket/services/websocket-writer.service.js';

import { reviewEnvelopeDatabaseLinkStubs } from '../../../../tests/helpers/review-envelope-link-stubs.js';
import { chatImageStoreDatabaseLinkStubs } from '../../../../tests/helpers/chat-image-store-link-stubs.js';

import { mockProjectFolders } from './__tests__/mock-project-folders.js';
import { authorizeTestProviderExecution, createPermissionTestWorkspaceModule } from './chat-websocket.permission-test-helper.js';

await mockProjectFolders(() => ({ project_id: 'test-project' }));
mock.module('@/modules/database/index.js', {
  namedExports: {
    ...reviewEnvelopeDatabaseLinkStubs(),
    ...chatImageStoreDatabaseLinkStubs(),
    projectsDb: {
      getProjectPath: () => ({ project_id: 'test-project' }),
      isProjectVisibleToUser: () => true,
      isProjectWritableByUser: () => true,
    },
    sessionsDb: { getSessionById: () => ({ project_path: process.cwd() }) },
    participantsDb: { isParticipant: () => true, resolveStrictSpawnOwnerUserId: () => 7, getOwnerUserId: () => 7 },
    sessionWorkspaceModesDb: { readLegacyEligibility: () => ({ eligible: true }), markOverlay: () => undefined },
    sessionOutcomesDb: { getOutcomeForBroadcast: () => null },
    userDb: { getUserById: () => null, getFirstUser: () => null },
  },
});
mock.module('@/modules/session-workspaces/index.js', { namedExports: createPermissionTestWorkspaceModule() });

const { dispatchProviderCommand } = await import('./chat-websocket.service.js');

type Send = (writer: WebSocketWriter, options: Record<string, any>) => void;

/** Sends one message into the stopped session `s-1`; the sessions released, with the turn's start time. */
async function released(provider: 'claude' | 'codex', turn: Send, authenticationKind = 'session') {
  const calls: Array<{ sessionId: string; kind: unknown; startedAt: number }> = [];
  const run = async (_command: unknown, options: Record<string, any>, writer: WebSocketWriter) => { turn(writer, options); };
  const writer = { send: () => undefined } as unknown as WebSocketWriter;
  await dispatchProviderCommand(`${provider}-command`,
    { command: 'hi', options: { cwd: process.cwd(), sessionId: 's-1', clientMsgId: `cm-${Math.random()}`, onTurnAccepted: 'forged' } } as never,
    writer, {
      authorizeProviderExecution: authorizeTestProviderExecution,
      admitCredentialTurn: () => ({ principalId: 7, grantedBy: null }),
      getSessionProvider: () => provider,
      queryClaudeSDK: run, queryCodex: run,
      releasePeerDeliveries: (sessionId: string, principal: { authenticationKind?: unknown }, startedAt: number) => {
        calls.push({ sessionId, kind: principal.authenticationKind, startedAt });
      },
    } as never, 7, Object.freeze({ id: 7, role: 'user', authenticationKind, authorizationGeneration: 1 }));
  return calls;
}

const activity = { kind: 'text', role: 'assistant', content: 'ok', provider: 'codex', sessionId: 's-1' };

test('codex: released once, when the model starts to work', async () => {
  const before = Date.now();
  const calls = await released('codex', (writer) => { writer.send(activity); writer.send(activity); });
  assert.deepEqual(calls.map((c) => [c.sessionId, c.kind]), [['s-1', 'session']]);
  assert.ok(calls[0]!.startedAt >= before && calls[0]!.startedAt <= Date.now());
});

test('codex: a turn the provider refused or that never reached the model releases nothing', async () => {
  for (const frame of [
    { kind: 'error', code: 'session_busy', content: 'busy', provider: 'codex', sessionId: 's-1' },
    { kind: 'complete', success: false, notStarted: true, provider: 'codex', sessionId: 's-1' },
    { kind: 'status', text: 'starting', provider: 'codex', sessionId: 's-1' },
  ]) assert.deepEqual(await released('codex', (writer) => writer.send(frame)), []);
});

test('claude: its runner reports acceptance from the raw stream; an error text alone releases nothing', async () => {
  assert.deepEqual(await released('claude', (writer) => writer.send({ ...activity, provider: 'claude' })), []);
  const calls = await released('claude', (_writer, options) => { options.onTurnAccepted(); options.onTurnAccepted(); });
  assert.deepEqual(calls.map((c) => c.sessionId), ['s-1']);
});

test('a scheduled message, the agent API or a relayed delivery never releases', async () => {
  for (const kind of ['internal_service', 'ck']) {
    assert.deepEqual(await released('codex', (writer) => writer.send(activity), kind), []);
    assert.deepEqual(await released('claude', (_w, options) => options.onTurnAccepted?.(), kind), []);
  }
});
