/**
 * ADR-280 slice R4, receiving half — in the owner's words: «جلسة Antigravity تراسلها الجلسات
 * الأخرى فترد ويصل الرد». Over the real repository, intake, park, ledger and automatic reply,
 * and transcript files in the member's own tree; only the harness turn is simulated, by writing
 * the lines agy 1.6.1 writes.
 */
import { SANDBOX_HOME } from '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

import { appConfigDb, credentialRegistryDb, getConnection, peerMessagesDb, sessionsDb, type PeerMessageRow } from '@/modules/database/index.js';

import { createPeerDispatcher, type PeerTurnOutcome } from '../peer-dispatcher.js';
import { parkPeerRowsAfterHumanStop, releaseParkedPeerRowsForTurn, resetPeerParkForTests } from '../peer-park.js';
import { describePeerSessions } from '../peer-session-list.js';
import { enqueuePeerMessage, peerRelayDeps, resetPeerRelayForTests } from '../peer-relay.service.js';
import { buildPeerDispatcherDependencies } from '../peer-relay.runtime.js';
import { createPeerRunState, type PeerDeliveryTurn } from '../peer-run.js';
import { createRelayAdapters, targetOwnerResolver } from '../relay-adapters.js';

import { addAgySession, agyAnswer, agyBrain, agyLines, agyLogs, agyNotice, agyStep, agyStore, agyUser } from './agy-transcript.test.fixture.js';
import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../__fixtures__/peer-relay.real.json'), 'utf8'));
const HUMAN = { authenticationKind: 'session' };
const AGY = '10000000-0000-4000-8000-000000000001';
const INFERRED = '10000000-0000-4000-8000-000000000002';
const SHARED = '10000000-0000-4000-8000-000000000003';
const OTHERS = '10000000-0000-4000-8000-000000000004';
const CODEX = 'codex-old';
const DONE: PeerTurnOutcome = { started: true, code: null, permanent: false };
type Turn = (row: PeerMessageRow, turn: PeerDeliveryTurn) => Promise<PeerTurnOutcome> | PeerTurnOutcome;

let world: PeerWorld;
let brain = '';
let now = Date.now();
let turns: Array<{ to: string; mode: string; user: number | null; wrapped: string }> = [];
let onTurn: Turn;
let live: Set<string>;
let env: NodeJS.ProcessEnv;

const seam = () => ({ isLive: (id: string) => live.has(id), abort: () => undefined, reachable: async () => true, isUnsupportedPath: () => false });
const adapters = () => createRelayAdapters({ claude: seam(), codex: seam(), antigravity: seam() });
const brainOf = (sessionId: string) => agyBrain(SANDBOX_HOME, world.alice, sessionId);

/** One turn of the target's harness: the message is in its record, and it ends with `answer`. */
function harnessTurn(row: PeerMessageRow, turn: PeerDeliveryTurn, answer = 'the final answer'): PeerTurnOutcome {
  turn.consumed = true;
  const to = row.to_session_id;
  if (fs.existsSync(brainOf(to))) {
    agyUser(brainOf(to), turn.wrapped);
    agyNotice(brainOf(to));
    agyAnswer(brainOf(to), answer);
    return DONE;
  }
  const line = to === CODEX
    ? { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: turn.wrapped }] } }
    : { ...fixture.syntheticUserLine, sessionId: to, message: { role: 'user', content: fixture.syntheticUserLine.message.content
      .replace(/<nassaj-peer-message[\s\S]*$/u, '') + turn.wrapped } };
  fs.appendFileSync(world.transcript(to), `${JSON.stringify(line)}\n`);
  turn.onResult({ subtype: 'success', totalCostUsd: 1, isError: false });
  return DONE;
}
/** `write` replaces what agy records for its own turns. */
const agyTurn = (write: (wrapped: string) => void): Turn => (row, turn) => {
  if (row.to_session_id !== AGY) return harnessTurn(row, turn);
  turn.consumed = true;
  write(turn.wrapped);
  return DONE;
};

