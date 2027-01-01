/* eslint-disable boundaries/dependencies -- the rule is proven on the real membership predicates. */
/**
 * T-2276 — owner (Jamil, 2026-12-23): «نعم، شغّلها بحساب المرسل، طبق هذا الاصلاح».
 * Whose account a relayed message runs on: the member whose account its sending run is on. The
 * rules, over the real database, intake, dispatcher, automatic reply and membership predicates;
 * only the turn is simulated, by the record row the harness writes. The real launch, bridge and
 * prompts are in claude-sdk.sender-account.acceptance.test.ts, the real CLIs in
 * scripts/smoke/peer-relay-cross-harness.live.mjs --sender-account.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

import { getConnection, peerMessagesDb, projectMembersDb, projectsDb, sessionsDb, type PeerMessageRow } from '@/modules/database/index.js';
import { formatLocalEnginePin } from '@/services/isolation/local-engine-pin.js';
import { createSteerRun } from '@/modules/session-steer/index.js';
import { isSessionVisibleToUser, isSessionWritableByUser, isSharedSessionWriter } from '@/modules/websocket/services/chat-websocket.service.js';

import { sendAutoReply } from '../peer-auto-reply.js';
import { createPeerDispatcher, type PeerTurnOutcome } from '../peer-dispatcher.js';
import { describePeerSessions } from '../peer-session-list.js';
import { enqueuePeerMessage, peerRelayDeps, resetPeerRelayForTests } from '../peer-relay.service.js';
import { buildPeerDispatcherDependencies } from '../peer-relay.runtime.js';
import { createPeerRunState, markPeerRunEnded, type PeerDeliveryTurn, type PeerRunState } from '../peer-run.js';
import type { PeerSteerTarget } from '../peer-steer.js';
import { deliveryAccount } from '../peer-payer.js';
import { NON_USER_SOURCE_PREFIX } from '../peer-wire.js';
import { createRelayAdapters, type RelayAdapters } from '../relay-adapters.js';

import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../__fixtures__/peer-relay.real.json'), 'utf8'));
const CODEX = 'codex-bob';
const OPENCODE = 'opencode-bob';
const DONE: PeerTurnOutcome = { started: true, code: null, permanent: false };

type Turn = { to: string; user: number | null; mode: string; wrapped: string; delivery: PeerDeliveryTurn };

let world: PeerWorld;
let projectId = '';
let now = Date.now();
let turns: Turn[] = [];
/** What the harness answers instead of running, by session. */
let refuse: Map<string, string>;
let live: { sessionId: string; target: PeerSteerTarget } | null = null;

function addSession(sessionId: string, provider: string, owner: number): void {
  fs.writeFileSync(world.transcript(sessionId), '');
  sessionsDb.createSession(sessionId, provider, path.join(world.root, 'project'), sessionId, undefined, undefined, world.transcript(sessionId));
  getConnection().prepare(`INSERT INTO session_participants (session_id, user_id, role, attribution)
    VALUES (?, ?, 'owner', 'spawn')`).run(sessionId, owner);
}

const rollout = (type: string, payload: object) => ({ timestamp: new Date().toISOString(), type, payload });

