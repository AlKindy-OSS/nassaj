/**
 * ADR-280 slice R1b, receiving half — in the owner's words: «جلسة كلود تراسل جلسة Codex قديمة
 * فترد عليها ويصل الرد»؛ والعكس؛ وCodex مع Codex. Section 11 tests 1 (delivery half), 2, 6, 7,
 * 9 and the restart matrix, over the real repository, intake, park, ledger, proof scan and
 * automatic reply; only the harness turn is simulated, by appending the rollout rows
 * codex-cli 0.179.0 writes (or the row shape CLI 2.1.306 writes, for a Claude target).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before, beforeEach, type TestContext } from 'node:test';

import { getConnection, peerMessagesDb, sessionsDb, type PeerMessageRow } from '@/modules/database/index.js';
import { buildSteerWrapper, createSteerRun } from '@/modules/session-steer/index.js';

import { createPeerDispatcher, type PeerTurnOutcome } from '../peer-dispatcher.js';
import { toPeerMessageView } from '../peer-events.js';
import { parkPeerRowsAfterHumanStop, releaseParkedPeerRowsForTurn, resetPeerParkForTests } from '../peer-park.js';
import { enqueuePeerMessage, readSessionMode, resetPeerRelayForTests } from '../peer-relay.service.js';
import { buildPeerDispatcherDependencies } from '../peer-relay.runtime.js';
import { createPeerRunState, markPeerRunEnded, type PeerDeliveryTurn } from '../peer-run.js';
import type { PeerSteerTarget } from '../peer-steer.js';
import { sendMessage } from '../relay-tools.service.js';
import { NON_USER_SOURCE_PREFIX, PEER_FRAMING } from '../peer-wire.js';

import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../__fixtures__/peer-relay.real.json'), 'utf8'));
const HUMAN = { authenticationKind: 'session' };
const CODEX = 'codex-old';
const CODEX_2 = 'codex-two';
const BOB_CODEX = 'codex-bob';

type Turn = (row: PeerMessageRow, turn: PeerDeliveryTurn) => Promise<PeerTurnOutcome> | PeerTurnOutcome;

let world: PeerWorld;
let now = Date.now();
let turns: Array<{ to: string; mode: string; id: string; wrapped: string }> = [];
let onTurn: Turn;
let codexLive: Set<string>;
let env: NodeJS.ProcessEnv;

const rolloutRow = (type: string, payload: object) => ({ timestamp: new Date().toISOString(), type, payload });
const contextRow = (approval: string, sandbox: string) => rolloutRow('turn_context',
  { cwd: '/x', approval_policy: approval, sandbox_policy: { type: sandbox }, model: 'gpt-x' });
const append = (sessionId: string, rows: object[]) => fs.appendFileSync(world.transcript(sessionId),
  rows.map((row) => `${JSON.stringify(row)}\n`).join(''));

/** A Codex conversation from before the relay: no recorded mode, one finished turn in its rollout. */
function addCodexSession(sessionId: string, owner: number, approval = 'never', sandbox = 'danger-full-access'): void {
  fs.writeFileSync(world.transcript(sessionId), '');
  append(sessionId, [rolloutRow('session_meta', { id: sessionId }), contextRow(approval, sandbox)]);
  sessionsDb.createSession(sessionId, 'codex', path.join(world.root, 'project'), sessionId, undefined, undefined, world.transcript(sessionId));
  getConnection().prepare(`INSERT INTO session_participants (session_id, user_id, role, attribution)
    VALUES (?, ?, 'owner', 'spawn')`).run(sessionId, owner);
}

