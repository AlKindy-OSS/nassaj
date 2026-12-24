/**
 * ADR-280 §5 — a message the target may have taken is never run again: in the owner's words,
 * «الرسالة تصل مرة واحدة، ولو تعذّرت قراءة سجل الجلسة». For every harness that receives, over the
 * real repository, ledger, proof and automatic messages, and each one's own kind of record; only
 * the turn is simulated, by writing what the harness writes.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, afterEach, before, beforeEach } from 'node:test';

import { SANDBOX_HOME } from '@/shared/__tests__/sandbox-home.js';
import { getConnection, peerMessagesDb, sessionsDb, type PeerMessageRow } from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/no-unknown -- the real repair a resume runs, which rewrites the record.
import { repairTranscriptFile } from '@/services/transcript-block-repair.js';

import { createPeerDispatcher, type PeerTurnOutcome } from '../peer-dispatcher.js';
import { resetPeerParkForTests } from '../peer-park.js';
import { enqueuePeerMessage, resetPeerRelayForTests } from '../peer-relay.service.js';
import { buildPeerDispatcherDependencies } from '../peer-relay.runtime.js';
import { createPeerRunState, type PeerDeliveryTurn } from '../peer-run.js';
import { createRelayAdapters, targetOwnerResolver } from '../relay-adapters.js';

import { addAgySession, agyAnswer, agyBrain, agyLogs, agyNotice, agyUser } from './agy-transcript.test.fixture.js';
import { addOpenCodeSession, openCodeDbPath, storeAnswer, storeUser } from './opencode-store.test.fixture.js';
import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../__fixtures__/peer-relay.real.json'), 'utf8'));
const AGY = '10000000-0000-4000-8000-000000000001';
const OC = 'ses_old';
const CODEX = 'codex-old';
const MINUTE = 60_000;
const DONE: PeerTurnOutcome = { started: true, code: null, permanent: false };

/** One harness's session: its record on disk, and what a turn that took `wrapped` leaves there. */
type Target = { name: string; id: () => string; record: () => string; take: (wrapped: string) => void; answer: () => void };

let world: PeerWorld;
let now = Date.now();
let turns: string[] = [];
let onTurn: (turn: PeerDeliveryTurn) => PeerTurnOutcome;
let live: Set<string>;
const locked = new Map<string, number>();

const brain = () => agyBrain(SANDBOX_HOME, world.alice, AGY);
const store = () => openCodeDbPath(SANDBOX_HOME, world.alice);
const append = (id: string, line: object) => fs.appendFileSync(world.transcript(id), `${JSON.stringify(line)}\n`);
const rollout = (type: string, payload: object) => append(CODEX, { type, payload });

