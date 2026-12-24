/**
 * ADR-254 (T-2209, qa I1) — only the chat dispatch marks a Claude turn as one
 * that may carry the session-control tool. The mark is a Symbol key, so no
 * client JSON can set it, and the launcher still receives a frozen snapshot.
 */

import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { WebSocketWriter } from '@/modules/websocket/services/websocket-writer.service.js';
import { SESSION_CONTROL_TURN } from '@/modules/session-control/index.js';

import { reviewEnvelopeDatabaseLinkStubs } from '../../../../tests/helpers/review-envelope-link-stubs.js';
import { chatImageStoreDatabaseLinkStubs } from '../../../../tests/helpers/chat-image-store-link-stubs.js';

import { createPermissionTestWorkspaceModule, dispatchAuthorizedProviderCommand } from './chat-websocket.permission-test-helper.js';

mock.module('@/modules/database/index.js', {
  namedExports: {
    ...reviewEnvelopeDatabaseLinkStubs(),
    ...chatImageStoreDatabaseLinkStubs(),
    projectsDb: { getProjectPath: () => ({ project_id: 'test-project' }), isProjectVisibleToUser: () => true },
    sessionsDb: { getSessionById: () => null },
    sessionWorkspaceModesDb: { markOverlay: () => undefined },
    sessionOutcomesDb: {},
    userDb: { getUserById: () => null, getFirstUser: () => null },
  },
});
mock.module('@/modules/session-workspaces/index.js', { namedExports: createPermissionTestWorkspaceModule() });

const { dispatchProviderCommand: rawDispatchProviderCommand } = await import('./chat-websocket.service.js');
const dispatchProviderCommand = dispatchAuthorizedProviderCommand.bind(null, rawDispatchProviderCommand as never);

const writer = { send: () => undefined } as unknown as WebSocketWriter;

test('a chat claude-command turn carries the server-only session-control mark', async () => {
  const received: Array<Record<string | symbol, unknown>> = [];
  const dependencies = {
    queryClaudeSDK: async (_command: string, options: Record<string | symbol, unknown>) => { received.push(options); },
    getSessionProvider: () => null,
    getActiveClaudeSDKSessions: () => [],
  } as never;
  const fromClient = JSON.parse('{"sessionControl":true,"nassaj.session-control.turn":true}');
  await dispatchProviderCommand('claude-command',
    { type: 'claude-command', command: 'close my other session', options: fromClient } as never, writer, dependencies);
  assert.equal(received.length, 1);
  assert.equal(received[0][SESSION_CONTROL_TURN], true);
  assert.ok(Object.isFrozen(received[0]), 'still an immutable per-turn snapshot');
});

test('Codex receives the authenticated member and their vendor setting on an interactive chat turn', async () => {
  const received: Array<Record<string | symbol, unknown>> = [];
  const dependencies = {
    queryCodex: async (_command: string, options: Record<string | symbol, unknown>) => { received.push(options); },
    getSessionProvider: () => null,
    getActiveClaudeSDKSessions: () => [],
  };
  const options = { authenticatedPrincipal: { id: 99 }, toolsSettings: { allowVendorDelegation: true } };
  await dispatchProviderCommand('codex-command',
    { type: 'codex-command', command: 'close my other session', options }, writer, dependencies);
  assert.equal(received.length, 1);
  assert.equal(received[0][SESSION_CONTROL_TURN], true);
  assert.deepEqual(received[0].toolsSettings, options.toolsSettings);
  assert.equal((received[0].authenticatedPrincipal as { id: number }).id, 1);
  assert.ok(Object.isFrozen(received[0]));
});