/** The rows the target's harness writes for one woken turn. */
function recordTurn(sessionId: string, wrapped: string): void {
  const rows = sessionId === CODEX ? [
    rollout('event_msg', { type: 'task_started', turn_id: 't' }),
    rollout('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: wrapped }] }),
    rollout('event_msg', { type: 'task_complete', turn_id: 't', last_agent_message: 'the codex answer' }),
  ] : [{ ...fixture.syntheticUserLine, sessionId, message: { role: 'user', content: NON_USER_SOURCE_PREFIX + wrapped } }];
  fs.appendFileSync(world.transcript(sessionId), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
}

/** OpenCode keeps its conversations in a database; here that store is the file recordTurn writes. */
const openCodeStore = {
  position: (file: string) => fs.statSync(file).size,
  findProof: (file: string, _id: string, _from: number, ref: string) => (fs.readFileSync(file, 'utf8').includes(ref) ? 'proven' as const : 'absent' as const),
};

function dispatcher() {
  const base = { isLive: () => false, abort: () => undefined, reachable: async () => true, isUnsupportedPath: () => false };
  const deps = buildPeerDispatcherDependencies({
    env: world.env, isSessionRunLive: (id) => live?.sessionId === id, harnessReachable: async () => true, ledgerCostUsd: async () => null,
    findSteerTarget: (id) => (live?.sessionId === id ? live.target : null), codex: base,
    runTurn: async (row, turn, mode, user) => {
      turns.push({ to: row.to_session_id, user, mode, wrapped: turn.wrapped, delivery: turn });
      const code = refuse.get(row.to_session_id);
      if (code) return { started: false, code, permanent: true };
      turn.consumed = true;
      recordTurn(row.to_session_id, turn.wrapped);
      turn.onResult({ subtype: 'success', totalCostUsd: 1, isError: false });
      return DONE;
    },
  });
  const { findProof } = deps;
  return createPeerDispatcher({ ...deps, now: () => now, ownerHold: () => null,
    findProof: (row, file) => (row.to_session_id === OPENCODE ? openCodeStore.findProof(file, OPENCODE, 0, row.ref_token) : findProof(row, file)) });
}

/** An adapter table whose OpenCode answers automatically, as the real one does. */
function automaticAnswer(): RelayAdapters {
  const none = { isLive: () => false, reachable: async () => true, abort: () => undefined, isUnsupportedPath: () => false };
  const { claude } = createRelayAdapters({ claude: none });
  return { claude, opencode: { ...claude, label: 'OpenCode', finalAnswer: () => ({ text: 'the automatic answer', finished: true }) } };
}

type SendOptions = { hop?: number; delivery?: PeerDeliveryTurn; steeredBy?: number };
function send(user: number, from: string, to: string, message = 'please look', { hop = 1, delivery, steeredBy }: SendOptions = {}) {
  now += 1;
  const run = createPeerRunState({ activeMemberCount: 2, userId: user, sessionId: from, permissionMode: 'bypassPermissions', delivery });
  if (steeredBy) run.foreignSenders = () => [steeredBy];
  return enqueuePeerMessage({ run, senderSessionId: from, senderAgentId: null, targetSessionId: to, message, summary: null, hop, notifyWhenIdle: false });
}

function queued(...args: Parameters<typeof send>): string {
  const sent = send(...args);
  assert.equal(sent.status, 'queued', sent.text);
  return sent.id!;
}

const row = (id: string) => peerMessagesDb.get(id)!;
const between = (from: string, to: string) => getConnection().prepare(
  'SELECT * FROM peer_messages WHERE from_session_id = ? AND to_session_id = ? ORDER BY created_at, id').all(from, to) as PeerMessageRow[];
async function drain(passes = 5): Promise<void> {
  const target = dispatcher();
  for (let pass = 0; pass < passes; pass++) { now += 20_000; await target.tick(); }
}

/** A turn `starter` started in `sessionId`, open to a mid-turn message. */
function runningTurn(sessionId: string, starter: number): { run: PeerRunState; end: () => void } {
  const steer = createSteerRun({ sessionId: () => sessionId, turnId: randomUUID(), starterUserId: starter,
    permissionMode: () => 'bypassPermissions', injectionArmed: () => true, broadcast: () => undefined,
    persistStatus: () => undefined, confirmDelivery: async () => true });
  const run = createPeerRunState({ activeMemberCount: 2, userId: starter, sessionId, permissionMode: 'bypassPermissions' });
  run.hookArmed = true;
  live = { sessionId, target: { peerRun: run, steer, interrupt: () => undefined } };
  return { run, end: () => { steer.close('input_closed'); markPeerRunEnded(run); live = null; } };
}

before(async () => {
  world = await createPeerWorld();
  addSession(CODEX, 'codex', world.bob);
  addSession(OPENCODE, 'opencode', world.bob);
  addSession('agy-bob', 'antigravity', world.bob);
  const pin = formatLocalEnginePin({ serverId: 'lm1', ownerId: world.bob, origin: 'http://127.0.0.1:1234' });
  for (const [id, provider] of [['local-claude', 'claude'], ['local-codex', 'codex']] as const) {
    addSession(id, provider, world.bob);
    getConnection().prepare('UPDATE sessions SET engine_provider = ? WHERE session_id = ?').run(pin, id);
  }
  const project = projectsDb.getProjectPath(path.join(world.root, 'project'))!;
  projectId = project.project_id;
});
after(async () => { await world.close(); });

beforeEach(() => {
  getConnection().prepare('DELETE FROM peer_messages').run();
  for (const member of [world.alice, world.bob]) projectMembersDb.addAndRotateProjectAccess(projectId, member, 'member', world.alice);
  fs.rmSync(path.join(world.root, 'supervisor'), { recursive: true, force: true });
  delete process.env.NASSAJ_SHARED_SESSION_WRITING;
  for (const [id, owner] of [[world.a, world.alice], [world.b, world.alice], [world.c, world.bob]] as const) {
    peerMessagesDb.setSessionMode(id, owner, 'bypassPermissions', now);
    peerMessagesDb.setCostTotal(id, 0.5, now);
  }
  resetPeerRelayForTests({ canReadSession: isSessionVisibleToUser, isProjectMember: isSharedSessionWriter, now: () => now });
  now = Date.now();
  turns = [];
  refuse = new Map();
  live = null;
});

test('رسالة من جلستي إلى جلسة كلود أو Codex لعضو آخر تعمل بحسابي لا بحسابه', async () => {
  const toClaude = queued(world.alice, world.a, world.c);
  const toCodex = queued(world.alice, world.a, CODEX);
  await dispatcher().tick();
  assert.deepEqual([row(toClaude).state, row(toCodex).state], ['delivered', 'delivered']);
  // The third turn is Codex's automatic answer, back to her own session.
  assert.deepEqual(turns.map((turn) => [turn.to, turn.user]), [[world.c, world.alice], [CODEX, world.alice], [world.a, world.alice]]);
  assert.ok(turns[0]!.wrapped.includes('alice_peer'), 'the session is Bob\'s: it is told another member wrote');
  assert.equal(peerMessagesDb.strictSpawnOwner(world.c), world.bob);
});

test('the mode stays the session\'s own: the sender\'s recorded mode there is never read', async () => {
  peerMessagesDb.setSessionMode(world.c, world.bob, 'default', now);
  peerMessagesDb.setSessionMode(world.c, world.alice, 'bypassPermissions', now);
  queued(world.alice, world.a, world.c);
  await dispatcher().tick();
  assert.deepEqual([turns[0]?.user, turns[0]?.mode], [world.alice, 'default']);
});

test('the reply, by tool or automatic, runs on the asker\'s account and names the session\'s owner', async () => {
  const asked = queued(world.alice, world.a, world.c);
  await dispatcher().tick();
  // Bob's session answers with its own tool, from the turn it was woken for (Alice's account).
  const reply = queued(world.alice, world.c, world.a, 'done', { hop: 2, delivery: turns[0]!.delivery });
  assert.equal(row(reply).parent_id, asked);
  const toCodex = queued(world.alice, world.a, CODEX);
  await drain();
  const [automatic] = between(CODEX, world.a);
  assert.equal(automatic?.id, `pm_auto_${toCodex}`);
  assert.deepEqual([row(reply).state, automatic!.state], ['delivered', 'delivered']);
  const answers = turns.filter((turn) => turn.to === world.a);
  assert.deepEqual(answers.map((turn) => turn.user), [world.alice, world.alice]);
  for (const { wrapped } of answers) {
    assert.ok(wrapped.includes('bob_peer') && !wrapped.includes('same owner'), wrapped.slice(0, 400));
  }
});

test('OpenCode, Antigravity and a chat on a local model: delivered on their owner\'s account, and the send result says so; the answer is still the asker\'s', async () => {
  const sent = send(world.alice, world.a, OPENCODE);
  assert.equal(sent.status, 'queued', sent.text);
  assert.match(sent.text, /runs on the account of that session's owner/u);
  assert.doesNotMatch(send(world.alice, world.a, world.c).text, /on the account of that session's owner/u);
  const account = (id: string) => deliveryAccount({ run_user_id: world.alice, to_user_id: world.bob, to_session_id: id }).userId;
  assert.deepEqual([OPENCODE, 'agy-bob', 'local-claude', 'local-codex'].map(account), Array(4).fill(world.bob));
  assert.deepEqual([world.c, CODEX].map(account), Array(2).fill(world.alice));
  getConnection().prepare('DELETE FROM peer_messages WHERE to_session_id = ?').run(world.c);
  await dispatcher().tick();
  assert.deepEqual(turns.map((turn) => [turn.to, turn.user]), [[OPENCODE, world.bob]]);
  const answer = queued(world.bob, OPENCODE, world.a, 'the answer', { hop: 2, delivery: turns[0]!.delivery });
  await dispatcher().tick();
  assert.equal(row(answer).state, 'delivered');
  assert.equal(turns.at(-1)!.user, world.alice, 'Alice asked, so Alice pays, though Bob\'s run sent it');
});

test('Bob steered Alice\'s turn: what it sends runs on Alice\'s account, attributed to Bob', async () => {
  const id = queued(world.alice, world.a, world.c, 'from a steered turn', { steeredBy: world.bob });
  assert.equal(row(id).from_user_id, world.bob);
  await dispatcher().tick();
  assert.equal(turns[0]?.user, world.alice);
  assert.ok(!turns[0]!.wrapped.includes('same owner'));
});

test('a woken session\'s own message to a third one is its run\'s: the payer on Claude', async () => {
  queued(world.alice, world.a, world.c);
  await dispatcher().tick();
  queued(world.alice, world.c, CODEX, 'and you?', { hop: 2, delivery: turns[0]!.delivery });
  await dispatcher().tick();
  assert.deepEqual([turns[1]?.to, turns[1]?.user], [CODEX, world.alice]);
});

test('H1: a session busy with its owner\'s turn: the other member\'s message waits, then runs on the sender\'s account', async () => {
  const turn = runningTurn(world.c, world.bob);
  const id = queued(world.alice, world.a, world.c);
  await drain(2);
  assert.deepEqual([row(id).state, turns.length, turn.run.parentId], ['queued', 0, null], 'it did not join Bob\'s turn');
  turn.end();
  now += 20_000;
  await dispatcher().tick();
  assert.equal(row(id).delivery_path, 'resume');
  assert.deepEqual(turns.map((one) => one.user), [world.alice]);
});

test('H1: a turn the sender started in that session takes their message at once', async () => {
  const turn = runningTurn(world.c, world.alice);
  const id = queued(world.alice, world.a, world.c);
  await dispatcher().tick();
  assert.deepEqual([row(id).state, row(id).delivery_path, turn.run.parentId], ['delivering', 'steer', id]);
  assert.equal(turns.length, 0);
  turn.end();
});

test('H1: another member\'s waiting message does not hold back the turn starter\'s own, and runs first once the turn ends', async () => {
  const turn = runningTurn(world.c, world.alice);
  const waiting = queued(world.bob, world.d, world.c, 'from Bob');
  const [mine, later] = [queued(world.alice, world.a, world.c, 'from Alice'), queued(world.alice, world.a, world.c, 'from Alice again')];
  await dispatcher().tick();
  assert.deepEqual([row(mine).state, row(mine).delivery_path, turn.run.parentId], ['delivering', 'steer', mine]);
  assert.deepEqual([row(waiting).state, row(waiting).cause, row(waiting).attempts, row(later).state],
    ['queued', 'wait_account', 0, 'queued']);
  recordTurn(world.c, `${row(mine).ref_token}`);
  turn.end();
  await drain();
  assert.deepEqual(turns.map((one) => one.user).slice(0, 2), [world.bob, world.alice], 'the waiting message did not lose its place');
  assert.deepEqual([row(waiting).state, row(later).state], ['delivered', 'delivered']);
});

test('H1: with nothing of the starter\'s to deliver, another member\'s message just waits', async () => {
  const turn = runningTurn(world.c, world.alice);
  const waiting = queued(world.bob, world.d, world.c);
  await drain(2);
  assert.deepEqual([row(waiting).state, turn.run.parentId, turns.length], ['queued', null, 0]);
  turn.end();
});

test('H1: a message queued before the update joins as it always did, under the starter\'s steer consent', async () => {
  const id = queued(world.alice, world.a, world.c);
  getConnection().prepare('UPDATE peer_messages SET run_user_id = NULL WHERE id = ?').run(id);
  const turn = runningTurn(world.c, world.bob);
  await dispatcher().tick();
  assert.equal(row(id).delivery_path, 'steer');
  turn.end();
});

test('a message queued before the update, and the shared-writing switch at 0: the session\'s owner, as before', async () => {
  const old = queued(world.alice, world.a, world.c);
  getConnection().prepare('UPDATE peer_messages SET run_user_id = NULL WHERE id = ?').run(old);
  await dispatcher().tick();
  assert.equal(turns[0]?.user, world.bob);
  // A reply to it stays the session owner's too: who ran the asking turn was not recorded.
  const reply = queued(world.bob, world.c, world.a, 'done', { hop: 2, delivery: turns[0]!.delivery });
  assert.equal(row(reply).run_user_id, null);
  process.env.NASSAJ_SHARED_SESSION_WRITING = '0';
  queued(world.alice, world.a, CODEX);
  await dispatcher().tick();
  assert.equal(turns.find((turn) => turn.to === CODEX)?.user, world.bob);
});

const REMOVED = 'شخص غير مضاف في مشروع لا يمكنه الكتابة فيه';
const targets = () => [world.c, CODEX, OPENCODE, 'agy-bob', 'local-claude'];

test(`${REMOVED}: refused at send to every harness, told to ask to be added, and marked in the list`, () => {
  projectMembersDb.remove(projectId, world.alice);
  const run = createPeerRunState({ activeMemberCount: 2, userId: world.alice, sessionId: world.a, permissionMode: 'default' });
  const listed = describePeerSessions({ run, sessionId: world.a, cwd: null, cursor: null }, peerRelayDeps()).split('\n');
  for (const target of [...targets(), world.b]) {
    assert.equal(isSessionWritableByUser(target, world.alice), false, 'she reads it, and writes nowhere in it (ADR-282)');
    const sent = send(world.alice, world.a, target);
    assert.equal(sent.status, 'refused', target);
    assert.match(sent.text, /ask to be added to the project/u);
    assert.equal(row(sent.id!).cause, 'sender_not_in_project');
    assert.match(listed.find((line) => line.includes(`nassaj:${target} `)) ?? '', /cannot receive messages from you.*added to its project/u);
  }
  process.env.NASSAJ_SHARED_SESSION_WRITING = '0';
  assert.equal(send(world.alice, world.a, world.c).status, 'refused', 'and with shared writing off');
});

test(`${REMOVED}: removed after the send, every waiting message is refused at delivery, older rows included`, async () => {
  const ids = [world.c, CODEX, OPENCODE].map((target) => queued(world.alice, world.a, target));
  const old = queued(world.alice, world.b, world.d);
  getConnection().prepare('UPDATE peer_messages SET run_user_id = NULL WHERE id IN (?, ?)').run(ids[2], old);
  projectMembersDb.remove(projectId, world.alice);
  await drain(4);
  for (const id of [...ids, old]) assert.deepEqual([row(id).state, row(id).cause], ['refused', 'sender_not_in_project']);
  assert.equal(turns.length, 0, 'nothing ran on anyone\'s account');
  assert.deepEqual(getConnection().prepare('SELECT COUNT(*) AS n FROM peer_messages').get(), { n: 4 }, 'and no notice');
});

test(`${REMOVED}, ولا يستطيع التوجيه: his message never joins a running turn, his own or another's`, async () => {
  const id = queued(world.alice, world.a, world.c);
  projectMembersDb.remove(projectId, world.alice);
  const turn = runningTurn(world.c, world.alice);
  await dispatcher().tick();
  assert.deepEqual([row(id).state, row(id).cause, turn.run.parentId], ['refused', 'sender_not_in_project', null]);
  turn.end();
  // Steering an added member's run lends him nothing: that run's message is refused too.
  projectMembersDb.addAndRotateProjectAccess(projectId, world.alice, 'member', world.alice);
  projectMembersDb.remove(projectId, world.bob);
  assert.equal(send(world.alice, world.a, world.c, 'after his steer', { steeredBy: world.bob }).status, 'refused');
});

test(`${REMOVED}: neither a tool reply nor the automatic one of a session on his account passes`, async () => {
  const asked = queued(world.alice, world.a, OPENCODE);
  await dispatcher().tick();
  assert.deepEqual([row(asked).state, turns[0]!.user], ['delivered', world.bob]);
  projectMembersDb.remove(projectId, world.bob);
  const reply = send(world.bob, OPENCODE, world.a, 'by tool', { hop: 2, delivery: turns[0]!.delivery });
  assert.equal(reply.status, 'refused');
  assert.equal(row(reply.id!).cause, 'sender_not_in_project');
  assert.match(send(world.alice, world.a, OPENCODE, 'again').text, /No reply can come back/u, 'the asker is told before waiting');
  sendAutoReply(automaticAnswer(), row(asked), 'ended');
  assert.deepEqual(between(OPENCODE, world.a).map((one) => [one.state, one.cause]).at(-1), ['refused', 'sender_not_in_project']);
});

test(`${REMOVED}: an answer paid by an asker who was removed is refused at delivery, though its sender is a member`, async () => {
  queued(world.alice, world.a, OPENCODE);
  await dispatcher().tick();
  const answer = queued(world.bob, OPENCODE, world.a, 'the answer', { hop: 2, delivery: turns[0]!.delivery });
  assert.deepEqual([row(answer).from_user_id, row(answer).run_user_id], [world.bob, world.alice]);
  projectMembersDb.remove(projectId, world.alice);
  await drain(2);
  assert.deepEqual([row(answer).state, row(answer).cause], ['refused', 'sender_not_in_project']);
  assert.equal(turns.length, 1, 'nothing ran on her account');
});

test('ليس لي حساب Codex: لا تعمل بحساب غيري، ويصلني السبب مرة واحدة', async () => {
  refuse.set(CODEX, 'CREDENTIAL_NOT_LINKED');
  const id = queued(world.alice, world.a, CODEX, 'please review the parser');
  await drain();
  assert.deepEqual([row(id).state, row(id).cause], ['failed', 'CREDENTIAL_NOT_LINKED']);
  assert.deepEqual(turns.filter((turn) => turn.to === CODEX).map((turn) => turn.user), [world.alice], 'tried once, on her account only');
  const notices = between(CODEX, world.a);
  assert.deepEqual(notices.map((notice) => [notice.id, notice.state]), [[`pm_notice_${id}`, 'delivered']]);
  const [told] = turns.filter((turn) => turn.to === world.a);
  assert.equal(told!.user, world.alice);
  assert.ok(told!.wrapped.includes('This is a notice from nassaj') && told!.wrapped.includes('CREDENTIAL_NOT_LINKED')
    && told!.wrapped.includes('please review the parser'), told!.wrapped);
});

test('H2: a tool reply that fails does not count as the answer, and its session gets one notice', async () => {
  const asked = queued(world.alice, world.a, CODEX);
  await dispatcher().tick();
  getConnection().prepare('DELETE FROM peer_messages WHERE id = ?').run(`pm_auto_${asked}`);
  const reply = queued(world.alice, CODEX, world.a, 'by tool', { hop: 2, delivery: turns[0]!.delivery });
  refuse.set(world.a, 'session_workspace_forbidden');
  now += 1000;
  await dispatcher().tick();
  assert.equal(row(reply).state, 'failed');
  assert.equal(peerMessagesDb.answeredInChain(row(asked).chain_id, CODEX, world.a, 0), false);
  assert.equal(between(world.a, CODEX).filter((one) => one.id === `pm_notice_${reply}`).length, 1);
});

test('H2: never a notice about a notice, and a hop-4 message still gets its one', async () => {
  refuse.set(world.c, 'CREDENTIAL_NOT_LINKED');
  refuse.set(world.a, 'CREDENTIAL_NOT_LINKED');
  const id = queued(world.alice, world.a, world.c, 'last hop', { hop: 4 });
  await drain(8);
  const all = getConnection().prepare('SELECT id, state, hop FROM peer_messages ORDER BY created_at').all();
  assert.deepEqual(all, [{ id, state: 'failed', hop: 4 }, { id: `pm_notice_${id}`, state: 'failed', hop: 4 }]);
});

test('H2: whatever the reason, a message that never started is reported: no conversation record, or parked for 72 hours', async () => {
  const missing = queued(world.alice, world.a, world.c, 'no record');
  getConnection().prepare('UPDATE sessions SET jsonl_path = NULL WHERE session_id = ?').run(world.c);
  await dispatcher().tick();
  sessionsDb.createSession(world.c, 'claude', path.join(world.root, 'project'), 'Gamma', undefined, undefined, world.transcript(world.c));
  assert.equal(row(missing).cause, 'no_transcript');
  assert.equal(between(world.c, world.a).at(-1)?.id, `pm_notice_${missing}`);
  const parked = queued(world.alice, world.a, CODEX, 'parked');
  getConnection().prepare("UPDATE peer_messages SET cause = 'parked_after_stop', updated_at = 1 WHERE id = ?").run(parked);
  await dispatcher().tick();
  assert.equal(row(parked).cause, 'parked_expired');
  assert.equal(between(CODEX, world.a).at(-1)?.id, `pm_notice_${parked}`);
});