function dispatcher() {
  return createPeerDispatcher({ ...buildPeerDispatcherDependencies({
    env, adapters: adapters(), isSessionRunLive: () => false, harnessReachable: async () => true, ledgerCostUsd: async () => null,
    runTurn: async (row, turn, mode, user) => {
      turns.push({ to: row.to_session_id, mode, user, wrapped: turn.wrapped });
      return onTurn(row, turn);
    },
  }), now: () => now });
}
function restart() {
  resetPeerParkForTests();
  const next = dispatcher();
  next.repairOnBoot();
  return next;
}

function send(from: string, to: string, message = 'hello', userId = world.alice, parent?: PeerMessageRow) {
  now += 1;
  const run = createPeerRunState({ activeMemberCount: 2, userId, sessionId: from, permissionMode: 'bypassPermissions' });
  run.foreignSenders = () => [];
  if (parent) run.replyParents.set(parent.from_session_id, { parentId: parent.id, chainId: parent.chain_id });
  return enqueuePeerMessage({ run, senderSessionId: from, senderAgentId: null, targetSessionId: to,
    message, summary: null, hop: parent ? parent.hop + 1 : 1, notifyWhenIdle: false });
}
function queued(from: string, to: string, message?: string, parent?: PeerMessageRow): string {
  const sent = send(from, to, message, world.alice, parent);
  assert.equal(sent.status, 'queued', sent.text);
  return sent.id!;
}
const row = (id: string) => peerMessagesDb.get(id)!;
const between = (from: string, to: string) => getConnection().prepare(
  'SELECT * FROM peer_messages WHERE from_session_id = ? AND to_session_id = ? ORDER BY created_at, id').all(from, to) as PeerMessageRow[];
const arrivals = (id: string) => agyLines(brainOf(row(id).to_session_id)).filter((line) => String(line.content).includes(row(id).ref_token)).length;
const listed = (sessionId: string, userId = world.alice) => describePeerSessions({ cursor: null, cwd: null, sessionId: world.a,
  run: createPeerRunState({ activeMemberCount: 2, userId, sessionId: world.a, permissionMode: 'default' }) }, peerRelayDeps())
  .split('\n').find((line) => line.includes(`nassaj:${sessionId}`))!;
async function drain(target = dispatcher()): Promise<void> {
  for (let pass = 0; pass < 6; pass++) { now += 10; await target.tick(); }
}

before(async () => { world = await createPeerWorld(); });
after(async () => { await world.close(); });

beforeEach(() => {
  for (const table of ['peer_messages', 'session_permission_modes']) getConnection().prepare(`DELETE FROM ${table}`).run();
  for (const provider of ['antigravity', 'codex']) getConnection().prepare('DELETE FROM sessions WHERE provider = ?').run(provider);
  for (const user of [world.alice, world.bob, null]) fs.rmSync(path.resolve(agyBrain(SANDBOX_HOME, user, 'x'), '../..'), { recursive: true, force: true });
  brain = brainOf(AGY);
  const project = path.join(world.root, 'project');
  addAgySession(brain, { owner: world.alice, project });
  addAgySession(brainOf(INFERRED), { owner: world.alice, project, attribution: 'provenance' });
  addAgySession(agyBrain(SANDBOX_HOME, null, SHARED), { owner: world.alice, project });
  addAgySession(agyBrain(SANDBOX_HOME, world.bob, OTHERS), { owner: world.alice, project });
  fs.writeFileSync(world.transcript(CODEX), '');
  sessionsDb.createSession(CODEX, 'codex', project, CODEX, undefined, undefined, world.transcript(CODEX));
  getConnection().prepare("INSERT INTO session_participants (session_id, user_id, role, attribution) VALUES (?, ?, 'owner', 'spawn')").run(CODEX, world.alice);
  peerMessagesDb.setSessionMode(world.a, world.alice, 'bypassPermissions', now);
  fs.rmSync(path.join(world.root, 'supervisor'), { recursive: true, force: true });
  delete process.env.NASSAJ_PEER_RELAY_CROSS_HARNESS;
  env = { ...world.env };
  now = Date.now();
  turns = [];
  live = new Set();
  onTurn = (r, turn) => harnessTurn(r, turn);
  resetPeerRelayForTests({ canReadSession: () => true, now: () => now, activeMemberCount: () => 2, targetOwner: targetOwnerResolver(adapters()) });
  resetPeerParkForTests();
});

