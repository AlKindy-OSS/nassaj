/**
 * ADR-273 P1-L2 at the chat WebSocket: the admitted credential handle travels
 * down to the launcher (no re-resolve), and a turn is re-admitted once at
 * dequeue (the start point after the checkpoint) against that same handle.
 * The gate is a recording stub here; its decisions have their own suite
 * (services/isolation/multi-credentials.entry-handle.acceptance.test.ts).
 */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { WebSocketWriter } from '@/modules/websocket/services/websocket-writer.service.js';
import { CREDENTIAL_HANDLE, STORED_CREDENTIAL_REQUEST } from '@/services/isolation/credential-handle-key.js';

import { reviewEnvelopeDatabaseLinkStubs } from '../../../../tests/helpers/review-envelope-link-stubs.js';
import { chatImageStoreDatabaseLinkStubs } from '../../../../tests/helpers/chat-image-store-link-stubs.js';

import { createPermissionTestWorkspaceModule, dispatchAuthorizedProviderCommand } from './chat-websocket.permission-test-helper.js';

mock.module('@/modules/database/index.js', {
  namedExports: {
    ...reviewEnvelopeDatabaseLinkStubs(),
    ...chatImageStoreDatabaseLinkStubs(),
    projectsDb: { getProjectPath: () => ({ project_id: 'test-project' }), isProjectVisibleToUser: () => true },
    sessionsDb: { getSessionById: () => null },
    sessionWorkspaceModesDb: { readLegacyEligibility: () => null, markOverlay: () => undefined },
    sessionOutcomesDb: {},
    credentialRegistryDb: { parityHolds: () => true },
    userDb: { getUserById: () => null, getFirstUser: () => null },
  },
});
mock.module('@/modules/session-workspaces/index.js', { namedExports: createPermissionTestWorkspaceModule() });

const { dispatchProviderCommand: rawDispatchProviderCommand } = await import('./chat-websocket.service.js');
const dispatchProviderCommand = dispatchAuthorizedProviderCommand.bind(null, rawDispatchProviderCommand as never);

type Frame = Record<string, unknown>;
type AdmitInput = { admitted?: unknown; requestedCredentialId?: unknown; storedRequest?: unknown };

const LAUNCHERS = [
  ['claude-command', 'queryClaudeSDK'],
  ['codex-command', 'queryCodex'],
  ['opencode-command', 'spawnOpenCode'],
] as const;

/** One turn through the real dispatch with a gate that answers `atDequeue` on re-admission. */
async function runTurn(
  messageType: string, launcher: string, atDequeue: (entry: object) => object, options: Record<PropertyKey, unknown> = {},
) {
  const entry = Object.freeze({ credentialId: 'p7-claude', actorId: 1, grantedBy: 7 });
  const admissions: AdmitInput[] = [];
  const launched: Frame[] = [];
  const sent: Frame[] = [];
  const writer = { send: (frame: Frame) => sent.push(frame) } as unknown as WebSocketWriter;
  await dispatchProviderCommand(messageType, { command: 'x', options } as never, writer, {
    admitCredentialTurn: (input: AdmitInput) => {
      admissions.push(input);
      return input.admitted ? atDequeue(input.admitted as object) : entry;
    },
    [launcher]: async (_command: string, options: Frame) => { launched.push(options); },
    getSessionProvider: () => null,
    getActiveClaudeSDKSessions: () => [],
  } as never);
  return { entry, admissions, launched, sent };
}

for (const [messageType, launcher] of LAUNCHERS) {
  test(`${launcher}: the launcher receives the entry handle, re-admitted once at dequeue`, async () => {
    const { entry, admissions, launched } = await runTurn(messageType, launcher, (admitted) => admitted);
    assert.equal(launched.length, 1);
    assert.equal(launched[0][CREDENTIAL_HANDLE], entry, 'the entry handle is the spawn handle');
    assert.equal(admissions.length, 2, 'admitted at entry, re-admitted at dequeue');
    assert.equal(admissions[1].admitted, entry, 'the dequeue re-admission names the entry handle');
  });
}

