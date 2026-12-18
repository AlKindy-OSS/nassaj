/**
 * ADR-258 C1 (T-2231): the dispatch gate. A turn for a harness the owner turned
 * off is refused with a terminal `harness_disabled` frame (not retryable, not
 * started) right after the retired-provider refusal: before option resolution,
 * supervisor choice or any provider call. No bypass: supervised and GLM carrier
 * runs are checked too. Table-driven over the closed list.
 */
import assert from 'node:assert/strict';
import test, { afterEach, mock } from 'node:test';

import { getConnection } from '@/modules/database/index.js';

import {
  HARNESS_AVAILABILITY_KEY,
  OWNER_TOGGLEABLE_HARNESS_IDS,
} from '../../../../shared/harness-availability.contract.js';

import { createPermissionTestWorkspaceModule, dispatchAuthorizedProviderCommand } from './chat-websocket.permission-test-helper.js';

const databaseExports = await import('@/modules/database/index.js');
const workspaceExports = await import('@/modules/session-workspaces/index.js');

mock.module('@/modules/database/index.js', {
  namedExports: {
    ...databaseExports,
    projectsDb: { getProjectPath: () => ({ project_id: 'test-project' }), isProjectVisibleToUser: () => true },
    sessionsDb: { getSessionById: () => null },
    sessionWorkspaceModesDb: { markOverlay: () => undefined },
    sessionOutcomesDb: {},
    messageCoordinationDb: {
      claim: () => ({ action: 'dispatch' }), bindSession: () => true,
      markStarted: () => undefined, recordVerdict: () => undefined,
    },
    userDb: { getUserById: () => null, getFirstUser: () => null },
  },
});
mock.module('@/modules/session-workspaces/index.js', { namedExports: { ...workspaceExports, ...createPermissionTestWorkspaceModule() } });

const { dispatchProviderCommand: rawDispatchProviderCommand } = await import('./chat-websocket.service.js');
const dispatchProviderCommand = dispatchAuthorizedProviderCommand.bind(null, rawDispatchProviderCommand as never);

function storeAvailability(value: string | null) {
  const db = getConnection();
  if (value === null) db.prepare('DELETE FROM app_config WHERE key = ?').run(HARNESS_AVAILABILITY_KEY);
  else db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(HARNESS_AVAILABILITY_KEY, value);
}

const disabling = (harnessId: string) => JSON.stringify({
  disabled: [harnessId], defaultHarness: OWNER_TOGGLEABLE_HARNESS_IDS.find(id => id !== harnessId) ?? null, revision: 1,
});

function harness(persistedProvider: string | null = null, supervisor = { enabled: false, supported: false }) {
  const sent: Record<string, unknown>[] = [];
  const calls = { spawn: 0, supervisorEnabled: 0, execute: 0 };
  const writer = {
    sessionId: null as string | null,
    send(payload: unknown) { sent.push(payload as Record<string, unknown>); },
    setSessionId(sessionId: string) { this.sessionId = sessionId; },
  };
  const spawn = async () => { calls.spawn += 1; };
  const dependencies = {
    queryClaudeSDK: spawn, queryCodex: spawn, spawnCursor: spawn, spawnAntigravity: spawn,
    spawnQwen: spawn, spawnOpenCode: spawn, spawnKimi: spawn, spawnGlm: spawn, spawnDsh: spawn,
    getSessionProvider: () => persistedProvider,
    hostedTurnSupervisor: {
      enabled() { calls.supervisorEnabled += 1; return supervisor.enabled; },
      supports() { return supervisor.supported; },
      async execute(input: Record<string, unknown>) {
        calls.execute += 1;
        (input.onSession as (id: string, isNew: boolean) => void)('hosted_1', true);
        return { text: 'ok', model: 'm', sessionId: 'hosted_1', isNewSession: true };
      },
      cancel() { return false; },
    },
  };
  return { sent, calls, writer, dependencies };
}

const terminal = (sent: Record<string, unknown>[]) => sent.map(event => [event.kind, event.code, event.retryable, event.notStarted]);

afterEach(() => {
  storeAvailability(null);
  delete process.env.NASSAJ_OPENCODE_CARRIER;
});

for (const harnessId of OWNER_TOGGLEABLE_HARNESS_IDS) {
  test(`A2: a stale tab sending to ${harnessId} after it was turned off is refused before anything starts`, async () => {
    storeAvailability(disabling(harnessId));
    const ctx = harness(null, { enabled: true, supported: true });
    await dispatchProviderCommand(`${harnessId}-command`, {
      command: 'hello', options: { clientMsgId: 'c1', mode: 'chat' },
    } as never, ctx.writer as never, ctx.dependencies as never, 77);
    assert.deepEqual(terminal(ctx.sent), [['complete', 'harness_disabled', false, true]]);
    assert.deepEqual(ctx.calls, { spawn: 0, supervisorEnabled: 0, execute: 0 }, 'before supervisor choice and spawn');
  });

  test(`A2: a resumed ${harnessId} session is refused whatever command type the client sent`, async () => {
    storeAvailability(disabling(harnessId));
    const other = OWNER_TOGGLEABLE_HARNESS_IDS.find(id => id !== harnessId);
    const ctx = harness(harnessId);
    await dispatchProviderCommand(`${other}-command`, {
      command: 'hello', options: { clientMsgId: 'c2', sessionId: 'existing-session' },
    } as never, ctx.writer as never, ctx.dependencies as never, 77);
    assert.deepEqual(terminal(ctx.sent), [['complete', 'harness_disabled', false, true]]);
    assert.equal(ctx.calls.spawn, 0);
  });
}

test('B1: a GLM carrier run is refused when opencode is off', async () => {
  process.env.NASSAJ_OPENCODE_CARRIER = '1';
  storeAvailability(disabling('opencode'));
  const ctx = harness();
  await dispatchProviderCommand('glm-command', {
    command: 'hello', options: { clientMsgId: 'c3', mode: 'agent' },
  } as never, ctx.writer as never, ctx.dependencies as never, 77);
  assert.deepEqual(terminal(ctx.sent), [['complete', 'harness_disabled', false, true]]);
  assert.equal(ctx.calls.spawn + ctx.calls.execute, 0);
});

test('B1: a hosted GLM turn that starts no binary is outside the axis', async () => {
  storeAvailability(disabling('opencode'));
  const ctx = harness(null, { enabled: true, supported: true });
  await dispatchProviderCommand('glm-command', {
    command: 'hello', options: { clientMsgId: 'c4', mode: 'chat', coordinationLevel: 'delegate' },
  } as never, ctx.writer as never, ctx.dependencies as never, 77);
  assert.ok(!ctx.sent.some(event => event.code === 'harness_disabled'), JSON.stringify(ctx.sent));
  assert.equal(ctx.calls.execute, 1);
});

test('B2: an unreadable setting refuses the turn retryably', async () => {
  storeAvailability('{corrupt');
  const ctx = harness();
  await dispatchProviderCommand(`${OWNER_TOGGLEABLE_HARNESS_IDS[0]}-command`, {
    command: 'hello', options: { clientMsgId: 'c5' },
  } as never, ctx.writer as never, ctx.dependencies as never, 77);
  assert.deepEqual(terminal(ctx.sent), [['complete', 'harness_availability_unavailable', true, true]]);
  assert.equal(ctx.calls.spawn, 0);
});