test('owner: a Claude session messages an old Antigravity session; its answer comes back, once, marked automatic', async () => {
  peerMessagesDb.setSessionMode(AGY, world.alice, 'acceptEdits', now);
  const question = queued(world.a, AGY, 'please review');
  await drain();
  assert.deepEqual([row(question).state, arrivals(question)], ['delivered', 1]);
  assert.deepEqual([turns[0]!.to, turns[0]!.mode, turns[0]!.user], [AGY, 'acceptEdits', world.alice], 'in its own recorded mode');
  assert.match(turns[0]!.wrapped, /^<nassaj-peer-message untrusted="true" from="sess-a"/u);
  assert.match(turns[0]!.wrapped, /not from your user[\s\S]*send_message.*nassaj:sess-a/u);
  const [answer, ...more] = between(AGY, world.a);
  assert.deepEqual([answer!.body, answer!.state, answer!.from_agent_id, answer!.hop, more.length],
    ['the final answer', 'delivered', 'nassaj-auto-reply', 2, 0]);
  assert.match(turns[1]!.wrapped, /from-mode="acceptEdits"[\s\S]*an? Antigravity session/u);
  assert.equal(between(world.a, AGY).length, 1, 'the answer is not answered');
});

test('a session whose mode was never recorded is woken in the asking mode, never in bypass', async () => {
  queued(world.a, AGY);
  await drain();
  assert.equal(turns[0]!.mode, 'default');
});

test('owner: Antigravity to Codex and Codex to Antigravity', async () => {
  const ids = [queued(AGY, CODEX, 'hi codex'), queued(CODEX, AGY, 'hi agy')];
  await drain();
  assert.deepEqual(ids.map((id) => row(id).state), ['delivered', 'delivered']);
  assert.equal(between(AGY, CODEX).at(-1)!.body, 'the final answer');
});

test('a busy session is left alone; the message arrives after its turn ends', async () => {
  live.add(AGY);
  const id = queued(world.a, AGY);
  await drain();
  assert.deepEqual([turns.length, row(id).state, row(id).attempts], [0, 'queued', 0]);
  live.clear();
  now += 16_000;
  await drain();
  assert.deepEqual([row(id).state, arrivals(id)], ['delivered', 1]);
});

test('proof: a long message with nassaj\'s own text before it, which agy cuts in the middle in its short transcript', async () => {
  const long = 'word '.repeat(1500).trim();
  onTurn = agyTurn((wrapped) => { agyUser(brain, `<instructions>\n${'rule '.repeat(900)}\n</instructions>\n\n${wrapped}`); agyAnswer(brain, long); });
  const id = queued(world.a, AGY, 'body '.repeat(1500));
  await drain();
  assert.equal(row(id).state, 'delivered');
  assert.equal(between(AGY, world.a)[0]!.body, long, 'and its answer comes back whole');
});

test('proof: agy releases that write only transcript.jsonl', async () => {
  onTurn = agyTurn((wrapped) => { agyUser(brain, wrapped); agyAnswer(brain, 'ok'); fs.rmSync(path.join(agyLogs(brain), 'transcript_full.jsonl')); });
  fs.rmSync(path.join(agyLogs(brain), 'transcript_full.jsonl'));
  const id = queued(world.a, AGY);
  await drain();
  assert.equal(row(id).state, 'delivered');
});

test('nothing else is a proof: the model repeating it, a tool\'s output, a quotation, another conversation, the shared copy', async () => {
  onTurn = agyTurn((wrapped) => {
    agyAnswer(brain, wrapped);
    agyStep(brain, { source: 'MODEL', type: 'USER_INPUT', content: wrapped });
    agyStep(brain, { source: 'MODEL', type: 'GENERIC', content: wrapped });
    agyUser(brain, `look at this: ${wrapped} strange`);
    agyUser(brainOf(INFERRED), wrapped);
    agyUser(agyBrain(SANDBOX_HOME, null, AGY), wrapped);
  });
  const id = queued(world.a, AGY);
  await dispatcher().tick();
  assert.deepEqual([row(id).state, row(id).cause, between(AGY, world.a).length], ['queued', 'no_delivery_proof', 0]);
});

