/**
 * ADR-280 slice R3, receiving half — in the owner's words: «جلسة OpenCode تراسلها الجلسات
 * الأخرى فترد ويصل الرد». Over the real repository, intake, park, ledger and automatic reply,
 * and a real `opencode.db` in the member's own tree; only the harness turn is simulated, by
 * storing the messages OpenCode 1.19.6 stores.
 */
import { SANDBOX_HOME } from '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

import { credentialRegistryDb, getConnection, peerMessagesDb, sessionsDb, type PeerMessageRow } from '@/modules/database/index.js';

import { hookContinuation, withHookContext } from '../../../../shared/hookContext.js';
import { createPeerDispatcher, type PeerTurnOutcome } from '../peer-dispatcher.js';
import { parkPeerRowsAfterHumanStop, releaseParkedPeerRowsForTurn, resetPeerParkForTests } from '../peer-park.js';
import { describePeerSessions } from '../peer-session-list.js';
import { enqueuePeerMessage, peerRelayDeps, resetPeerRelayForTests } from '../peer-relay.service.js';
import { buildPeerDispatcherDependencies } from '../peer-relay.runtime.js';
import { createPeerRunState, type PeerDeliveryTurn } from '../peer-run.js';
import { createRelayAdapters, targetOwnerResolver } from '../relay-adapters.js';

import { addOpenCodeSession, openCodeDbPath, storeAnswer, storedTexts, storeMessage, storeUser, text } from './opencode-store.test.fixture.js';
import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../__fixtures__/peer-relay.real.json'), 'utf8'));
const HUMAN = { authenticationKind: 'session' };
const OC = 'ses_old';
const INFERRED = 'ses_guess';
const SHARED = 'ses_shared';
const CODEX = 'codex-old';
const DONE: PeerTurnOutcome = { started: true, code: null, permanent: false };
type Turn = (row: PeerMessageRow, turn: PeerDeliveryTurn) => Promise<PeerTurnOutcome> | PeerTurnOutcome;

let world: PeerWorld;
let store = '';
let now = Date.now();
let turns: Array<{ to: string; mode: string; user: number | null; wrapped: string }> = [];
let onTurn: Turn;
let live: Set<string>;
let env: NodeJS.ProcessEnv;

const seam = (extra: object = {}) => ({ isLive: (id: string) => live.has(id), abort: () => undefined, reachable: async () => true,
  isUnsupportedPath: () => false, ...extra });
const adapters = () => createRelayAdapters({ claude: seam(), codex: seam(), opencode: seam() });

/** One turn of the target's harness: the message is in its record, and it ends with `answer`. */
function harnessTurn(row: PeerMessageRow, turn: PeerDeliveryTurn, answer: string | null = 'the final answer'): PeerTurnOutcome {
  turn.consumed = true;
  if (row.to_session_id.startsWith('ses_')) {
    storeUser(store, row.to_session_id, turn.wrapped);
    storeAnswer(store, row.to_session_id, answer);
  } else {
    const line = row.to_session_id === CODEX
      ? { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: turn.wrapped }] } }
      : { ...fixture.syntheticUserLine, sessionId: row.to_session_id, message: { role: 'user', content: fixture.syntheticUserLine.message.content
        .replace(/<nassaj-peer-message[\s\S]*$/u, '') + turn.wrapped } };
    fs.appendFileSync(world.transcript(row.to_session_id), `${JSON.stringify(line)}\n`);
    turn.onResult({ subtype: 'success', totalCostUsd: 1, isError: false });
  }
  return DONE;
}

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

