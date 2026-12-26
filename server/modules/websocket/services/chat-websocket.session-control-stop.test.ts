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

const { abortSessionTurn, stopSessionTurnForUser } = await import('./chat-websocket.service.js');
const { ActiveTurnRegistry } = await import('./active-turn-registry.js');
const { PendingTurnStarts } = await import('./pending-turn-starts.js');
// eslint-disable-next-line boundaries/dependencies -- the providers barrel needs the real database.
const { configureClaudeSharedTurnAuthority } = await import('@/modules/providers/list/claude/claude-shared-turn-authority.js');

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

/** B-1985: no run yet, one start of member 1 in its pre-turn checkpoint. */
function pendingWorld(provider = 'claude') {
  const world = stopWorld({ allowed: true, role: null, stuck: false, starterUserId: null }, provider);
  const pendingTurnStarts = new PendingTurnStarts();
  const pending = pendingTurnStarts.begin({ sessionId: 'sess', turnKey: 'turn-1', starterUserId: 1, connection: null });
  const stop = (userId: number) => stopSessionTurnForUser(
    { ...world.dependencies, pendingTurnStarts } as never, 'sess', userId, world.broadcast);
  return { ...world, pending, pendingTurnStarts, stop };
}

test('B-1985: a turn not started yet is stopped by its starter or a privileged member, no other', async (t) => {
  configureClaudeSharedTurnAuthority({ isStopPrivileged: (_sessionId, userId) => userId === 3 });
  t.after(() => configureClaudeSharedTurnAuthority({ isStopPrivileged: () => false }));
  const foreign = pendingWorld();
  assert.deepEqual(await foreign.stop(2), { stopped: false, code: 'stop_forbidden' });
  assert.deepEqual([foreign.pending.stopped, foreign.kills], [false, []]);
  for (const userId of [1, 3]) {
    const world = pendingWorld();
    assert.deepEqual(await world.stop(userId), { stopped: true, code: null });
    assert.equal(world.pending.stopped, true);
    assert.deepEqual(world.broadcasts[0][1].stoppedBy, userId === 3 ? { userId: 3, name: 'member 3' } : undefined);
  }
});

test('B-1985: a member stopping their running turn leaves the waiting turn of another member alone', async () => {
  const world = pendingWorld();
  const dependencies = { ...world.dependencies, pendingTurnStarts: world.pendingTurnStarts,
    authorizeClaudeTurnStop: () => ({ allowed: true, role: 'starter', stuck: false, starterUserId: 2 }) };
  assert.equal((await abortSessionTurn(dependencies as never, 'sess', 'claude', 2)).success, true);
  assert.equal(world.pending.stopped, false);
  assert.equal(world.kills.length, 1, 'their own run is the one stopped');
});

test('B-1985: the normal stop rule stands: any writer on another harness, or with shared writing off', async (t) => {
  const codex = pendingWorld('codex');
  assert.deepEqual(await codex.stop(2), { stopped: true, code: null });
  process.env.NASSAJ_SHARED_SESSION_WRITING = '0';
  t.after(() => { delete process.env.NASSAJ_SHARED_SESSION_WRITING; });
  assert.deepEqual(await pendingWorld().stop(2), { stopped: true, code: null });
});