const userRow = (text: string) => rolloutRow('response_item',
  { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const answerRow = (text: string) => rolloutRow('response_item',
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const completeRow = (text: string | null) => rolloutRow('event_msg', { type: 'task_complete', turn_id: 't', last_agent_message: text });

const DONE: PeerTurnOutcome = { started: true, code: null, permanent: false };

/** One turn of the target harness: the message reaches its record, and it ends with `answer` (null: no text). */
function harnessTurn(row: PeerMessageRow, turn: PeerDeliveryTurn, answer: string | null = 'the final answer'): PeerTurnOutcome {
  turn.consumed = true;
  if (row.to_session_id.startsWith('codex')) {
    append(row.to_session_id, [rolloutRow('event_msg', { type: 'task_started', turn_id: 't' }), userRow(turn.wrapped),
      ...(answer === null ? [] : [answerRow(answer)]), completeRow(answer)]);
  } else {
    append(row.to_session_id, [{ ...fixture.syntheticUserLine, sessionId: row.to_session_id,
      message: { role: 'user', content: NON_USER_SOURCE_PREFIX + turn.wrapped } }]);
    turn.onResult({ subtype: 'success', totalCostUsd: 1, isError: false });
  }
  return DONE;
}

function dispatcher(target?: PeerSteerTarget) {
  return createPeerDispatcher({ ...buildPeerDispatcherDependencies({
    env, isSessionRunLive: () => false, harnessReachable: async () => true, ledgerCostUsd: async () => null,
    codex: { isLive: (id: string) => codexLive.has(id), steer: (id: string) => id === CODEX && target || null,
      abort: () => undefined, reachable: async () => true,
      isUnsupportedPath: () => false },
    runTurn: async (row, turn, mode) => {
      turns.push({ to: row.to_session_id, mode, id: row.id, wrapped: turn.wrapped });
      return onTurn(row, turn);
    },
  }), now: () => now });
}

/** A new process over the same database: no in-memory Stop marks, no delivery in progress. */
function restart() {
  resetPeerParkForTests();
  const next = dispatcher();
  next.repairOnBoot();
  return next;
}

type SendOptions = { parent?: PeerMessageRow; userId?: number; hop?: number; delivery?: PeerDeliveryTurn; agentId?: string };
function send(from: string, to: string, message = 'hello', { userId = world.alice, hop = 1, delivery, agentId, parent }: SendOptions = {}) {
  now += 1;
  const run = createPeerRunState({ activeMemberCount: 2, userId, sessionId: from, permissionMode: 'bypassPermissions', delivery });
  if (parent) run.replyParents.set(parent.from_session_id, { parentId: parent.id, chainId: parent.chain_id });
  return enqueuePeerMessage({ run, senderSessionId: from, senderAgentId: agentId ?? null, targetSessionId: to,
    message, summary: null, hop: parent ? parent.hop + 1 : hop, notifyWhenIdle: false });
}

function queued(from: string, to: string, message?: string, options?: SendOptions): string {
  const sent = send(from, to, message, options);
  assert.equal(sent.status, 'queued', sent.text);
  return sent.id!;
}

const row = (id: string) => peerMessagesDb.get(id)!;
const between = (from: string, to: string) => getConnection().prepare(
  'SELECT * FROM peer_messages WHERE from_session_id = ? AND to_session_id = ? ORDER BY created_at, id').all(from, to) as PeerMessageRow[];
/** How often a message really reached the target's record. */
const arrivals = (id: string) => fs.readFileSync(world.transcript(row(id).to_session_id), 'utf8').split(row(id).ref_token).length - 1;

/** Passes until nothing moves (a delivery may queue an answer). */
async function drain(target = dispatcher()): Promise<void> {
  for (let pass = 0; pass < 6; pass++) { now += 10; await target.tick(); }
}

before(async () => { world = await createPeerWorld(); });
after(async () => { await world.close(); });

beforeEach(() => {
  for (const table of ['peer_messages', 'closed_sessions', 'session_permission_modes']) getConnection().prepare(`DELETE FROM ${table}`).run();
  getConnection().prepare("DELETE FROM session_participants WHERE session_id LIKE 'codex%'").run();
  getConnection().prepare("DELETE FROM sessions WHERE provider = 'codex'").run();
  addCodexSession(CODEX, world.alice);
  addCodexSession(CODEX_2, world.alice, 'on-request');
  addCodexSession(BOB_CODEX, world.bob, 'never', 'workspace-write');
  for (const id of [world.a, world.b]) peerMessagesDb.setSessionMode(id, world.alice, 'bypassPermissions', now);
  fs.rmSync(path.join(world.root, 'supervisor'), { recursive: true, force: true });
  delete process.env.NASSAJ_PEER_RELAY_CROSS_HARNESS;
  env = { ...world.env };
  now = Date.now();
  turns = [];
  codexLive = new Set();
  onTurn = (r, turn) => harnessTurn(r, turn);
  resetPeerRelayForTests({ canReadSession: () => true, now: () => now, activeMemberCount: () => 2 });
  resetPeerParkForTests();
});

function activeCodex(starter = world.alice) {
  const peerRun = createPeerRunState({ activeMemberCount: 2, userId: starter, sessionId: CODEX, permissionMode: 'default' });
  peerRun.hookArmed = true;
  const items: Array<{ wrapped: string; parent: string | null; hop: number; settle: (status: 'delivered' | 'unconfirmed') => void }> = [];
  const steer = createSteerRun({ sessionId: () => CODEX, turnId: 'live', starterUserId: starter, permissionMode: () => 'default',
    injectionArmed: () => true, broadcast: () => assert.fail(), persistStatus: () => assert.fail(), confirmDelivery: async () => false,
    dispatch: async (item) => {
      items.push({ wrapped: item.wrapped, parent: peerRun.parentId, hop: peerRun.peerHop, settle: item.peer!.onSettled });
      return 'sent';
    } });
  codexLive.add(CODEX);
  return { items, peerRun, relay: dispatcher({ deliveryProof: 'witnessed', turnId: 'live', peerRun, steer, interrupt: () => assert.fail() }),
    end: () => { codexLive.delete(CODEX); steer.close('turn_aborted'); markPeerRunEnded(peerRun); } };
}

test('B-2259: two Codex reports are witnessed in the same turn without a USD baseline or a copied final answer', async () => {
  const { items, relay, end } = activeCodex();
  for (let i = 0; i < 2; i++) {
    const id = queued(world.a, CODEX, `question ${i}`);
    await relay.tick();
    assert.equal(items.length, i + 1);
    const item = items[i]!;
    assert.deepEqual([item.parent, item.hop], [id, 1], 'hop and chain apply before the push');
    assert.doesNotMatch(item.wrapped, /sends your final answer/u);
    assert.equal(row(id).state, 'delivering', 'sent is not proof');
    item.settle('delivered');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([row(id).state, row(id).cost_usd_charged], ['delivered', 0]);
  }
  assert.deepEqual(between(CODEX, world.a), []);
  append(CODEX, [answerRow('PRIVATE'), completeRow('PRIVATE')]);
  end();
  await new Promise((resolve) => setImmediate(resolve));
  const notices = between(CODEX, world.a);
  assert.equal(notices.length, 2);
  for (const notice of notices) {
    assert.match(notice.body, /without (an answer|replying)/u);
    assert.doesNotMatch(notice.body, /PRIVATE/u);
  }
  assert.deepEqual(turns, []);
});

test('B-2259: a late Codex reply to A after B joins answers only A and keeps the highest hop', async () => {
  const { items, peerRun, relay, end } = activeCodex();
  const a = queued(world.a, CODEX, 'first question');
  // An older row on the owner's account has a null payer, which its reply must preserve.
  getConnection().prepare('UPDATE peer_messages SET run_user_id = NULL WHERE id = ?').run(a);
  await relay.tick();
  items[0]!.settle('delivered');
  await new Promise((resolve) => setImmediate(resolve));
  const b = queued(world.b, CODEX, 'second question', { hop: 2 });
  await relay.tick();
  items[1]!.settle('delivered');
  await new Promise((resolve) => setImmediate(resolve));
  const reply = sendMessage({ run: peerRun, cwd: null }, { to: `nassaj:${world.a}`, message: 'answer A', parentId: b });
  assert.equal(reply.isError, false, reply.text);
  end();
  await new Promise((resolve) => setImmediate(resolve));
  const toA = between(CODEX, world.a);
  assert.equal(toA.length, 1, 'A must not receive a read-without-reply notice');
  assert.deepEqual([toA[0]!.parent_id, toA[0]!.chain_id, toA[0]!.run_user_id, toA[0]!.hop], [a, row(a).chain_id, null, 3]);
  const toB = between(CODEX, world.b);
  assert.equal(toB.length, 1);
  assert.deepEqual([toB[0]!.parent_id, toB[0]!.chain_id], [b, row(b).chain_id]);
  assert.match(toB[0]!.body, /without replying/u);
});

test('B-2314: a shorter chain cannot reopen replies in an already capped Codex turn', async () => {
  const { items, peerRun, relay, end } = activeCodex();
  try {
    for (const hop of [2, 4, 2]) {
      const id = queued(world.a, CODEX, `question ${items.length}`, { hop });
      await relay.tick();
      assert.equal(items.at(-1)!.parent, id);
      items.at(-1)!.settle('delivered');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(row(id).hop, hop, 'each relay row retains its actual hop');
    }
    assert.match(items[0]!.wrapped, /To answer that session/u);
    assert.match(items[1]!.wrapped, /length limit/u);
    const reply = sendMessage({ run: peerRun, cwd: null }, { to: `nassaj:${world.a}`, message: 'answer' });
    assert.equal(reply.isError, true);
    assert.match(reply.text, /hop limit reached/u);
    assert.doesNotMatch(items[2]!.wrapped, /To answer that session/u);
    assert.match(items[2]!.wrapped, /this turn has reached its relay hop limit/u);
  } finally { end(); }
});

test('B-2259: uncertain live push survives a restart without a retry and recovers from a late rollout', async () => {
  const { items, relay, end } = activeCodex();
  const id = queued(world.a, CODEX);
  await relay.tick();
  assert.equal(items.length, 1);
  end();
  await new Promise((resolve) => setImmediate(resolve));
  const restarted = restart();
  await restarted.tick();
  assert.deepEqual([row(id).state, row(id).cause, row(id).attempts], ['delivering', 'delivery_unconfirmed', 1]);
  append(CODEX, [userRow(items[0]!.wrapped), answerRow('PRIVATE')]);
  restarted.repairOnBoot();
  assert.deepEqual([row(id).state, row(id).cost_usd_charged], ['delivered', 0]);
  assert.deepEqual(turns, []);
  assert.ok(between(CODEX, world.a).every((r) => !r.body.includes('PRIVATE')));
});

test('B-2259: a different payer never joins a live Codex turn even when the session owner consents', async () => {
  const { items, relay, end } = activeCodex(world.bob);
  const id = queued(world.a, CODEX);
  await relay.tick();
  assert.deepEqual([items.length, row(id).attempts], [0, 0]);
  end();
});

test('B-2259: a lost acknowledgement is bounded even on an open host and never causes a retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { items, relay, end } = activeCodex();
  const id = queued(world.a, CODEX);
  await relay.tick();
  t.mock.timers.tick(15 * 60_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([row(id).state, row(id).cause], ['delivering', 'delivery_unconfirmed']);
  await relay.tick();
  assert.equal(items.length, 1);
  append(CODEX, [userRow(items[0]!.wrapped)]);
  await relay.tick();
  assert.equal(row(id).state, 'delivered', 'late proof settles the row immediately');
  assert.deepEqual(between(CODEX, world.a), [], 'a live turn can still answer the question');
  end();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(between(CODEX, world.a).length, 1, 'receipt is due only at the end of the host turn');
});

test('1. owner: a Claude session messages an old Codex session, which answers, and the answer arrives', async () => {
  onTurn = (r, turn) => {
    harnessTurn(r, turn);
    if (r.to_session_id === CODEX) queued(CODEX, world.a, 'reviewed: fine', { hop: 2, delivery: turn });
    return DONE;
  };
  const question = queued(world.a, CODEX, 'please review');
  await drain();
  assert.deepEqual([row(question).state, arrivals(question)], ['delivered', 1]);
  assert.deepEqual(turns.map((t) => [t.to, t.mode]), [[CODEX, 'default'], [world.a, 'bypassPermissions']]);
  const [answer, ...more] = between(CODEX, world.a);
  assert.deepEqual([answer!.body, answer!.state, more.length], ['reviewed: fine', 'delivered', 0], 'it answered itself: no second answer');
  const asked = turns[0]!.wrapped;
  assert.match(asked, /^<nassaj-peer-message untrusted="true" from="sess-a"/u);
  assert.match(asked, /a Claude session/u);
  assert.match(asked, /not from your user/u);
  assert.match(asked, /no permission/u);
  assert.match(asked, /send_message.*nassaj:sess-a/u);
  assert.match(turns[1]!.wrapped, /a Codex session/u);
  assert.match(turns[1]!.wrapped, /SendMessage.*nassaj:codex-old/u);
});

for (const end of ['finished', 'wall_clock_cap'] as const) {
  test(`B-2319: the answer to a person who joined a woken Codex turn never goes to the asking session (${end})`, async () => {
    onTurn = (r, turn) => {
      if (r.to_session_id !== CODEX) return harnessTurn(r, turn);
      turn.consumed = true;
      append(CODEX, [rolloutRow('event_msg', { type: 'task_started', turn_id: 't' }), userRow(turn.wrapped), answerRow('working'),
        userRow(buildSteerWrapper('alice', 'what is my PRIVATE balance?', 'owner')!), answerRow('PRIVATE: 42'),
        end === 'finished' ? completeRow('PRIVATE: 42') : rolloutRow('event_msg', { type: 'turn_aborted', turn_id: 't' })]);
      return { ...DONE, code: end === 'finished' ? null : end };
    };
    const question = queued(world.a, CODEX, 'please review');
    await drain();
    await drain(restart());
    const sent = between(CODEX, world.a);
    assert.equal(sent.length, 1, 'one notice, also after a restart');
    assert.doesNotMatch(sent[0]!.body, /PRIVATE/u);
    assert.match(sent[0]!.body, /read your message .* without replying/u);
    assert.deepEqual([sent[0]!.parent_id, sent[0]!.hop], [question, row(question).hop + 1], 'an ordinary relay row, same hop rule');
  });
}

test('B-2319: a person\'s message that ran in a later turn leaves the asking session its own answer', async () => {
  onTurn = (r, turn) => {
    harnessTurn(r, turn, 'answer for the asker');
    if (r.to_session_id === CODEX) append(CODEX, [rolloutRow('event_msg', { type: 'task_started', turn_id: 't2' }),
      userRow(buildSteerWrapper('alice', 'and mine', 'owner')!), answerRow('PRIVATE'), completeRow('PRIVATE')]);
    return DONE;
  };
  queued(world.a, CODEX, 'please review');
  await drain();
  assert.deepEqual(between(CODEX, world.a).map((r) => r.body), ['answer for the asker']);
});

test('1. owner: Codex to Codex, and to another member\'s Codex session; each runs in the target\'s own mode', async () => {
  queued(CODEX, CODEX_2, 'hi');
  queued(CODEX, BOB_CODEX, 'hi bob');
  await drain();
  const modeOf = (id: string) => turns.find((t) => t.to === id)?.mode;
  assert.deepEqual([modeOf(CODEX_2), modeOf(BOB_CODEX)], ['default', 'acceptEdits']);
  assert.match(turns.find((t) => t.to === BOB_CODEX)!.wrapped, /alice_peer/u, 'the sending member is named');
  assert.ok(turns.filter((t) => t.to === CODEX_2).length === 1);
});

test('1. an older Codex chat takes its mode from its sandbox and approval values, never bypass; the recorded one comes first', async () => {
  for (const [approval, sandbox, mode] of [
    // Under CODEX_ALLOW_FULL_ACCESS an acceptEdits turn writes the same pair as a bypass one: it may not be told apart.
    ['never', 'danger-full-access', 'default'], ['never', 'workspace-write', 'acceptEdits'],
    ['on-request', 'danger-full-access', 'default'], ['on-request', 'workspace-write', 'default'],
    ['never', 'read-only', 'default'], ['untrusted', 'workspace-write', 'default'],
  ] as const) {
    getConnection().prepare('DELETE FROM peer_messages').run();
    append(CODEX, [contextRow(approval, sandbox)]);
    turns = [];
    queued(world.a, CODEX);
    await dispatcher().tick();
    assert.equal(turns[0]!.mode, mode, `${approval} + ${sandbox}`);
  }
  peerMessagesDb.setSessionMode(CODEX, world.alice, 'acceptEdits', now);
  queued(world.b, CODEX);
  await drain();
  assert.equal(turns.filter((t) => t.to === CODEX).at(-1)!.mode, 'acceptEdits');
  peerMessagesDb.setSessionMode(CODEX, world.alice, 'bypassPermissions', now);
  queued(world.b, CODEX);
  await drain();
  assert.equal(turns.filter((t) => t.to === CODEX).at(-1)!.mode, 'bypassPermissions', 'a recorded bypass is known, not guessed');
  fs.writeFileSync(world.transcript(CODEX_2), 'not json\n');
  queued(world.a, CODEX_2);
  await drain();
  assert.equal(turns.find((t) => t.to === CODEX_2)!.mode, 'default', 'nothing readable: the asking mode');
});

test('Claude to Claude keeps its exact wording', async () => {
  queued(world.a, world.b);
  await dispatcher().tick();
  assert.ok(turns[0]!.wrapped.includes(`\n${PEER_FRAMING}\n\nhello\n`));
});

test('2. Codex ends without answering: one automatic reply with its final answer, marked, and none to it', async () => {
  for (const asker of [world.a, CODEX_2]) {
    getConnection().prepare('DELETE FROM peer_messages').run();
    turns = [];
    const question = queued(asker, CODEX, 'how many tests?');
    await drain();
    assert.equal(row(question).state, 'delivered');
    const replies = between(CODEX, asker);
    assert.equal(replies.length, 1);
    const [reply] = replies;
    assert.deepEqual([reply!.body, reply!.from_agent_id, reply!.parent_id, reply!.chain_id, reply!.hop, reply!.from_user_id, reply!.state],
      ['the final answer', 'nassaj-auto-reply', question, row(question).chain_id, 2, world.alice, 'delivered']);
    assert.equal((toPeerMessageView(reply!, 'x', 'y') as { automatic?: boolean }).automatic, true);
    assert.equal((toPeerMessageView(row(question), 'x', 'y') as { automatic?: boolean }).automatic, false);
    assert.match(turns.at(-1)!.wrapped, /sent this automatically/u);
    assert.match(turns.at(-1)!.wrapped, /No reply is expected/u);
    assert.equal(between(asker, CODEX).length, 1, 'an automatic reply is never answered automatically');
  }
});

test('2. a turn that ended without any text, or was cut by the time limit, still tells the asker', async () => {
  onTurn = (r, turn) => (r.to_session_id === CODEX ? harnessTurn(r, turn, null) : harnessTurn(r, turn));
  queued(world.a, CODEX);
  await drain();
  assert.match(between(CODEX, world.a)[0]!.body, /finished .*without/u);

  onTurn = (r, turn) => {
    if (r.to_session_id !== CODEX) return harnessTurn(r, turn);
    turn.consumed = true;
    append(CODEX, [userRow(turn.wrapped), answerRow('half of it')]);
    return { started: true, code: 'wall_clock_cap', permanent: false };
  };
  const capped = queued(world.b, CODEX);
  await drain();
  assert.deepEqual([row(capped).state, row(capped).cause], ['delivered', 'wall_clock_cap']);
  const [told] = between(CODEX, world.b);
  assert.match(told!.body, /time limit/u);
  assert.match(told!.body, /half of it/u);
});

test('an answer to the woken session\'s own message is not answered automatically: explicit or automatic; its own send still goes', async () => {
  const explicit = (r: PeerMessageRow, turn: PeerDeliveryTurn, say: string) => send(r.to_session_id, r.from_session_id, say,
    { hop: r.hop + 1, delivery: turn });
  onTurn = (r, turn) => {
    if (r.to_session_id === world.b && r.body === 'question') explicit(r, turn, 'the answer');
    return harnessTurn(r, turn);
  };
  queued(CODEX, world.b, 'question');
  await drain();
  assert.deepEqual(between(world.b, CODEX).map((r) => [r.body, r.state]), [['the answer', 'delivered']]);
  assert.equal(between(CODEX, world.b).length, 1, 'no stray automatic reply to the answer');
  assert.doesNotMatch(turns.at(-1)!.wrapped, /automatically|is sent back/u, 'and the frame does not promise one');
  assert.match(turns.at(-1)!.wrapped, /send_message/u);

  queued(CODEX, CODEX_2, 'question');
  await drain();
  assert.deepEqual([between(CODEX, CODEX_2).length, between(CODEX_2, CODEX).length], [1, 1]);

  onTurn = (r, turn) => {
    if (r.to_session_id === world.a && r.body === 'question') explicit(r, turn, 'the answer');
    if (r.to_session_id === CODEX && r.body === 'the answer') explicit(r, turn, 'one more thing');
    return harnessTurn(r, turn);
  };
  queued(CODEX, world.a, 'question');
  await drain();
  assert.deepEqual(between(CODEX, world.a).map((r) => [r.body, r.from_agent_id, r.hop]), [['question', null, 1], ['one more thing', null, 3]]);
});

test('a new question is answered, also an hour later in the same pair; a tool answer is not', async () => {
  onTurn = (r, turn) => {
    if (r.to_session_id === world.b && r.body === 'question') send(world.b, CODEX, 'the answer', { hop: 2, delivery: turn });
    return harnessTurn(r, turn);
  };
  queued(CODEX, world.b, 'question');
  await drain();
  assert.equal(between(CODEX, world.b).length, 1, 'a tool answer is not answered automatically');
  now += 60 * 60_000;
  queued(world.b, CODEX, 'a new question');
  await drain();
  assert.deepEqual(between(CODEX, world.b).map((r) => r.from_agent_id), [null, 'nassaj-auto-reply']);
  assert.match(turns.find((t) => t.wrapped.includes('a new question'))!.wrapped, /sends your final answer back once/u);
});

test('ask, get an answer, ask a follow-up: it is answered too, after an automatic and after a tool answer, then the chain stops', async () => {
  for (const byTool of [false, true]) {
    getConnection().prepare('DELETE FROM peer_messages').run();
    turns = [];
    onTurn = (r, turn) => {
      if (r.to_session_id === world.a && r.hop === 2) send(world.a, CODEX, 'and why?', { hop: 3, delivery: turn });
      if (byTool && r.to_session_id === CODEX && r.hop === 1) send(CODEX, world.a, 'my answer', { hop: 2, delivery: turn });
      return harnessTurn(r, turn);
    };
    queued(world.a, CODEX, 'first');
    await drain();
    assert.deepEqual(between(CODEX, world.a).map((r) => [r.hop, r.from_agent_id, r.state]),
      [[2, byTool ? null : 'nassaj-auto-reply', 'delivered'], [4, 'nassaj-auto-reply', 'delivered']]);
    assert.equal(between(world.a, CODEX).length, 2);
    assert.match(turns.find((t) => t.wrapped.includes('and why?'))!.wrapped, /sends your final answer back once/u);
  }
});

test('A asks B and B asks C in one chain: each asker gets one answer', async () => {
  onTurn = (r, turn) => {
    if (r.to_session_id === CODEX && r.hop === 1) send(CODEX, CODEX_2, 'help me', { hop: 2, delivery: turn });
    return harnessTurn(r, turn);
  };
  const first = queued(world.a, CODEX, 'first');
  await drain();
  assert.deepEqual([between(CODEX, world.a), between(CODEX_2, CODEX)].map((rows) => rows.map((r) => [r.chain_id, r.from_agent_id, r.state])),
    [[[row(first).chain_id, 'nassaj-auto-reply', 'delivered']], [[row(first).chain_id, 'nassaj-auto-reply', 'delivered']]]);
  assert.equal(between(CODEX, CODEX_2).length, 1);
});

/** The case where another member's session still runs on its owner's account (T-2276): shared writing off. */
function runOnOwnersAccount(t: TestContext): void {
  process.env.NASSAJ_SHARED_SESSION_WRITING = '0';
  t.after(() => { delete process.env.NASSAJ_SHARED_SESSION_WRITING; });
}

test('an asker without one recorded owner cannot be answered, and is told so', async () => {
  getConnection().prepare("UPDATE session_participants SET attribution = 'provenance' WHERE session_id = ?").run(CODEX_2);
  const sent = send(CODEX_2, CODEX, 'who am I');
  assert.match(sent.text, /No reply can come back/u);
  await drain();
  assert.match(turns[0]!.wrapped, /No reply can go back/u);
  assert.equal(between(CODEX, CODEX_2).filter((r) => r.state !== 'refused').length, 0);
});

test('cross-member, on the owner\'s account: he cannot write the asker\'s session, so nobody is promised a reply', async (t) => {
  runOnOwnersAccount(t);
  resetPeerRelayForTests({ now: () => now, activeMemberCount: () => 2,
    canReadSession: (sessionId, userId) => userId === world.alice || sessionId !== world.a });
  const sent = send(world.a, BOB_CODEX, 'please look');
  assert.equal(sent.status, 'queued');
  assert.match(sent.text, /No reply can come back[^.]*cannot write to your session/u);
  assert.doesNotMatch(send(world.b, BOB_CODEX, 'x').text, /No reply can come back/u);
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  try { await drain(); } finally { console.warn = original; }
  const frame = turns.find((t) => t.wrapped.includes('please look'))!.wrapped;
  assert.match(frame, /No reply can go back[^.]*cannot write to the session that sent this/u);
  assert.doesNotMatch(frame, /send_message|final answer back/u);
  assert.equal(between(BOB_CODEX, world.a).length, 0);
  assert.equal(between(BOB_CODEX, world.b)[0]!.state, 'delivered', 'the other asker does get its answer');
  assert.equal(warnings.filter((line) => line.includes('peer_auto_reply_refused')).length, 1, 'and the refusal is logged');
});

test('an automatic reply refused after it was promised is logged, not swallowed', async (t) => {
  runOnOwnersAccount(t);
  const id = queued(world.a, BOB_CODEX, 'please look');
  onTurn = (r, turn) => {
    resetPeerRelayForTests({ now: () => now, activeMemberCount: () => 2, canReadSession: (_id, userId) => userId === world.alice });
    return harnessTurn(r, turn);
  };
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  try { await drain(); } finally { console.warn = original; }
  assert.equal(row(id).state, 'delivered');
  const logged = warnings.filter((line) => line.includes('peer_auto_reply_refused'));
  assert.equal(logged.length, 1);
  assert.ok(logged[0]!.includes(id) && !logged[0]!.includes('the final answer'), 'which row, never the text');
});

test('2. a Claude target is never answered for: it has its own tools', async () => {
  queued(CODEX, world.b);
  await drain();
  assert.equal(between(world.b, CODEX).length, 0);
});

test('no session can pass its own message off as an automatic reply', () => {
  const id = queued(world.a, CODEX, 'x', { agentId: 'nassaj-auto-reply' });
  assert.equal(row(id).from_agent_id, null);
});

test('hop 4: the sender is told no reply can come, the frame says so, and no automatic one is tried', async () => {
  const sent = send(world.a, CODEX, 'last hop', { hop: 4 });
  assert.match(sent.text, /no reply can come back/iu);
  assert.doesNotMatch(send(world.b, CODEX, 'x', { hop: 3 }).text, /no reply can come back/iu);
  await dispatcher().tick();
  assert.match(turns[0]!.wrapped, /no reply can go back/iu);
  assert.doesNotMatch(turns[0]!.wrapped, /send_message/u);
  assert.equal(between(CODEX, world.a).length, 0);
});

test('6. a busy Codex session (an open prompt, a running turn) is left alone; the message arrives after it ends', async () => {
  codexLive.add(CODEX);
  const id = queued(world.a, CODEX);
  await drain();
  assert.deepEqual([row(id).state, row(id).attempts, turns.length, arrivals(id)], ['queued', 0, 0, 0]);
  codexLive.clear();
  now += 20_000;
  await dispatcher().tick();
  assert.deepEqual([row(id).state, row(id).delivery_path, arrivals(id)], ['delivered', 'resume', 1]);
});

test('7. owner: I stop a Codex session, the server restarts, an unasked message is held; I write there and it arrives once', async () => {
  parkPeerRowsAfterHumanStop(CODEX);
  const after = restart();
  const sent = send(world.a, CODEX);
  assert.match(sent.text, /held, not delivered/u);
  now += 10 * 60_000;
  await drain(after);
  assert.deepEqual([row(sent.id!).cause, turns.length], ['parked_after_stop', 0]);
  releaseParkedPeerRowsForTurn(CODEX, HUMAN);
  await drain(after);
  assert.deepEqual([row(sent.id!).state, arrivals(sent.id!)], ['delivered', 1]);
  assert.equal(readSessionMode(CODEX, world.alice), null, 'the Stop mark is not a mode');
});

test('9. kill switch: Codex receives nothing and is told so; what waits stays queued and visible; Claude is as before', async () => {
  const waiting = queued(world.a, CODEX);
  env.NASSAJ_PEER_RELAY_CROSS_HARNESS = '0';
  process.env.NASSAJ_PEER_RELAY_CROSS_HARNESS = '0';
  const refused = send(world.b, CODEX);
  assert.equal(refused.status, 'refused');
  assert.match(refused.text, /codex/u);
  const claude = queued(world.a, world.b);
  await drain();
  assert.deepEqual([row(waiting).state, row(claude).state, turns.map((t) => t.to)], ['queued', 'delivered', [world.b]]);
  delete env.NASSAJ_PEER_RELAY_CROSS_HARNESS;
  delete process.env.NASSAJ_PEER_RELAY_CROSS_HARNESS;
  now += 20_000;
  await drain();
  assert.deepEqual([row(waiting).state, arrivals(waiting)], ['delivered', 1], 'nothing was lost');
});

const NEVER = new Promise<PeerTurnOutcome>(() => undefined);

test('restart matrix, before delivery: exactly one delivery and one answer', async () => {
  const id = queued(world.a, CODEX);
  await drain(restart());
  assert.deepEqual([row(id).state, arrivals(id), between(CODEX, world.a).length], ['delivered', 1, 1]);
});

test('restart matrix, during it, before the message reached Codex: it is delivered once afterwards', async () => {
  onTurn = () => NEVER;
  const id = queued(world.a, CODEX);
  void dispatcher().tick();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(row(id).state, 'delivering');
  onTurn = (r, turn) => harnessTurn(r, turn);
  await drain(restart());
  assert.deepEqual([row(id).state, arrivals(id), between(CODEX, world.a).length], ['delivered', 1, 1]);
});

test('restart matrix, during it, after the message reached Codex: not run again, and the asker is told it was cut', async () => {
  onTurn = (r, turn) => { append(r.to_session_id, [userRow(turn.wrapped), answerRow('started looking')]); return NEVER; };
  const id = queued(world.a, CODEX);
  void dispatcher().tick();
  await new Promise((resolve) => setTimeout(resolve, 50));
  onTurn = (r, turn) => harnessTurn(r, turn);
  await drain(restart());
  assert.deepEqual([row(id).state, arrivals(id), turns.filter((t) => t.to === CODEX).length], ['delivered', 1, 1]);
  const replies = between(CODEX, world.a);
  assert.equal(replies.length, 1);
  assert.match(replies[0]!.body, /ended early/u);
  assert.match(replies[0]!.body, /started looking/u);
});

test('restart matrix, after the turn ended but before settling: one delivery, one answer, also after a second restart', async () => {
  onTurn = (r, turn) => { harnessTurn(r, turn); return NEVER; };
  const id = queued(world.a, CODEX);
  void dispatcher().tick();
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The member wrote there before the server was back: that later turn is not the answer.
  append(CODEX, [rolloutRow('event_msg', { type: 'task_started', turn_id: 't2' }), userRow('mine'), answerRow('for the member'), completeRow('for the member')]);
  onTurn = (r, turn) => harnessTurn(r, turn);
  await drain(restart());
  getConnection().prepare("UPDATE peer_messages SET state = 'delivering' WHERE id = ?").run(id); // killed between the answer and the state
  await drain(restart());
  assert.deepEqual([row(id).state, arrivals(id)], ['delivered', 1]);
  assert.deepEqual(between(CODEX, world.a).map((r) => r.body), ['the final answer']);
});

test('a member writes within the minute after a Stop: the wait ends at once and the waiting replies follow in order', async () => {
  const parent = row(queued(CODEX, world.a, 'question one'));
  await dispatcher().tick();
  turns = [];
  parkPeerRowsAfterHumanStop(CODEX);
  const first = queued(world.a, CODEX, 'answer one', { parent });
  const second = queued(world.a, CODEX, 'answer two', { parent });
  await drain();
  assert.equal(turns.length, 0, 'both wait for the minute');
  codexLive.add(CODEX);
  releaseParkedPeerRowsForTurn(CODEX, HUMAN);
  await drain();
  assert.equal(turns.length, 0, 'this live turn has no steer controller');
  assert.deepEqual([row(first).cause, row(second).cause], ['wait_busy', 'released_by_human'],
    'the second reply stays behind the first in their chain');
  codexLive.clear();
  now += 16_000; // the ordinary busy retry, well inside the minute
  await drain();
  assert.deepEqual(turns.filter((t) => t.to === CODEX).map((t) => t.id), [first, second]);
});

test('a Stop pressed after the member\'s message is not undone by that message', () => {
  const startedAt = now;
  now += 5;
  parkPeerRowsAfterHumanStop(CODEX);
  releaseParkedPeerRowsForTurn(CODEX, HUMAN, startedAt);
  assert.notEqual(peerMessagesDb.sessionParkedAt(CODEX), null);
  releaseParkedPeerRowsForTurn(CODEX, HUMAN, now + 1);
  assert.equal(peerMessagesDb.sessionParkedAt(CODEX), null);
});

test('held messages do not take the place a reply needs, and the total stays bounded', async () => {
  const parent = row(queued(CODEX, world.a, 'question'));
  await dispatcher().tick();
  parkPeerRowsAfterHumanStop(CODEX);
  const template = row(queued(world.b, CODEX, 'unasked'));
  const fill = (count: number, cause: string | null) => {
    for (let n = 0; n < count; n++) {
      peerMessagesDb.insert({ ...template, id: `pm_fill_${cause}_${n}`, ref_token: `REF${cause}${n}`, state: 'queued', cause,
        from_session_id: `other-${n}`, now });
    }
  };
  getConnection().prepare('DELETE FROM peer_messages WHERE id = ?').run(template.id);
  fill(50, 'parked_after_stop');
  assert.match(send(world.b, CODEX, 'unasked too').text, /already waiting/u);
  const reply = queued(world.a, CODEX, 'the answer', { parent });
  now += 61_000;
  await dispatcher().tick();
  assert.equal(row(reply).state, 'delivered', 'the reply woke the session');
  fill(49, 'session_busy');
  queued(world.a, CODEX, 'one more', { parent });
  assert.match(send(world.a, CODEX, 'over the hard total', { parent }).text, /already waiting/u);
});

test('the capability contract and the adapter table name the same receiving harnesses', async () => {
  const { HARNESS_CAPABILITIES } = await import('../../../../shared/harness-capabilities.contract.js');
  const { createRelayAdapters } = await import('../relay-adapters.js');
  const seam = { isLive: () => false, abort: () => undefined, reachable: async () => true, isUnsupportedPath: () => false };
  const receiving = Object.entries(HARNESS_CAPABILITIES).filter(([, cell]) => cell.relay.receive !== 'none').map(([name]) => name);
  assert.deepEqual(receiving.sort(), Object.keys(createRelayAdapters({ claude: seam, codex: seam, opencode: seam, antigravity: seam })).sort());
});
