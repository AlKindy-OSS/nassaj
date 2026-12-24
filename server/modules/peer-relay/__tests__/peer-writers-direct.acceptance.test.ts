/**
 * T-2212 (owner 2026-12-14): «ما يحتاج قائمة ثقة … كل عضو يملك صلاحية الكتابة في المشروع».
 * A peer message from ANY member who can write the target session's project is
 * delivered with no hold, no approval and no trust list — by the same paths as a
 * same-member message: into the running turn when it can be steered, else by a
 * resume turn once the target is idle. A member who cannot write is refused.
 *
 * Real pieces: repository, ledger, proof scan, steer controller, Claude streaming
 * input, relay hook. The CLI is simulated as in peer-live-steer.acceptance.test.ts.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

import { getConnection, peerMessagesDb } from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/dependencies -- the real Claude streaming-input generator is what this suite proves.
import { createClaudeReceiptPrompt } from '@/modules/providers/list/claude/claude-receipt-identity.js';
import { createSteerRun } from '@/modules/session-steer/index.js';

import { createPeerDispatcher, type PeerTurnOutcome } from '../peer-dispatcher.js';
import { decidePeerToolUse } from '../peer-hook.js';
import { createPeerHookDependencies, enqueuePeerMessage, resetPeerRelayForTests } from '../peer-relay.service.js';
import { buildPeerDispatcherDependencies } from '../peer-relay.runtime.js';
import { createPeerRunState, markPeerRunEnded, type PeerDeliveryTurn, type PeerRunState } from '../peer-run.js';
import type { PeerSteerTarget } from '../peer-steer.js';
import { NON_USER_SOURCE_PREFIX, PEER_FRAMING, PEER_STEER_FRAMING } from '../peer-wire.js';

import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../__fixtures__/peer-relay.real.json'), 'utf8'));

let world: PeerWorld;
before(async () => { world = await createPeerWorld(); });
after(async () => { await world.close(); });

let runLive = false;
let target: PeerSteerTarget | null = null;
let next: () => Promise<IteratorResult<Record<string, any>>> = async () => ({ done: true, value: undefined });
let endRun: () => void = () => undefined;
const resumes: Array<{ wrapped: string; runUserId: number | null }> = [];
/** Who may write which session (ADR-089 predicate stand-in): `${userId}:${sessionId}`. */
let writable = new Set<string>();

const resumeTurn = (turn: PeerDeliveryTurn, runUserId: number | null): PeerTurnOutcome => {
  resumes.push({ wrapped: turn.wrapped, runUserId });
  turn.consumed = true;
  fs.appendFileSync(world.transcript(world.b), `${JSON.stringify({ ...fixture.syntheticUserLine, sessionId: world.b,
    message: { role: 'user', content: NON_USER_SOURCE_PREFIX + turn.wrapped } })}\n`);
  turn.onResult({ subtype: 'success', totalCostUsd: 3.4, isError: false });
  return { started: true, code: null, permanent: false };
};

function dispatcher() {
  return createPeerDispatcher(buildPeerDispatcherDependencies({
    env: world.env, isSessionRunLive: () => runLive, harnessReachable: async () => true,
    ledgerCostUsd: async () => null,
    runTurn: async (_row, turn, _mode, runUserId) => resumeTurn(turn, runUserId),
    findSteerTarget: (sessionId) => (runLive && sessionId === world.b ? target : null),
  }));
}

/** A human turn on Alice's sess-b (started by `starter`), mid-turn, armed for steer as claude-sdk.js arms it (minus the CLI). */
async function aliceTurn(starter = world.alice): Promise<{ steer: ReturnType<typeof createSteerRun>; peerRun: PeerRunState }> {
  const steer = createSteerRun({ sessionId: () => world.b, turnId: randomUUID(), starterUserId: starter,
    permissionMode: () => 'bypassPermissions', injectionArmed: () => true, broadcast: () => undefined,
    persistStatus: () => undefined, confirmDelivery: async () => true });
  const peerRun = createPeerRunState({ activeMemberCount: 2, userId: starter, sessionId: world.b,
    permissionMode: 'bypassPermissions' });
  peerRun.hookArmed = true;
  peerRun.foreignSenders = () => steer.foreignSenderUserIds();
  const prompt = createClaudeReceiptPrompt({ capability: null, command: 'long task', content: 'long task',
    userId: starter, sessionId: world.b, release: new Promise(() => undefined), steer });
  const stream = prompt.make() as AsyncGenerator<Record<string, any>>;
  await stream.next();
  next = () => stream.next();
  target = { peerRun, steer, interrupt: () => undefined };
  endRun = () => { steer.close('input_closed'); markPeerRunEnded(peerRun); };
  runLive = true;
  return { steer, peerRun };
}

/** Bob's session sess-c sends to Alice's sess-b. */
function bobSends(message = 'please add the release note') {
  const run = createPeerRunState({ activeMemberCount: 2, userId: world.bob, sessionId: world.c, permissionMode: 'bypassPermissions' });
  return enqueuePeerMessage({ run, senderSessionId: world.c, senderAgentId: null, targetSessionId: world.b,
    message, summary: null, hop: 1, notifyWhenIdle: false });
}