test('the answer is that turn\'s own last text: never a cut turn passed off as finished, or the member\'s next turn', async () => {
  const cases: Array<[string, () => void, RegExp]> = [
    ['steps', () => { agyAnswer(brain, 'working on it', { tool_calls: [{ name: 'run_command' }] }); agyStep(brain, { source: 'MODEL', type: 'GENERIC', content: 'out' });
      agyAnswer(brain, 'all done'); agyNotice(brain); }, /^all done$/u],
    ['cut', () => { agyAnswer(brain, 'half', { tool_calls: [{ name: 'run_command' }] }); }, /ended early[\s\S]*half/u],
    ['silent', () => undefined, /without writing an answer|ended early/u],
    ['next', () => { agyAnswer(brain, 'mine'); agyUser(brain, 'member'); agyAnswer(brain, 'theirs'); }, /^mine$/u],
  ];
  for (const [name, write, expected] of cases) {
    onTurn = agyTurn((wrapped) => { agyUser(brain, wrapped); write(); });
    getConnection().prepare('DELETE FROM peer_messages').run();
    queued(world.a, AGY, name);
    await dispatcher().tick();
    assert.match(between(AGY, world.a)[0]!.body, expected, name);
  }
});

test('only a conversation in the member\'s own home: the old shared one, another member\'s and a link to it are refused, and listed so', async () => {
  fs.symlinkSync(agyBrain(SANDBOX_HOME, world.bob, OTHERS), brainOf(OTHERS));
  for (const target of [SHARED, OTHERS]) {
    const refused = send(world.a, target);
    assert.equal(refused.status, 'refused');
    assert.match(refused.text, /store its member's account opens/u);
    assert.match(listed(target), /cannot receive messages/u);
  }
  assert.doesNotMatch(listed(AGY), /cannot receive/u);
  const id = queued(world.a, AGY);
  fs.rmSync(brain, { recursive: true });
  await drain();
  assert.deepEqual([row(id).state, turns.length], ['refused', 0], 'gone before delivery');
});

test('a transcript whose conversation agy no longer has in that home is refused with the reason, before a turn is spent on it', async () => {
  const id = queued(world.a, AGY);
  fs.rmSync(agyStore(brain));
  const refused = send(world.a, AGY);
  assert.equal(refused.status, 'refused');
  assert.match(refused.text, /store its member's account opens/u);
  assert.match(listed(AGY), /cannot receive messages/u);
  await drain();
  assert.deepEqual([row(id).state, turns.length], ['refused', 0], 'gone before delivery');
  fs.symlinkSync(agyStore(agyBrain(SANDBOX_HOME, null, SHARED)), agyStore(brain));
  assert.equal(send(world.a, AGY).status, 'refused', 'a link out of the home is not the member\'s own');
});

test('the temporary agy_ id of a launch is never a second address of its conversation: not listed, refused, and the real one gets its message once', async () => {
  for (const [alias, recorded] of [['agy_1797961670770_k3x9z2ab', undefined],
    ['agy_1797961670771_k3x9z2ab', path.join(agyLogs(brain), 'transcript.jsonl')]] as const) {
    sessionsDb.createSession(alias, 'antigravity', path.join(world.root, 'project'), alias, undefined, undefined, recorded);
    getConnection().prepare("INSERT INTO session_participants (session_id, user_id, role, attribution) VALUES (?, ?, 'owner', 'spawn')").run(alias, world.alice);
    assert.equal(send(world.a, alias).status, 'refused', String(recorded));
    assert.equal(listed(alias), undefined, 'and it is not listed');
  }
  const id = queued(world.a, AGY);
  await drain();
  assert.deepEqual([row(id).state, arrivals(id), turns.filter((turn) => turn.to !== world.a).map((turn) => turn.to)], ['delivered', 1, [AGY]]);
});

test('a conversation whose turns stay on a granted account is refused, whatever the member\'s current choice is (ADR-273)', () => {
  process.env.NASSAJ_MULTI_CREDENTIALS = '1';
  try {
    credentialRegistryDb.mirrorGrant(world.bob, world.alice, 'gemini');
    getConnection().prepare('DELETE FROM credential_defaults').run();
    assert.equal(send(world.a, AGY).status, 'queued');
    credentialRegistryDb.movePin(AGY, world.alice, 'gemini', credentialRegistryDb.ensurePrimary(world.bob, 'gemini'));
    assert.equal(send(world.a, AGY).status, 'refused');
  } finally {
    delete process.env.NASSAJ_MULTI_CREDENTIALS;
    for (const table of ['session_credential_pins', 'credential_grants', 'credentials']) getConnection().prepare(`DELETE FROM ${table}`).run();
  }
});

test('a conversation nassaj lists at its old shared copy is delivered to, and proven in, the member\'s own one', async () => {
  getConnection().prepare('UPDATE sessions SET jsonl_path = ? WHERE session_id = ?')
    .run(path.join(agyLogs(agyBrain(SANDBOX_HOME, null, AGY)), 'transcript.jsonl'), AGY);
  const id = queued(world.a, AGY);
  await drain();
  assert.deepEqual([row(id).state, arrivals(id)], ['delivered', 1]);
});

test('inferred owner: only that member gets through; the record stays inferred', async () => {
  const id = queued(world.a, INFERRED);
  await drain();
  assert.equal(row(id).state, 'delivered');
  assert.equal(send(world.c, INFERRED, 'x', world.bob).status, 'refused');
  assert.deepEqual(getConnection().prepare('SELECT user_id, attribution FROM session_participants WHERE session_id = ?').all(INFERRED),
    [{ user_id: world.alice, attribution: 'provenance' }]);
});

test('owner: I stop an Antigravity session, the server restarts, the message is held; I write there and it arrives once', async () => {
  for (const target of [AGY, INFERRED]) {
    parkPeerRowsAfterHumanStop(target);
    const id = queued(world.a, target);
    now += 120_000;
    await drain(restart());
    assert.deepEqual([row(id).state, row(id).cause, arrivals(id)], ['queued', 'parked_after_stop', 0], target);
    releaseParkedPeerRowsForTurn(target, HUMAN);
    await drain(restart());
    assert.deepEqual([row(id).state, arrivals(id)], ['delivered', 1], target);
  }
});

test('restart matrix: before, during and after the turn there is one delivery and one answer', async () => {
  for (const [name, write, reached] of [
    ['before the message was stored', () => undefined, 0],
    ['after it was stored, the turn cut', (w: string) => agyUser(brain, w), 1],
    ['after the turn ended, not settled', (w: string) => { agyUser(brain, w); agyAnswer(brain, 'the final answer'); }, 1],
  ] as Array<[string, (wrapped: string) => void, number]>) {
    getConnection().prepare('DELETE FROM peer_messages').run();
    turns = [];
    const id = queued(world.a, AGY, name);
    onTurn = (_r, turn) => { write(turn.wrapped); return new Promise<PeerTurnOutcome>(() => undefined); };
    void dispatcher().tick();
    for (let i = 0; i < 50 && turns.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(arrivals(id), reached, name);
    onTurn = (r, turn) => harnessTurn(r, turn);
    now += 1000;
    await drain(restart());
    await drain(restart());
    assert.deepEqual([row(id).state, arrivals(id), between(AGY, world.a).length], ['delivered', 1, 1], name);
  }
});

test('a turn whose agy outlived the server is waited for: its real answer comes back once, and the next message comes after it', async () => {
  const [id, next] = [queued(world.a, AGY, 'first'), queued(world.a, AGY, 'second')];
  onTurn = (_r, turn) => { agyUser(brain, turn.wrapped); return new Promise<PeerTurnOutcome>(() => undefined); };
  void dispatcher().tick();
  for (let i = 0; i < 50 && turns.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  onTurn = (r, turn) => harnessTurn(r, turn);
  live.add(AGY);
  const after = restart();
  await drain(after);
  assert.deepEqual([row(id).state, row(next).state, between(AGY, world.a).length], ['delivering', 'queued', 0], 'still working: nothing is said of it');
  agyAnswer(brain, 'what it really answered');
  live.clear();
  await drain(after);
  assert.deepEqual([row(id).state, arrivals(id), row(next).state, arrivals(next)], ['delivered', 1, 'delivered', 1]);
  assert.deepEqual(between(AGY, world.a).map((reply) => reply.body).sort(), ['the final answer', 'what it really answered']);
});

test('one that never ends is waited for no longer than a turn may last', async () => {
  const id = queued(world.a, AGY);
  onTurn = (_r, turn) => { agyUser(brain, turn.wrapped); return new Promise<PeerTurnOutcome>(() => undefined); };
  void dispatcher().tick();
  for (let i = 0; i < 50 && turns.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  onTurn = (r, turn) => harnessTurn(r, turn);
  live.add(AGY);
  const after = restart();
  now = row(id).updated_at + 60 * 60_000 - 1;
  await after.tick();
  assert.equal(row(id).state, 'delivering', 'the surviving turn keeps its full hour');
  now += 1;
  await after.tick();
  assert.equal(row(id).state, 'delivered');
  assert.match(between(AGY, world.a)[0]!.body, /ended early/u);
});

test('T-2289: an unlimited turn survives a restart and a shorter setting until it exits', async () => {
  const budget = (turnMaxMinutes: number | null) =>
    appConfigDb.set('peer_relay_turn_budget', JSON.stringify({ turnBudgetUsd: 5, turnMaxMinutes }));
  budget(null);
  try {
    const id = queued(world.a, AGY);
    onTurn = (_r, turn) => { agyUser(brain, turn.wrapped); return new Promise<PeerTurnOutcome>(() => undefined); };
    void dispatcher().tick();
    for (let i = 0; i < 50 && turns.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    onTurn = (r, turn) => harnessTurn(r, turn);
    live.add(AGY);
    now += 24 * 60 * 60_000;
    budget(1);
    const restarted = restart();
    await restarted.tick();
    assert.equal(row(id).state, 'delivering');
    assert.equal(between(AGY, world.a).length, 0);
    agyAnswer(brain, 'still working after an hour');
    live.clear();
    restarted.repairOnBoot();
    assert.equal(row(id).state, 'delivered');
    assert.deepEqual(between(AGY, world.a).map((r) => r.body), ['still working after an hour']);
  } finally {
    budget(60);
  }
});

test('owner: I stop a session that waits for an answer; the answer wakes it after a minute, not before, also after a restart', async () => {
  const question = queued(AGY, world.a, 'a question');
  await drain();
  assert.equal(row(question).state, 'delivered');
  parkPeerRowsAfterHumanStop(AGY);
  const reply = queued(world.a, AGY, 'the reply', row(question));
  await drain(restart());
  now += 58_000;
  await drain(restart());
  assert.deepEqual([row(reply).state, arrivals(reply)], ['queued', 0]);
  now += 3_000;
  await drain(restart());
  assert.deepEqual([row(reply).state, arrivals(reply)], ['delivered', 1]);
});

test('kill switch: Antigravity receives nothing and is told so; what waits stays queued', async () => {
  const id = queued(world.a, AGY);
  env.NASSAJ_PEER_RELAY_CROSS_HARNESS = '0';
  process.env.NASSAJ_PEER_RELAY_CROSS_HARNESS = '0';
  await drain();
  assert.deepEqual([row(id).state, turns.length], ['queued', 0]);
  assert.match(send(world.a, AGY).text, /^refused: .*antigravity/u);
});

test('history shows the delivered message and its turn as the relay\'s, never as the member\'s words', async () => {
  // eslint-disable-next-line boundaries/dependencies -- the member's real history path under test.
  const { sessionsService } = await import('@/modules/providers/services/sessions.service.js');
  const id = queued(world.a, AGY, 'please review');
  await drain();
  getConnection().prepare('UPDATE users SET role = ? WHERE id = ?').run('owner', world.alice);
  const { messages } = await sessionsService.fetchHistory(AGY, world.alice, {});
  const rows = messages as Array<{ content?: string; isSynthetic?: boolean; peerDeliveryId?: string }>;
  const mark = (needle: string) => { const m = rows.find((r) => r.content?.includes(needle))!; return [m.isSynthetic ?? false, m.peerDeliveryId]; };
  assert.deepEqual([mark('an old question'), mark('please review'), mark('the final answer')], [[false, undefined], [true, id], [false, id]]);
  assert.doesNotMatch(JSON.stringify(messages), /peerProofRef/u);
});
