/**
 * ADR-219 P2 (T-2208, owner 2026-12-14) — park after a human Stop: "after Stop the
 * peer message does not restart the session; after my next message it is delivered".
 *
 * Real repository, ledger, proof scan, steer controller and dispatcher; the CLI is
 * simulated as in peer-live-steer.acceptance.test.ts. A human Stop is what
 * abortSessionTurn reports through `parkPeerRowsAfterHumanStop`; the next human
 * interactive message is what claude-sdk.js reports through `releaseParkedPeerRowsForTurn`.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

import { appConfigDb, getConnection, peerMessagesDb } from '@/modules/database/index.js';
import { createSteerRun } from '@/modules/session-steer/index.js';

import { createPeerDispatcher, type PeerTurnOutcome } from '../peer-dispatcher.js';
import {
  holdPeerRowsAfterSpendLimit, parkPeerRowsAfterHumanStop, peerStopHold, releaseParkedPeerRowsForTurn, resetPeerParkForTests,
} from '../peer-park.js';
import { PEER_SPEND_LIMIT_HOLD_MS } from '../peer-policy.js';
import { enqueuePeerMessage, resetPeerRelayForTests } from '../peer-relay.service.js';
import { buildPeerDispatcherDependencies } from '../peer-relay.runtime.js';
import { createPeerRunState, markPeerRunEnded, type PeerDeliveryTurn } from '../peer-run.js';
import type { PeerSteerTarget } from '../peer-steer.js';
import { NON_USER_SOURCE_PREFIX } from '../peer-wire.js';

import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../__fixtures__/peer-relay.real.json'), 'utf8'));

let world: PeerWorld;
before(async () => { world = await createPeerWorld(); });
after(async () => { await world.close(); });

let runLive = false;
let resumeTurns = 0;
let target: PeerSteerTarget | null = null;
let endRun: () => void = () => undefined;

const resumeTurn = (turn: PeerDeliveryTurn): PeerTurnOutcome => {
  resumeTurns++;
  turn.consumed = true;
  fs.appendFileSync(world.transcript(world.b), `${JSON.stringify({ ...fixture.syntheticUserLine, sessionId: world.b,
    message: { role: 'user', content: NON_USER_SOURCE_PREFIX + turn.wrapped } })}\n`);
  turn.onResult({ subtype: 'success', totalCostUsd: 3.5, isError: false });
  return { started: true, code: null, permanent: false };
};

function dispatcher() {
  return createPeerDispatcher(buildPeerDispatcherDependencies({
    env: world.env, isSessionRunLive: () => runLive, harnessReachable: async () => true,
    ledgerCostUsd: async () => null,
    runTurn: async (_row, turn) => resumeTurn(turn), findSteerTarget: () => (runLive ? target : null),
  }));
}

/** A human turn of sess-b, armed for steer, as claude-sdk.js arms it (minus the CLI). */
function humanRun(): ReturnType<typeof createSteerRun> {
  const steer = createSteerRun({ sessionId: () => world.b, turnId: randomUUID(), starterUserId: world.alice,
    permissionMode: () => 'bypassPermissions', injectionArmed: () => true, broadcast: () => undefined,
    persistStatus: () => undefined, confirmDelivery: async () => true });
  const peerRun = createPeerRunState({ activeMemberCount: 2, userId: world.alice, sessionId: world.b,
    permissionMode: 'bypassPermissions' });
  peerRun.hookArmed = true;
  target = { peerRun, steer, interrupt: () => undefined };
  endRun = () => { steer.close('turn_aborted'); markPeerRunEnded(peerRun); };
  return steer;
}

function queue(message = 'please add the summary'): string {
  const run = createPeerRunState({ activeMemberCount: 2, userId: world.alice, sessionId: world.a, permissionMode: 'bypassPermissions' });
  const outcome = enqueuePeerMessage({ run, senderSessionId: world.a, senderAgentId: null, targetSessionId: world.b,
    message, summary: null, hop: 1, notifyWhenIdle: false });
  assert.equal(outcome.status, 'queued', outcome.text);
  return outcome.id!;
}