const TARGETS: Target[] = [
  { name: 'Claude', id: () => world.b, record: () => world.transcript(world.b), answer: () => undefined,
    take: (wrapped) => append(world.b, { ...fixture.syntheticUserLine, sessionId: world.b, message: { role: 'user',
      content: fixture.syntheticUserLine.message.content.replace(/<nassaj-peer-message[\s\S]*$/u, '') + wrapped } }) },
  { name: 'Codex', id: () => CODEX, record: () => world.transcript(CODEX),
    answer: () => rollout('event_msg', { type: 'task_complete', last_agent_message: 'the answer' }),
    take: (wrapped) => rollout('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: wrapped }] }) },
  { name: 'OpenCode', id: () => OC, record: store, take: (wrapped) => storeUser(store(), OC, wrapped), answer: () => storeAnswer(store(), OC, 'the answer') },
  { name: 'Antigravity', id: () => AGY, record: () => agyLogs(brain()), take: (wrapped) => agyUser(brain(), wrapped), answer: () => agyAnswer(brain(), 'the answer') },
];

function lock(file: string): void {
  if (!locked.has(file)) locked.set(file, fs.statSync(file).mode);
  fs.chmodSync(file, 0);
}
function unlock(): void {
  for (const [file, mode] of locked) fs.chmodSync(file, mode);
  locked.clear();
}

const seam = () => ({ isLive: (id: string) => live.has(id), abort: () => undefined, reachable: async () => true, isUnsupportedPath: () => false });
const adapters = () => createRelayAdapters({ claude: seam(), codex: seam(), opencode: seam(), antigravity: seam() });

function dispatcher() {
  return createPeerDispatcher({ ...buildPeerDispatcherDependencies({
    env: world.env, adapters: adapters(), isSessionRunLive: () => false, harnessReachable: async () => true, ledgerCostUsd: async () => null,
    runTurn: async (row, turn) => { turns.push(row.id); return onTurn(turn); },
  }), now: () => now });
}
/** A new server process over the same database. */
function restart() {
  resetPeerParkForTests();
  const next = dispatcher();
  next.repairOnBoot();
  return next;
}

function queued(to: string, message = 'hello'): string {
  now += 1;
  const run = createPeerRunState({ activeMemberCount: 2, userId: world.alice, sessionId: world.a, permissionMode: 'bypassPermissions' });
  const sent = enqueuePeerMessage({ run, senderSessionId: world.a, senderAgentId: null, targetSessionId: to, message, summary: null, hop: 1, notifyWhenIdle: false });
  assert.equal(sent.status, 'queued', sent.text);
  return sent.id!;
}
const row = (id: string) => peerMessagesDb.get(id)!;
const toAsker = (from: string) => getConnection().prepare('SELECT * FROM peer_messages WHERE from_session_id = ? AND to_session_id = ? ORDER BY created_at')
  .all(from, world.a) as PeerMessageRow[];
async function drain(target: ReturnType<typeof dispatcher>, passes = 6): Promise<void> {
  for (let pass = 0; pass < passes; pass++) { now += 10; await target.tick(); }
}

/** A turn that takes the message (or not), then leaves its record as `after` says. */
const turnOf = (target: Target, { takes = true, after = () => undefined as void } = {}) => (turn: PeerDeliveryTurn): PeerTurnOutcome => {
  turn.consumed = true;
  if (takes) { target.take(turn.wrapped); target.answer(); }
  after();
  return DONE;
};
/** The server is killed during the turn: the row stays claimed, and nobody settles it. */
async function killedDuring(target: Target, id: string, work: (wrapped: string) => void): Promise<void> {
  let begun = false;
  const first = createPeerDispatcher({ ...buildPeerDispatcherDependencies({
    env: world.env, adapters: adapters(), isSessionRunLive: () => false, harnessReachable: async () => true, ledgerCostUsd: async () => null,
    runTurn: (claimed, turn) => { turns.push(claimed.id); work(turn.wrapped); begun = true; return new Promise<PeerTurnOutcome>(() => undefined); },
  }), now: () => now });
  void first.tick();
  for (let i = 0; i < 100 && !begun; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(row(id).state, 'delivering', target.name);
}

before(async () => { world = await createPeerWorld(); });
after(async () => { await world.close(); });
afterEach(unlock);

beforeEach(() => {
  for (const table of ['peer_messages', 'session_permission_modes']) getConnection().prepare(`DELETE FROM ${table}`).run();
  for (const provider of ['antigravity', 'opencode', 'codex']) getConnection().prepare('DELETE FROM sessions WHERE provider = ?').run(provider);
  fs.rmSync(path.join(SANDBOX_HOME, '.nassaj-users'), { recursive: true, force: true });
  const project = path.join(world.root, 'project');
  addAgySession(brain(), { owner: world.alice, project });
  addOpenCodeSession(store(), { sessionId: OC, owner: world.alice, project });
  fs.writeFileSync(world.transcript(CODEX), '');
  sessionsDb.createSession(CODEX, 'codex', project, CODEX, undefined, undefined, world.transcript(CODEX));
  getConnection().prepare("INSERT INTO session_participants (session_id, user_id, role, attribution) VALUES (?, ?, 'owner', 'spawn')").run(CODEX, world.alice);
  fs.rmSync(path.join(world.root, 'supervisor'), { recursive: true, force: true });
  now = Date.now();
  turns = [];
  live = new Set();
  // The asker is busy, so what is sent to it stays where the test can read it.
  live.add(world.a);
  resetPeerRelayForTests({ canReadSession: () => true, now: () => now, activeMemberCount: () => 2, targetOwner: targetOwnerResolver(adapters()) });
  resetPeerParkForTests();
});

for (const target of TARGETS) {
  test(`${target.name}: the record cannot be read when the turn ends: nothing is run again, and it is delivered once it can`, async () => {
    const id = queued(target.id());
    onTurn = turnOf(target, { after: () => lock(target.record()) });
    const server = dispatcher();
    await drain(server);
    assert.deepEqual([row(id).state, row(id).cause, turns.length], ['delivering', 'delivery_unconfirmed', 1]);
    now += 2 * MINUTE;
    await drain(server);
    unlock();
    await drain(server);
    assert.deepEqual([row(id).state, turns.length], ['delivered', 1]);
  });

  test(`${target.name}: the record cannot be read when the server starts: the same, also over a second restart`, async () => {
    const id = queued(target.id());
    await killedDuring(target, id, (wrapped) => { target.take(wrapped); target.answer(); });
    lock(target.record());
    onTurn = turnOf(target);
    now += MINUTE;
    await drain(restart());
    await drain(restart());
    assert.deepEqual([row(id).state, turns.length], ['delivering', 1]);
    unlock();
    await drain(restart());
    assert.deepEqual([row(id).state, turns.length], ['delivered', 1]);
  });

  test(`${target.name}: a record that stays unreadable ends as failed, the asker is told once, and later messages go on`, async () => {
    const id = queued(target.id());
    onTurn = turnOf(target, { after: () => lock(target.record()) });
    const server = dispatcher();
    await drain(server);
    now += 5 * MINUTE;
    await drain(restart());
    assert.equal(row(id).state, 'delivering', 'the wait is one, whatever restarts');
    now += 6 * MINUTE;
    await drain(server);
    assert.deepEqual([row(id).state, row(id).cause, turns.length], ['failed', 'delivery_unconfirmed', 1]);
    const told = toAsker(target.id());
    assert.equal(told.length, 1);
    assert.match(told[0]!.body, /could not be read.*not known whether.*not sent again/su);
    unlock();
    onTurn = turnOf(target);
    const next = queued(target.id(), 'a later one');
    await drain(server);
    assert.deepEqual([row(next).state, row(id).state, turns], ['delivered', 'failed', [id, next]]);
  });

  test(`${target.name}: readable again and the message is not there: it never arrived, so it is delivered then, once`, async () => {
    const id = queued(target.id());
    onTurn = turnOf(target, { takes: false, after: () => lock(target.record()) });
    const server = dispatcher();
    await drain(server);
    assert.equal(row(id).state, 'delivering');
    unlock();
    onTurn = turnOf(target);
    await drain(server);
    assert.deepEqual([row(id).state, turns.length], ['delivered', 2]);
  });

  test(`${target.name}: a turn that outlives the server and the time cap, and takes the message only then, is not repeated`, async () => {
    const id = queued(target.id());
    let wrapped = '';
    await killedDuring(target, id, (text) => { wrapped = text; });
    onTurn = turnOf(target);
    live.add(target.id());
    const server = restart();
    now += 16 * MINUTE;
    await drain(server);
    assert.equal(turns.length, 1, 'it still works: nothing starts beside it');
    target.take(wrapped);
    target.answer();
    live.delete(target.id());
    now += MINUTE;
    await drain(server);
    assert.deepEqual([row(id).state, turns.length], ['delivered', 1]);
    if (target.name !== 'Claude') assert.deepEqual(toAsker(target.id()).map((reply) => reply.body), ['the answer']);
  });
}

test('before a second claim an unreadable record holds the message too: the first attempt may be in it', async () => {
  const id = queued(CODEX);
  onTurn = turnOf(TARGETS[1]!, { takes: false });
  const server = dispatcher();
  await drain(server, 1);
  assert.deepEqual([row(id).state, row(id).cause], ['queued', 'no_delivery_proof']);
  lock(world.transcript(CODEX));
  now += 2 * MINUTE;
  await drain(server);
  assert.deepEqual([row(id).state, row(id).cause, turns.length], ['delivering', 'delivery_unconfirmed', 1]);
});

test('a turn that never started took nothing: an unreadable record does not hold its message', async () => {
  const id = queued(CODEX);
  onTurn = () => { lock(world.transcript(CODEX)); return { started: false, code: 'session_busy', permanent: false }; };
  await drain(dispatcher(), 1);
  assert.deepEqual([row(id).state, row(id).cause, row(id).attempts], ['queued', 'session_busy', 0]);
});

/** An old conversation from before agy kept the full transcript: only the short one, with `turnsBefore` old turns. */
function shortTranscriptOnly(turnsBefore: number): void {
  for (let i = 0; i < turnsBefore; i++) agyAnswer(brain(), `an old answer ${i} ${'x'.repeat(200)}`);
  fs.rmSync(path.join(agyLogs(brain()), 'transcript_full.jsonl'));
}

for (const [size, stepsBefore] of [['smaller', 0], ['larger', 60]] as const) {
  for (const killed of [false, true]) {
    test(`Antigravity: the turn that takes the message starts a full transcript, ${size} than the short one${killed ? ', and the server dies in it' : ''}: once, with its answer`, async () => {
      shortTranscriptOnly(30);
      const short = path.join(agyLogs(brain()), 'transcript.jsonl');
      const claimedAt = fs.statSync(short).size;
      const work = (wrapped: string) => {
        agyUser(brain(), wrapped);
        for (let i = 0; i < stepsBefore; i++) agyNotice(brain());
        agyAnswer(brain(), 'the answer');
        for (let i = 0; i < stepsBefore; i++) agyNotice(brain());
        const full = fs.statSync(path.join(agyLogs(brain()), 'transcript_full.jsonl')).size;
        assert.equal(full > claimedAt, size === 'larger', `full ${full}, short at claim ${claimedAt}`);
      };
      const id = queued(AGY);
      onTurn = (turn) => { turn.consumed = true; work(turn.wrapped); return DONE; };
      if (killed) await killedDuring(TARGETS[3]!, id, work);
      const server = killed ? restart() : dispatcher();
      now += 2 * MINUTE;
      await drain(server);
      now += 2 * MINUTE;
      await drain(server);
      assert.deepEqual([row(id).state, turns.length], ['delivered', 1]);
      assert.deepEqual(toAsker(AGY).map((reply) => reply.body), ['the answer']);
    });
  }
}

test('Codex: a record that became shorter than it was at the claim is read from its start', async () => {
  fs.writeFileSync(world.transcript(CODEX), `${JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', pad: 'x'.repeat(5000) } })}\n`);
  const id = queued(CODEX);
  onTurn = (turn) => { fs.writeFileSync(world.transcript(CODEX), ''); return turnOf(TARGETS[1]!)(turn); };
  const server = dispatcher();
  await drain(server);
  now += 2 * MINUTE;
  await drain(server);
  assert.deepEqual([row(id).state, turns.length, toAsker(CODEX).map((reply) => reply.body)], ['delivered', 1, ['the answer']]);
});

/**
 * Rewrites the record inside the delivery turn, before the message is taken: it is shorter than at the
 * claim, and the turn then grows it past the old offset.
 */
function rewrittenTurn(target: Target, rewrite: () => void) {
  const file = target.record();
  const claimedAt = fs.statSync(file).size;
  return (wrapped: string): void => {
    rewrite();
    const shorter = fs.statSync(file).size;
    assert.ok(shorter < claimedAt, `rewritten to ${shorter}, claimed at ${claimedAt}`);
    target.take(wrapped);
    target.answer();
    assert.ok(fs.statSync(file).size > claimedAt, 'grown past the offset of the claim');
  };
}

/** A vendor engine's malformed last tool block, which nassaj repairs when it resumes the session (B-421). */
function repairedInTurn(): void {
  const repair = repairTranscriptFile(world.transcript(world.b), undefined, { expectedSessionId: world.b });
  assert.equal(repair.repaired, 1, repair.reason);
}
const malformedBlock = () => append(world.b, { type: 'assistant', sessionId: world.b, message: { role: 'assistant', stop_reason: 'tool_use',
  content: [{ type: 'server_tool_use', id: 'call_0670a475d8a3443bb3ef9d9e', name: 'analyze_image', input: {} }] } });

/** Codex starts the rollout again with less in it than it had. */
const replaceRollout = () => fs.writeFileSync(world.transcript(CODEX), `${JSON.stringify({ type: 'session_meta', payload: { id: CODEX } })}\n`);
const longerRollout = () => rollout('event_msg', { type: 'token_count', pad: 'x'.repeat(400) });

for (const [name, target, prepare, rewrite, answers] of [
  ['Claude: nassaj repairs a malformed last tool block', TARGETS[0]!, malformedBlock, repairedInTurn, []],
  ['Codex: the rollout is replaced', TARGETS[1]!, longerRollout, replaceRollout, ['the answer']],
] as const) {
  for (const killed of [false, true]) {
    test(`${name} inside the delivery turn${killed ? ', and the server dies in it' : ''}: the message is not run again`, async () => {
      prepare();
      const work = rewrittenTurn(target, rewrite);
      const id = queued(target.id());
      onTurn = (turn) => { turn.consumed = true; if (turns.length === 1) work(turn.wrapped); else turnOf(target)(turn); return DONE; };
      if (killed) await killedDuring(target, id, work);
      const server = killed ? restart() : dispatcher();
      await drain(server);
      now += 2 * MINUTE;
      await drain(server);
      assert.deepEqual([row(id).state, turns.length], ['delivered', 1]);
      assert.deepEqual(toAsker(target.id()).map((reply) => reply.body), answers);
    });
  }
}
