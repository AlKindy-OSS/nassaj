/**
 * ADR-254 (T-2209) — the server-side stop an agent's `control_sessions` call
 * uses: the ADR-173 P5 stop right (starter / owner / admin, any writer once
 * stuck), the T-2093 turn key read from the registry (a newer turn is never
 * killed), and the outcome codes the tool reports. The database is mocked.
 */

import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import { reviewEnvelopeDatabaseLinkStubs } from '../../../../tests/helpers/review-envelope-link-stubs.js';
import { chatImageStoreDatabaseLinkStubs } from '../../../../tests/helpers/chat-image-store-link-stubs.js';

mock.module('@/modules/database/index.js', {
  namedExports: {
    ...reviewEnvelopeDatabaseLinkStubs(),
    ...chatImageStoreDatabaseLinkStubs(),
    projectsDb: { getProjectPath: () => null, isProjectVisibleToUser: () => true },
    sessionsDb: { getSessionById: () => null },
    sessionOutcomesDb: { getOutcomeForBroadcast: () => null },
    userDb: { getUserById: (id: number) => (id === 2 ? { id: 2, username: 'sara' } : null), getFirstUser: () => null },
  },
});

const { stopSessionTurnForUser } = await import('./chat-websocket.service.js');
const { ActiveTurnRegistry } = await import('./active-turn-registry.js');

type Verdict = { allowed: boolean; role: string | null; stuck: boolean; starterUserId: unknown };

function stopWorld(verdict: Verdict, provider: string | null = 'claude') {
  const registry = new ActiveTurnRegistry();
  registry.register({ sessionId: 'sess', turnKey: 'turn-1', starterUserId: 1, writer: null });
  const kills: Array<[string, unknown, unknown]> = [];
  const broadcasts: Array<[string, Record<string, unknown>]> = [];
  let abortAnswer: unknown = { aborted: true, reason: null, sessionId: 'sess' };
  const dependencies = {
    getSessionProvider: () => provider,
    authorizeClaudeTurnStop: () => verdict,
    activeTurnRegistry: registry,
    abortClaudeSDKSession: async (sessionId: string, rawWs: unknown, key: unknown) => {
      kills.push([sessionId, rawWs, key]);
      return abortAnswer;
    },
  };
  return {
    registry, kills, broadcasts, dependencies,
    setAbortAnswer: (value: unknown) => { abortAnswer = value; },
    broadcast: (sessionId: string, serialized: string) => { broadcasts.push([sessionId, JSON.parse(serialized)]); return 1; },
  };
}

const healthyForeign: Verdict = { allowed: false, role: null, stuck: false, starterUserId: 1 };
const stuckForeign: Verdict = { allowed: true, role: 'stuck_writer', stuck: true, starterUserId: 1 };

test('a non-starter is refused on a healthy turn and nothing is killed', async () => {
  const world = stopWorld(healthyForeign);
  const outcome = await stopSessionTurnForUser(world.dependencies as never, 'sess', 2, world.broadcast);
  assert.deepEqual(outcome, { stopped: false, code: 'stop_forbidden' });
  assert.deepEqual(world.kills, []);
});

test('a non-starter may stop a stuck turn: the running turn key is named and viewers see who stopped', async () => {
  const world = stopWorld(stuckForeign);
  const outcome = await stopSessionTurnForUser(world.dependencies as never, 'sess', 2, world.broadcast);
  assert.deepEqual(outcome, { stopped: true, code: null });
  assert.deepEqual(world.kills, [['sess', undefined, 'turn-1']], 'no socket fallback, the registry turn key');
  const [target, frame] = world.broadcasts[0];
  assert.equal(target, 'sess');
  assert.deepEqual([frame.kind, frame.aborted, frame.success], ['complete', true, true]);
  assert.deepEqual(frame.stoppedBy, { userId: 2, name: 'sara' });
});

test('a stale turn key kills nothing and answers turn_changed', async () => {
  const world = stopWorld(stuckForeign);
  world.setAbortAnswer({ aborted: false, reason: 'stale_target', staleTarget: true, sessionId: null });
  assert.deepEqual(await stopSessionTurnForUser(world.dependencies as never, 'sess', 2, world.broadcast),
    { stopped: false, code: 'turn_changed' });
  assert.deepEqual(world.broadcasts, []);
  // A newer turn registered between the read and the bridge: the registry refuses first.
  const raced = stopWorld(stuckForeign);
  const realGet = raced.registry.get.bind(raced.registry);
  raced.registry.get = (sessionId: string) => {
    const entry = realGet(sessionId);
    raced.registry.release('sess', 'turn-1');
    raced.registry.register({ sessionId: 'sess', turnKey: 'turn-2', starterUserId: 1, writer: null });
    return entry;
  };
  assert.deepEqual(await stopSessionTurnForUser(raced.dependencies as never, 'sess', 2, raced.broadcast),
    { stopped: false, code: 'turn_changed' });
  assert.deepEqual(raced.kills, [], 'the newer turn is never killed');
});

test('nothing running answers not_running; no provider bridge answers provider_runtime_unavailable', async () => {
  const idle = stopWorld({ allowed: true, role: null, stuck: false, starterUserId: null });
  idle.registry.release('sess', 'turn-1');
  idle.setAbortAnswer(false);
  assert.deepEqual(await stopSessionTurnForUser(idle.dependencies as never, 'sess', 2, idle.broadcast),
    { stopped: false, code: 'not_running' });
  const unknown = stopWorld(stuckForeign, null);
  assert.deepEqual(await stopSessionTurnForUser(unknown.dependencies as never, 'sess', 2, unknown.broadcast),
    { stopped: false, code: 'provider_runtime_unavailable' });
  assert.deepEqual(unknown.kills, []);
});

test('an empty session id never reaches the socket fallback', async () => {
  const world = stopWorld(stuckForeign);
  assert.deepEqual(await stopSessionTurnForUser(world.dependencies as never, '', 2, world.broadcast),
    { stopped: false, code: 'stop_failed' });
  assert.deepEqual(world.kills, []);
});

test('ADR-219 qa M3: an agent\'s session-control stop parks the session\'s peer messages like a member\'s Stop', async () => {
  const world = stopWorld(stuckForeign);
  const parked: string[] = [];
  const dependencies = { ...world.dependencies, parkPeerDeliveries: (id: string) => { parked.push(id); } };
  const outcome = await stopSessionTurnForUser(dependencies as never, 'sess', 2, world.broadcast);
  assert.deepEqual(outcome, { stopped: true, code: null });
  assert.deepEqual(parked, ['sess'], 'a relayed message may not restart what the agent stopped');
});