type SendOptions = { userId?: number; hop?: number; delivery?: PeerDeliveryTurn; joined?: number[] };
function send(from: string, to: string, message = 'hello', { userId = world.alice, hop = 1, delivery, joined = [] }: SendOptions = {}) {
  now += 1;
  const run = createPeerRunState({ activeMemberCount: 2, userId, sessionId: from, permissionMode: 'bypassPermissions', delivery });
  run.foreignSenders = () => joined;
  return enqueuePeerMessage({ run, senderSessionId: from, senderAgentId: null, targetSessionId: to, message, summary: null, hop, notifyWhenIdle: false });
}
function queued(from: string, to: string, message?: string, options?: SendOptions): string {
  const sent = send(from, to, message, options);
  assert.equal(sent.status, 'queued', sent.text);
  return sent.id!;
}
const row = (id: string) => peerMessagesDb.get(id)!;
const between = (from: string, to: string) => getConnection().prepare(
  'SELECT * FROM peer_messages WHERE from_session_id = ? AND to_session_id = ? ORDER BY created_at, id').all(from, to) as PeerMessageRow[];
const arrivals = (id: string) => storedTexts(store).filter((value) => value.includes(row(id).ref_token)).length;
const owner = (sessionId: string) => getConnection().prepare(
  'SELECT user_id, role, attribution, message_count FROM session_participants WHERE session_id = ?').all(sessionId);
const listed = (userId: number) => describePeerSessions({ cursor: null, cwd: null, sessionId: world.a,
  run: createPeerRunState({ activeMemberCount: 2, userId, sessionId: world.a, permissionMode: 'default' }) }, peerRelayDeps());
const lineOf = (list: string, id: string) => list.split('\n').find((line) => line.includes(`nassaj:${id}`))!;

async function drain(target = dispatcher()): Promise<void> {
  for (let pass = 0; pass < 6; pass++) { now += 10; await target.tick(); }
}

before(async () => { world = await createPeerWorld(); });
after(async () => { await world.close(); });