const row = (id: string) => peerMessagesDb.get(id)!;
/** A signed-in member's turn (the only kind that releases a park, qa L1). */
const HUMAN = { authenticationKind: 'session' };

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeEach(() => {
  getConnection().prepare('DELETE FROM peer_messages').run();
  fs.writeFileSync(world.transcript(world.b), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`);
  fs.rmSync(path.join(world.root, 'supervisor'), { recursive: true, force: true });
  resetPeerRelayForTests({ canReadSession: () => true });
  resetPeerParkForTests();
  peerMessagesDb.setSessionMode(world.b, world.alice, 'bypassPermissions', Date.now());
  peerMessagesDb.setCostTotal(world.b, 3.0, Date.now());
  resumeTurns = 0;
  runLive = false;
  target = null;
});

test('owner: after Stop the peer message does not restart the session; after my next message it is delivered', async () => {
  const steer = humanRun();
  runLive = true;
  const steered = queue();
  await dispatcher().tick();
  assert.equal(row(steered).state, 'delivering', 'it joined my running turn');
  void steer.take(); // the CLI read it…
  parkPeerRowsAfterHumanStop(world.b); // …and I pressed Stop
  endRun();
  runLive = false;
  await waitFor(() => row(steered).state === 'queued');
  assert.equal(row(steered).cause, 'parked_after_stop');
  for (let i = 0; i < 3; i++) await dispatcher().tick();
  assert.equal(resumeTurns, 0, 'no relayed turn restarts the stopped session');
  assert.equal(row(steered).state, 'queued');
  assert.equal(releaseParkedPeerRowsForTurn(world.b, HUMAN), 1, 'my next message releases it');
  await dispatcher().tick();
  assert.equal(row(steered).state, 'delivered');
  assert.equal(resumeTurns, 1);
});

test('T-2289: unlimited duration preserves Stop during delivery and after restart', async () => {
  const key = 'peer_relay_turn_budget';
  appConfigDb.set(key, JSON.stringify({ turnBudgetUsd: 5, turnMaxMinutes: null }));
  try {
    const id = queue();
    const stopping = createPeerDispatcher(buildPeerDispatcherDependencies({
      env: world.env, isSessionRunLive: () => false, harnessReachable: async () => true,
      ledgerCostUsd: async () => null, runTurn: async () => {
        parkPeerRowsAfterHumanStop(world.b);
        return { started: true, code: 'aborted', permanent: false };
      },
    }));
    await stopping.tick();
    resetPeerParkForTests();
    await dispatcher().tick();
    assert.deepEqual([row(id).state, row(id).cause, resumeTurns], ['queued', 'parked_after_stop', 0]);
  } finally {
    appConfigDb.set(key, JSON.stringify({ turnBudgetUsd: 5, turnMaxMinutes: 60 }));
  }
});

test('rows waiting at the Stop, and rows sent after it, stay parked across a restart until my next message', async () => {
  runLive = true;
  const waiting = queue('first');
  parkPeerRowsAfterHumanStop(world.b);
  runLive = false;
  assert.equal(row(waiting).cause, 'parked_after_stop');
  const later = queue('second');
  await dispatcher().tick();
  resetPeerParkForTests(); // a restart loses the in-memory mark; the parked rows remain
  await dispatcher().tick();
  assert.equal(resumeTurns, 0);
  assert.deepEqual([row(waiting).state, row(later).state], ['queued', 'queued']);
  assert.equal(releaseParkedPeerRowsForTurn(world.b, HUMAN) >= 1, true);
  await dispatcher().tick();
  await dispatcher().tick();
  assert.deepEqual([row(waiting).state, row(later).state], ['delivered', 'delivered']);
  assert.equal(resumeTurns, 2);
});

test('a stop that is not the human\'s (budget, turn cap, drain) parks nothing: the row goes on as before', async () => {
  humanRun();
  runLive = true;
  const id = queue();
  await dispatcher().tick();
  endRun(); // stopped by a guard: no parkPeerRowsAfterHumanStop
  runLive = false;
  await waitFor(() => row(id).state === 'queued');
  assert.notEqual(row(id).cause, 'parked_after_stop');
  await dispatcher().tick();
  assert.equal(row(id).state, 'delivered');
});

test('a Stop on another session parks nothing here; release of a session with nothing parked is a no-op', async () => {
  const id = queue();
  parkPeerRowsAfterHumanStop(world.a);
  assert.equal(releaseParkedPeerRowsForTurn(world.b, HUMAN), 0);
  await dispatcher().tick();
  assert.equal(row(id).state, 'delivered');
});

test('H1: a Stop with nothing waiting survives a restart: a message sent afterwards does not wake the session', async () => {
  parkPeerRowsAfterHumanStop(world.b); // nothing queued yet
  resetPeerParkForTests(); // restart
  const id = queue();
  await dispatcher().tick();
  assert.equal(resumeTurns, 0);
  assert.equal(row(id).cause, 'parked_after_stop');
  releaseParkedPeerRowsForTurn(world.b, HUMAN);
  await dispatcher().tick();
  assert.equal(row(id).state, 'delivered');
});

test('H1: a row in flight at the Stop is held by the boot repair after a restart, never requeued', async () => {
  humanRun();
  runLive = true;
  const id = queue();
  await dispatcher().tick();
  assert.equal(row(id).state, 'delivering');
  parkPeerRowsAfterHumanStop(world.b);
  resetPeerParkForTests(); // the process dies before the run end settles the row
  runLive = false;
  const restarted = dispatcher();
  assert.equal(restarted.repairOnBoot(), 1);
  assert.equal(row(id).state, 'queued');
  assert.equal(row(id).cause, 'parked_after_stop');
  await restarted.tick();
  assert.equal(resumeTurns, 0);
});

test('M1: a Stop landing during the async gate wins: the claim of a parked row fails, no turn', async () => {
  const id = queue();
  const racing = createPeerDispatcher(buildPeerDispatcherDependencies({
    env: world.env, isSessionRunLive: () => false, harnessReachable: async () => true,
    ledgerCostUsd: async () => { parkPeerRowsAfterHumanStop(world.b); return null; }, runTurn: async (_row, turn) => resumeTurn(turn),
  }));
  await racing.tick();
  assert.equal(resumeTurns, 0);
  assert.equal(row(id).state, 'queued');
  assert.equal(peerMessagesDb.claim(id, Date.now(), 0, 'resume'), false, 'a row not yet due is never claimed');
});

/** A world whose relay clock the test moves; `tick` runs one dispatcher pass at that time. */
function clockedWorld() {
  const clock = { ms: Date.now() };
  const now = () => clock.ms;
  resetPeerRelayForTests({ canReadSession: () => true, now });
  peerMessagesDb.setSessionParked(world.b, null); // a Stop an earlier test left
  const tick = () => createPeerDispatcher({ ...buildPeerDispatcherDependencies({
    env: world.env, isSessionRunLive: () => runLive, harnessReachable: async () => true, ledgerCostUsd: async () => null,
    runTurn: async (_row, turn) => resumeTurn(turn), findSteerTarget: () => (runLive ? target : null),
  }), now }).tick();
  return { clock, tick };
}

test('B-2322: after a joined reply ended at its spend limit, waiting rows are held ten minutes and then delivered', async () => {
  const { clock, tick } = clockedWorld();
  const before = queue();
  holdPeerRowsAfterSpendLimit(world.b);
  await tick();
  clock.ms += PEER_SPEND_LIMIT_HOLD_MS / 2;
  const during = queue('sent while it is held');
  await tick();
  clock.ms += PEER_SPEND_LIMIT_HOLD_MS / 2 - 1;
  await tick();
  assert.equal(resumeTurns, 0);
  for (const id of [before, during]) assert.deepEqual([row(id).state, row(id).cause, row(id).attempts], ['queued', null, 0]);
  clock.ms += 1;
  await tick();
  await tick();
  for (const id of [before, during]) assert.deepEqual([row(id).state, row(id).attempts], ['delivered', 1]);
  assert.equal(peerStopHold(row(before)), null, 'nothing is held any more');
});

test('B-2322: only a member\'s turn ends that hold early, and it holds only that session', async () => {
  const { tick } = clockedWorld();
  const id = queue();
  holdPeerRowsAfterSpendLimit(world.b);
  await tick();
  assert.deepEqual(peerStopHold({ ...row(id), to_session_id: world.c }), null, 'another session is untouched');
  for (const principal of [{ authenticationKind: 'agent_api' }, { authenticationKind: 'scheduled' }, null]) releaseParkedPeerRowsForTurn(world.b, principal);
  await tick();
  assert.equal(resumeTurns, 0);
  releaseParkedPeerRowsForTurn(world.b, HUMAN);
  await tick();
  assert.deepEqual([row(id).state, row(id).attempts, resumeTurns], ['delivered', 1, 1]);
});

test('B-2322: a restart forgets the hold; a row already deferred still goes out when it would have', async () => {
  const { clock, tick } = clockedWorld();
  const deferred = queue();
  holdPeerRowsAfterSpendLimit(world.b);
  await tick();
  resetPeerParkForTests();
  await tick();
  assert.equal(row(deferred).state, 'queued');
  clock.ms += PEER_SPEND_LIMIT_HOLD_MS;
  await tick();
  assert.equal(row(deferred).state, 'delivered');
});

test('B-2322: a Stop during that hold still parks as ever, and one turn of a member releases both', async () => {
  const { clock, tick } = clockedWorld();
  const id = queue();
  holdPeerRowsAfterSpendLimit(world.b);
  await tick();
  parkPeerRowsAfterHumanStop(world.b);
  assert.deepEqual([row(id).state, row(id).cause], ['queued', 'parked_after_stop']);
  clock.ms += PEER_SPEND_LIMIT_HOLD_MS;
  await tick();
  assert.equal(resumeTurns, 0, 'the end of the hold does not undo the Stop');
  assert.equal(releaseParkedPeerRowsForTurn(world.b, HUMAN), 1);
  await tick();
  assert.equal(row(id).state, 'delivered');
});