test('revoked while queued: the dequeue refusal is sent and nothing launches', async () => {
  const { launched, sent } = await runTurn('claude-command', 'queryClaudeSDK', () => {
    throw Object.assign(new Error('The claude share you chose is no longer available.'), {
      code: 'CREDENTIAL_NOT_LINKED',
      details: { code: 'CREDENTIAL_NOT_LINKED', provider: 'claude', reason: 'selected_grant_unavailable' },
    });
  });
  assert.equal(launched.length, 0);
  const refusal = sent.find((frame) => frame.code === 'CREDENTIAL_NOT_LINKED');
  assert.ok(refusal, JSON.stringify(sent));
  assert.equal(refusal.notStarted, true);
  assert.deepEqual((refusal.credential as Frame).reason, 'selected_grant_unavailable');
});

test('revoked while queued, own linked: the launcher gets the own handle the gate returned, never another', async () => {
  const own = Object.freeze({ credentialId: 'p1-claude', actorId: 1, grantedBy: null });
  const { launched } = await runTurn('claude-command', 'queryClaudeSDK', () => own);
  assert.equal(launched.length, 1);
  assert.equal(launched[0][CREDENTIAL_HANDLE], own);
});

test('M5: a scheduled turn\'s stored credential (server-only key) is the request at entry and at dequeue', async () => {
  const { admissions } = await runTurn('claude-command', 'queryClaudeSDK', (admitted) => admitted,
    { [STORED_CREDENTIAL_REQUEST]: 'p7-claude' });
  assert.deepEqual(admissions.map((input) => [input.requestedCredentialId, input.storedRequest]), [['p7-claude', true], ['p7-claude', true]]);
});

test('P3: options.credentialId is the turn\'s request with the flag on, ignored with it off; a stored one wins', async () => {
  const requested = async (options: Record<PropertyKey, unknown>) => (await runTurn('claude-command', 'queryClaudeSDK', (admitted) => admitted, options))
    .admissions.map((input) => input.requestedCredentialId ?? null);
  assert.deepEqual(await requested({ credentialId: 'p7-claude' }), [null, null], 'flag off');
  process.env.NASSAJ_MULTI_CREDENTIALS = '1';
  try {
    assert.deepEqual(await requested({ credentialId: 'p7-claude' }), ['p7-claude', 'p7-claude']);
    const { admissions } = await runTurn('claude-command', 'queryClaudeSDK', (admitted) => admitted, { credentialId: 'p7-claude' });
    assert.deepEqual(admissions.map((input) => input.storedRequest), [false, false], 'a client request is never a stored one');
    assert.deepEqual(await requested({ credentialId: { id: 'p7-claude' } }), [null, null], 'not a string');
    assert.deepEqual(await requested({ credentialId: 'p7-claude', [STORED_CREDENTIAL_REQUEST]: 'p1-claude' }), ['p1-claude', 'p1-claude']);
  } finally { delete process.env.NASSAJ_MULTI_CREDENTIALS; }
});

test('P3: a turn on another credential than its chat\'s is answered, not thrown, and starts nothing', async () => {
  const { launched, sent } = await runTurn('claude-command', 'queryClaudeSDK', () => {
    throw Object.assign(new Error('This conversation is pinned to another credential.'), {
      code: 'CREDENTIAL_PIN_MISMATCH', details: { code: 'CREDENTIAL_PIN_MISMATCH', provider: 'claude', pinnedCredentialId: 'p7-claude' },
    });
  });
  assert.equal(launched.length, 0);
  const refusal = sent.find((frame) => frame.code === 'CREDENTIAL_PIN_MISMATCH');
  assert.equal(refusal?.notStarted, true);
  assert.equal((refusal?.credential as Frame).pinnedCredentialId, 'p7-claude');
});

test('M5: a client-sent requestedCredentialId is not a request (JSON cannot carry the key)', async () => {
  const { admissions } = await runTurn('claude-command', 'queryClaudeSDK', (admitted) => admitted,
    JSON.parse('{"requestedCredentialId":"p9-claude"}'));
  assert.deepEqual(admissions.map((input) => input.requestedCredentialId ?? null), [null, null]);
});