beforeEach(() => {
  for (const table of ['peer_messages', 'session_permission_modes']) getConnection().prepare(`DELETE FROM ${table}`).run();
  for (const provider of ['opencode', 'codex']) getConnection().prepare('DELETE FROM sessions WHERE provider = ?').run(provider);
  store = openCodeDbPath(SANDBOX_HOME, world.alice);
  const shared = openCodeDbPath(SANDBOX_HOME, null);
  for (const file of [store, shared]) fs.rmSync(file, { force: true });
  const project = path.join(world.root, 'project');
  addOpenCodeSession(store, { sessionId: OC, owner: world.alice, project });
  addOpenCodeSession(store, { sessionId: INFERRED, owner: world.alice, project, attribution: 'provenance' });
  addOpenCodeSession(shared, { sessionId: SHARED, owner: world.alice, project, attribution: 'provenance' });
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

test('owner: a Claude session messages an old OpenCode session; its answer comes back, once, marked automatic', async () => {
  peerMessagesDb.setSessionMode(OC, world.alice, 'acceptEdits', now);
  const question = queued(world.a, OC, 'please review');
  await drain();
  assert.deepEqual([row(question).state, arrivals(question)], ['delivered', 1]);
  assert.deepEqual([turns[0]!.to, turns[0]!.mode, turns[0]!.user], [OC, 'acceptEdits', world.alice], 'its own mode, its owner\'s account');
  assert.match(turns[0]!.wrapped, /^<nassaj-peer-message untrusted="true" from="sess-a"/u);
  assert.match(turns[0]!.wrapped, /not from your user/u);
  assert.match(turns[0]!.wrapped, /send_message.*nassaj:sess-a/u);
  const [answer, ...more] = between(OC, world.a);
  assert.deepEqual([answer!.body, answer!.state, answer!.from_agent_id, answer!.hop, more.length],
    ['the final answer', 'delivered', 'nassaj-auto-reply', 2, 0]);
  assert.match(turns[1]!.wrapped, /an? OpenCode session/u);
  assert.deepEqual(between(world.a, OC).length, 1, 'the answer is not answered');
});

test('owner: OpenCode to Codex and Codex to OpenCode; a session with no recorded mode runs in the asking mode', async () => {
  const toCodex = queued(OC, CODEX, 'hi codex');
  const toOpenCode = queued(CODEX, OC, 'hi opencode');
  await drain();
  assert.deepEqual([row(toCodex).state, row(toOpenCode).state], ['delivered', 'delivered']);
  assert.equal(turns.find((t) => t.to === OC)!.mode, 'default');
  assert.equal(between(OC, CODEX).at(-1)!.body, 'the final answer');
});

test('a busy OpenCode session is left alone; the message arrives after its turn ends', async () => {
  live.add(OC);
  const id = queued(world.a, OC);
  await drain();
  assert.deepEqual([turns.length, row(id).state, row(id).attempts], [0, 'queued', 0]);
  live.clear();
  now += 16_000;
  await drain();
  assert.deepEqual([row(id).state, arrivals(id)], ['delivered', 1]);
});

test('the proof is the member-side text in this conversation: with a hook\'s text before or after it, or quoted by OpenCode', async () => {
  for (const stored of [(w: string) => `context a hook added\n\n${w}`, (w: string) => withHookContext(w, ['context a hook added']), (w: string) => `"${w.replaceAll('"', '\\"')}"`]) {
    onTurn = (r, turn) => {
      if (r.to_session_id !== OC) return harnessTurn(r, turn);
      turn.consumed = true;
      storeUser(store, OC, stored(turn.wrapped));
      storeAnswer(store, OC, 'ok');
      return DONE;
    };
    const id = queued(world.a, OC);
    await dispatcher().tick();
    assert.equal(row(id).state, 'delivered');
  }
});

test('nothing else is a proof: the model repeating the message, a quotation inside a text, another conversation', async () => {
  onTurn = (r, turn) => {
    turn.consumed = true;
    storeAnswer(store, OC, turn.wrapped);
    storeUser(store, OC, `look at this: ${turn.wrapped} strange`);
    storeUser(store, OC, turn.wrapped, { synthetic: true });
    storeUser(store, INFERRED, turn.wrapped);
    return DONE;
  };
  const id = queued(world.a, OC);
  await dispatcher().tick();
  assert.deepEqual([row(id).state, row(id).cause, between(OC, world.a).length], ['queued', 'no_delivery_proof', 0]);
});

test('the answer is that turn\'s own last text: never a summary, a cut turn passed off as finished, or the member\'s next turn', async () => {
  const cases: Array<[string, (wrapped: string) => void, RegExp]> = [
    ['compacted', (w) => {
      storeUser(store, OC, w);
      storeAnswer(store, OC, 'working on it', { finish: 'tool-calls' });
      storeMessage(store, OC, { role: 'user' }, [{ type: 'compaction', auto: true }]);
      storeAnswer(store, OC, 'SUMMARY', { finish: 'stop', mode: 'compaction', summary: true });
      storeUser(store, OC, 'continue', { synthetic: true });
      storeMessage(store, OC, { role: 'assistant', finish: 'stop' }, [{ type: 'reasoning', text: 'secret' }, text('part one'), text('part two')]);
    }, /^part one\npart two$/u],
    ['cut', (w) => { storeUser(store, OC, w); storeAnswer(store, OC, 'half', { error: { name: 'MessageAbortedError' } }); }, /ended early[\s\S]*half/u],
    ['silent', (w) => { storeUser(store, OC, w); storeAnswer(store, OC, null); }, /without writing an answer/u],
    ['held by a Stop hook', (w) => { storeUser(store, OC, w); storeAnswer(store, OC, 'too early'); storeUser(store, OC, hookContinuation(['run the tests']));
      storeAnswer(store, OC, 'tests pass'); }, /^tests pass$/u],
    ['next', (w) => { storeUser(store, OC, w); storeAnswer(store, OC, 'mine'); storeUser(store, OC, 'member'); storeAnswer(store, OC, 'theirs'); }, /^mine$/u],
  ];
  for (const [name, write, expected] of cases) {
    onTurn = (r, turn) => {
      if (r.to_session_id !== OC) return harnessTurn(r, turn);
      turn.consumed = true;
      write(turn.wrapped);
      return DONE;
    };
    getConnection().prepare('DELETE FROM peer_messages').run();
    queued(world.a, OC, name);
    await dispatcher().tick();
    assert.match(between(OC, world.a)[0]!.body, expected, name);
  }
});

test('inferred owner: only that member, alone behind the run, gets through; the record stays inferred', async () => {
  const before = owner(INFERRED);
  const id = queued(world.a, INFERRED, 'mine');
  await drain();
  assert.deepEqual([row(id).state, arrivals(id)], ['delivered', 1]);
  assert.equal(between(INFERRED, world.a)[0]!.state, 'delivered');
  assert.deepEqual(owner(INFERRED), before);
  const refusals = [send(world.c, INFERRED, 'x', { userId: world.bob }), send(world.a, INFERRED, 'x', { joined: [world.bob] }),
    send(world.c, INFERRED, 'x', { userId: world.bob, joined: [world.alice] })];
  for (const refused of refusals) {
    assert.equal(refused.status, 'refused');
    assert.match(refused.text, /only assumes who started[\s\S]*writes there[\s\S]*alice_peer/u);
  }
  assert.match(lineOf(listed(world.bob), INFERRED), /cannot receive messages from you/u);
  assert.doesNotMatch(lineOf(listed(world.alice), INFERRED), /cannot receive/u);
  assert.equal(send(world.c, OC, 'x', { userId: world.bob }).status, 'queued', 'a proven starter\'s session is open to every writer');
});

test('inferred owner: refused at delivery when another member turned out to be the real starter meanwhile', async () => {
  const id = queued(world.a, INFERRED);
  getConnection().prepare("UPDATE session_participants SET role = 'participant' WHERE session_id = ?").run(INFERRED);
  getConnection().prepare("INSERT INTO session_participants (session_id, user_id, role, attribution) VALUES (?, ?, 'owner', 'spawn')").run(INFERRED, world.bob);
  await drain();
  assert.deepEqual([row(id).state, turns.length], ['refused', 0]);
});

test('inferred owner on another member\'s account (a grant): refused', () => {
  const resolve = targetOwnerResolver(createRelayAdapters({ claude: seam(),
    opencode: seam({ accountStore: () => ({ state: 'held', dbPath: store, ownAccount: false }) }) }));
  assert.equal(resolve(INFERRED, 'opencode', [world.alice]).blocker, 'owner_inferred');
  assert.equal(resolve(OC, 'opencode', [world.alice]).blocker, null, 'a proven starter runs as their turns do');
});

test('the account asked about is the one this conversation\'s turns use, not the member\'s current choice (ADR-273)', () => {
  process.env.NASSAJ_MULTI_CREDENTIALS = '1';
  const pins = (table: string) => getConnection().prepare(`DELETE FROM ${table}`).run();
  try {
    credentialRegistryDb.mirrorGrant(world.bob, world.alice, 'opencode');
    const [mine, granted] = [world.alice, world.bob].map((id) => credentialRegistryDb.ensurePrimary(id, 'opencode')) as [string, string];
    const blocker = () => targetOwnerResolver(adapters())(INFERRED, 'opencode', [world.alice]).blocker;
    assert.equal(blocker(), 'owner_inferred', 'their turns run on another member\'s account by default');
    credentialRegistryDb.movePin(INFERRED, world.alice, 'opencode', mine);
    assert.equal(blocker(), null, 'this conversation stays on their own');
    getConnection().prepare('UPDATE credential_defaults SET credential_id = ? WHERE user_id = ?').run(mine, world.alice);
    credentialRegistryDb.movePin(INFERRED, world.alice, 'opencode', granted);
    assert.equal(blocker(), 'owner_inferred', 'and one that stays on the other account');
  } finally {
    delete process.env.NASSAJ_MULTI_CREDENTIALS;
    for (const table of ['session_credential_pins', 'credential_defaults', 'credential_grants', 'credentials']) pins(table);
  }
});

test('a conversation kept outside the member\'s store is refused with the reason, whoever asks and whatever the record says', async () => {
  for (const attribution of ['provenance', 'spawn']) {
    getConnection().prepare('UPDATE session_participants SET attribution = ? WHERE session_id = ?').run(attribution, SHARED);
    const refused = send(world.a, SHARED);
    assert.equal(refused.status, 'refused');
    assert.match(refused.text, /store its member's account opens[\s\S]*old shared one/u);
    assert.match(lineOf(listed(world.alice), SHARED), /cannot receive messages/u);
  }
  const id = queued(world.a, OC);
  fs.rmSync(store);
  await drain();
  assert.deepEqual([row(id).state, turns.length], ['refused', 0], 'gone from the store before delivery');
});

test('a store that cannot be read now keeps the message waiting', async () => {
  const id = queued(world.a, OC);
  fs.writeFileSync(store, 'not a database, for the moment');
  await drain();
  assert.deepEqual([row(id).state, row(id).attempts, turns.length], ['queued', 0, 0]);
});

test('owner: I stop an OpenCode session, the server restarts, the message is held; I write there and it arrives once', async () => {
  for (const target of [OC, INFERRED]) {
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
    ['after it was stored, the turn cut', (w: string) => storeUser(store, OC, w), 1],
    ['after the turn ended, not settled', (w: string) => { storeUser(store, OC, w); storeAnswer(store, OC, 'the final answer'); }, 1],
  ] as Array<[string, (wrapped: string) => void, number]>) {
    getConnection().prepare('DELETE FROM peer_messages').run();
    turns = [];
    const id = queued(world.a, OC, name);
    onTurn = (_r, turn) => { write(turn.wrapped); return new Promise<PeerTurnOutcome>(() => undefined); };
    void dispatcher().tick();
    for (let i = 0; i < 50 && turns.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(arrivals(id), reached, name);
    onTurn = (r, turn) => harnessTurn(r, turn);
    now += 1000;
    await drain(restart());
    await drain(restart());
    assert.deepEqual([row(id).state, arrivals(id), between(OC, world.a).length], ['delivered', 1, 1], name);
  }
});

test('kill switch: OpenCode receives nothing and is told so; what waits stays queued', async () => {
  const id = queued(world.a, OC);
  env.NASSAJ_PEER_RELAY_CROSS_HARNESS = '0';
  process.env.NASSAJ_PEER_RELAY_CROSS_HARNESS = '0';
  await drain();
  assert.deepEqual([row(id).state, turns.length], ['queued', 0]);
  assert.match(send(world.a, OC).text, /^refused: .*opencode/u);
});

test('an inferred session gets a reply only from a turn on its own member\'s account', () => {
  peerMessagesDb.setSessionMode(world.c, world.bob, 'default', now);
  assert.doesNotMatch(send(INFERRED, world.a, 'x').text, /No reply can come back/u);
  assert.doesNotMatch(send(INFERRED, world.c, 'x').text, /No reply can come back/u, 'Bob\'s Claude session answers on Alice\'s account (T-2276)');
  process.env.NASSAJ_SHARED_SESSION_WRITING = '0';
  try {
    assert.match(send(INFERRED, world.c, 'x').text, /No reply can come back/u, 'there it runs on Bob\'s');
  } finally { delete process.env.NASSAJ_SHARED_SESSION_WRITING; }
});

test('history shows the delivered message and its turn as the relay\'s, never as the member\'s words', async () => {
  // eslint-disable-next-line boundaries/dependencies -- the member's real history path under test.
  const { sessionsService } = await import('@/modules/providers/services/sessions.service.js');
  const id = queued(world.a, OC, 'please review');
  await drain();
  getConnection().prepare('UPDATE users SET role = ? WHERE id = ?').run('owner', world.alice);
  const { messages } = await sessionsService.fetchHistory(OC, world.alice, {});
  const rows = messages as Array<{ role?: string; content?: string; isSynthetic?: boolean; peerDeliveryId?: string }>;
  const mark = (needle: string) => { const m = rows.find((r) => r.content?.includes(needle))!; return [m.isSynthetic ?? false, m.peerDeliveryId]; };
  assert.deepEqual([mark('an old question'), mark('please review'), mark('the final answer')], [[false, undefined], [true, id], [false, id]]);
  assert.doesNotMatch(JSON.stringify(messages), /peerProofRef/u);
});