const UNWRITABLE = 'refused: no nassaj session you can see has that id; use ListAgents';

const row = (id: string) => peerMessagesDb.get(id)!;
const holdRows = () => (getConnection().prepare('SELECT COUNT(*) AS n FROM peer_holds').get() as { n: number }).n;

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeEach(() => {
  getConnection().prepare('DELETE FROM peer_messages').run();
  getConnection().prepare('DELETE FROM peer_holds').run();
  fs.writeFileSync(world.transcript(world.b), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`);
  fs.rmSync(path.join(world.root, 'supervisor'), { recursive: true, force: true });
  writable = new Set([`${world.bob}:${world.b}`, `${world.alice}:${world.b}`, `${world.alice}:${world.a}`]);
  resetPeerRelayForTests({ canReadSession: (sessionId, userId) => writable.has(`${userId}:${sessionId}`) });
  peerMessagesDb.setSessionMode(world.b, world.alice, 'bypassPermissions', Date.now());
  peerMessagesDb.setCostTotal(world.b, 3.0, Date.now());
  resumes.length = 0;
  runLive = false;
  target = null;
});

test('owner: another member who can write the project reaches my idle session with no approval and no hold', async () => {
  const sent = bobSends();
  assert.equal(sent.status, 'queued', sent.text);
  assert.match(sent.text, /^SUCCESS \(not an error\): nassaj queued this message/u);
  assert.equal(holdRows(), 0, 'no hold, no approval card');
  assert.equal(row(sent.id!).from_user_id, world.bob);
  await dispatcher().tick();
  assert.equal(row(sent.id!).state, 'delivered');
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0]!.runUserId, world.bob, 'the turn runs on the sender\'s own account (T-2276)');
  const wrapped = resumes[0]!.wrapped;
  assert.ok(wrapped.includes('bob_peer'), 'the frame names the real sending member');
  assert.ok(!wrapped.includes('same owner'), 'never "same owner" for another member');
  assert.ok(!wrapped.includes(PEER_FRAMING), 'not the same-owner frame');
  assert.ok(wrapped.startsWith('<nassaj-peer-message untrusted="true" '), 'still the untrusted wrapper');
});

test('owner: another member\'s message joins his own running turn in my session within seconds (live steer, cross-member frame)', async () => {
  await aliceTurn(world.bob);
  const sent = bobSends();
  assert.equal(sent.status, 'queued', sent.text);
  const pending = Promise.race([next(), new Promise<'timeout'>((resolve) => { setTimeout(() => resolve('timeout'), 3000).unref?.(); })]);
  await dispatcher().tick();
  const injected = await pending;
  assert.notEqual(injected, 'timeout', 'the running turn received nothing');
  const content = ((injected as IteratorResult<Record<string, any>>).value).message.content as string;
  assert.equal(row(sent.id!).delivery_path, 'steer');
  assert.ok(content.includes('bob_peer'), 'the mid-turn frame names the sending member');
  assert.ok(!content.includes('same owner'));
  assert.ok(!content.includes(PEER_STEER_FRAMING), 'not the same-owner steer frame');
  assert.equal(resumes.length, 0);
  endRun();
  runLive = false;
});

test('a member who cannot write the target\'s project is refused as if the id were unknown; nothing is held or queued', () => {
  writable.delete(`${world.bob}:${world.b}`);
  const sent = bobSends();
  assert.equal(sent.status, 'refused');
  assert.equal(sent.text, UNWRITABLE);
  assert.equal(holdRows(), 0);
});

test('ADR-280 D1: another member\'s send is queued whatever the target\'s mode', () => {
  peerMessagesDb.setSessionMode(world.b, world.alice, 'default', Date.now());
  const sent = bobSends();
  assert.equal(sent.status, 'queued', sent.text);
});

/** Alice's turn on sess-b after Bob's steer joined it; returns a SendMessage to `to` from that turn. */
async function aliceTurnSteeredByBob(to: string) {
  const { steer, peerRun } = await aliceTurn();
  const queued = steer.enqueue({ clientMsgId: 'c1', senderUserId: world.bob, senderName: 'bob', text: 'also ping them',
    wrapped: 'also ping them', uuid: randomUUID() });
  assert.equal(queued.ok, true);
  const hookDeps = createPeerHookDependencies(() => false);
  return () => (decidePeerToolUse(peerRun, { tool_name: 'SendMessage', session_id: world.b,
    tool_input: { to: `nassaj:${to}`, message: 'hello' } }, hookDeps) as any).hookSpecificOutput.permissionDecisionReason as string;
}

test('H2/C1: after Bob steers Alice\'s turn, a send needs BOTH their write rights; it is attributed to Bob', async () => {
  peerMessagesDb.setSessionMode(world.a, world.alice, 'bypassPermissions', Date.now());
  const send = await aliceTurnSteeredByBob(world.a);
  assert.equal(send(), UNWRITABLE, 'Alice writes Alpha, Bob does not: refused');
  writable.add(`${world.bob}:${world.a}`);
  assert.match(send(), /^SUCCESS/u, 'both write Alpha');
  const sent = peerMessagesDb.listForSession(world.a, 10).find((r) => r.state === 'queued')!;
  assert.equal(sent.from_user_id, world.bob, 'attributed to the steer\'s author, not the run\'s starter');
  assert.equal(sent.run_user_id, world.alice, 'and paid by the member whose account the run is on (T-2276)');
  endRun();
  runLive = false;
});

test('C1 (no escalation): Bob writes Gamma, Alice does not ⇒ a send from her turn that Bob steered is refused', async () => {
  writable.add(`${world.bob}:${world.c}`);
  const send = await aliceTurnSteeredByBob(world.c);
  assert.equal(send(), UNWRITABLE, 'Bob\'s steer never lends Alice his write rights');
  assert.equal(peerMessagesDb.listForSession(world.c, 10).filter((r) => r.state === 'queued').length, 0);
  endRun();
  runLive = false;
});

for (const [who, starter] of [['another member\'s message', 'my'], ['my message', 'another member\'s']] as const) {
  test(`H1 (T-2276): ${who} does not join ${starter} running turn: it waits, then runs on its sender's account`, async () => {
    const { peerRun } = await aliceTurn(starter === 'my' ? world.alice : world.bob);
    const sender = starter === 'my' ? world.bob : world.alice;
    const from = starter === 'my' ? world.c : world.a;
    const run = createPeerRunState({ activeMemberCount: 2, userId: sender, sessionId: from, permissionMode: 'bypassPermissions' });
    const sent = enqueuePeerMessage({ run, senderSessionId: from, senderAgentId: null, targetSessionId: world.b,
      message: 'note', summary: null, hop: 1, notifyWhenIdle: false });
    await dispatcher().tick();
    assert.deepEqual([row(sent.id!).state, row(sent.id!).attempts, peerRun.parentId], ['queued', 0, null]);
    endRun();
    runLive = false;
    getConnection().prepare('UPDATE peer_messages SET next_attempt_at = NULL').run();
    await dispatcher().tick();
    assert.equal(row(sent.id!).delivery_path, 'resume');
    assert.deepEqual(resumes.map((resume) => resume.runUserId), [sender]);
  });
}

test('I1 and B-2002, a message queued by an older build: it joins another member\'s turn, names its sender, reads no quota', async () => {
  await aliceTurn(world.bob); // Bob is running a turn in Alice's session
  const run = createPeerRunState({ activeMemberCount: 2, userId: world.alice, sessionId: world.a, permissionMode: 'bypassPermissions' });
  const sent = enqueuePeerMessage({ run, senderSessionId: world.a, senderAgentId: null, targetSessionId: world.b,
    message: 'note for the turn', summary: null, hop: 1, notifyWhenIdle: false });
  assert.equal(sent.status, 'queued', sent.text);
  getConnection().prepare('UPDATE peer_messages SET run_user_id = NULL WHERE id = ?').run(sent.id);
  const pending = Promise.race([next(), new Promise<'timeout'>((resolve) => { setTimeout(() => resolve('timeout'), 3000).unref?.(); })]);
  await dispatcher().tick();
  const injected = await pending;
  assert.notEqual(injected, 'timeout');
  assert.equal(row(sent.id!).delivery_path, 'steer');
  const content = ((injected as IteratorResult<Record<string, any>>).value).message.content as string;
  assert.ok(content.includes('alice_peer'), 'names the sender to the turn Bob started');
  assert.ok(!content.includes(PEER_STEER_FRAMING) && !content.includes('same owner'));
  endRun();
  runLive = false;
});

test('a hold still waiting from before T-2212 expires at dispatcher start (hold_retired) and is never delivered', async () => {
  const now = Date.now();
  getConnection().prepare(`INSERT INTO peer_holds (id, chain_id, from_user_id, from_session_id, from_mode, to_user_id,
    to_session_id, body, body_sha256, body_bytes, hop, hold_causes, state, expires_at, created_at, updated_at)
    VALUES ('ph_old', 'pc_old', ?, ?, 'bypass', ?, ?, 'old', 'x', 3, 1, 'cross_member', 'held', ?, ?, ?)`)
    .run(world.bob, world.c, world.alice, world.b, now + 60_000, now, now);
  const started = dispatcher();
  started.start();
  started.stop();
  const hold = getConnection().prepare('SELECT state, cause FROM peer_holds WHERE id = ?').get('ph_old');
  assert.deepEqual(hold, { state: 'expired', cause: 'hold_retired' });
  assert.equal((getConnection().prepare('SELECT COUNT(*) AS n FROM peer_messages').get() as { n: number }).n, 0);
  assert.equal(resumes.length, 0);
});
