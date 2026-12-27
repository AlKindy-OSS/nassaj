/**
 * B-2268 — a member who receives a peer report in their own Codex conversation can
 * close the sessions on the card once. Real hook socket, parity broker and MCP relay.
 * The member, session writes, audit sink and App Server turn are local fixtures.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import test, { type TestContext } from 'node:test';

import { armCrossHarnessRelay, attachRelayToRun, stopRelayMcpListener, type RelayRunAttachment } from '@/modules/peer-relay/index.js';
// eslint-disable-next-line boundaries/dependencies -- exercise the relay runtime's admission, not exported by the public barrel.
import { admitPeerSteer, type PeerSteerAdmission } from '@/modules/peer-relay/peer-steer.js';
import { configureSessionControl, resetSessionControlForTests } from '@/modules/session-control/index.js';
import { resolveParityPermission } from '@/services/permission-parity/parity-permissions.js';

import { codexMemberTools } from '../codex-member-tools.js';
import { openCodexRunPolicy } from '../codex-run-policy.js';
import { armCodexSteerRun, findCodexPeerSteerTarget } from '../codex-steer-adapter.js';
import type { CodexSteerObserver } from '../codex-app-server-run.js';

const TOOL = 'mcp__nassaj_relay_2__control_sessions';
const CLOSE = { action: 'close', session_ids: ['one', 'two', 'private'], reason: 'finished' };
const TURN = { thread_id: 'chat', turn_id: 'turn', session_id: 'chat' };
type Card = { requestId: string; kind: string; toolName: string; input: unknown };
type Decision = { decision: string; reason?: string };

/** Send a PreToolUse exactly as the hook client does, and let its socket close normally. */
function hook(socketPath: string, payload: object): Promise<Decision> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let data = '';
    socket.on('error', reject);
    socket.on('data', chunk => { data += String(chunk); });
    socket.on('end', () => resolve(JSON.parse(data)));
    socket.on('connect', () => socket.write(JSON.stringify({ payload: JSON.stringify(payload) }) + '\n'));
  });
}

/** Real live admission and witness; only the App Server transport is a stand-in. */
function arm(t: TestContext, current: () => ReturnType<RelayRunAttachment['peerRun']>, turn: () => string) {
  let observer: CodexSteerObserver | null = null;
  const steer = armCodexSteerRun({
    starterUserId: 7, sessionId: () => 'chat', permissionMode: 'default', send() {},
    peer: { current, interrupt: () => assert.fail('must leave the member running') },
    thread: { steerReady: () => true, peerTurnId: turn, setSteerObserver: next => { observer = next; },
      steer: async ({ uuid, input }) => { observer!.onWitness(uuid, input, turn()); return 'sent'; } },
  })!;
  steer.bind('chat');
  t.after(() => steer.close('input_closed'));
  let seq = 0;
  const report = async () => {
    const target = findCodexPeerSteerTarget('chat')!;
    const row = { id: 'report-' + ++seq, chain_id: 'chain', hop: 1, from_user_id: 7,
      to_user_id: 7, from_session_id: 'one', to_session_id: 'chat' } as PeerSteerAdmission['row'];
    const delivery = await admitPeerSteer(target, { row, onlyStarter: 7, wrapped: 'report', baselineUsd: 0, maxTurnMs: 1000 });
    assert.equal(delivery?.proof, 'proven');
  };
  return { report, foreignSenders: steer.run.foreignSenderUserIds };
}

async function fixture(t: TestContext, mode = 'bypassPermissions', disallowedTools: string[] = []) {
  const signal = new AbortController();
  const live = { turn: 'turn', current: true, foreign: [] as number[] };
  const principal = { id: 7, authenticationKind: 'session' };
  const effects: string[] = [];
  const audit: Record<string, unknown>[] = [];
  const frames: Card[] = [];
  const ws = Object.assign(new EventEmitter(), { readyState: 1 });
  const writer = { ws, send: (frame: Card) => frames.push(frame) };
  configureSessionControl({
    isPrincipalCurrent: (who, id) => live.current && who === principal && id === 7,
    canWrite: (id, user) => user === 7 && id !== 'private',
    isClosed: () => false, closeSession: id => effects.push(id), audit: (_, row) => audit.push(row),
  });
  armCrossHarnessRelay({});
  let relay: RelayRunAttachment | null = null;
  const { report, foreignSenders } = arm(t, () => relay?.peerRun() ?? null, () => live.turn);
  t.after(async () => { relay?.end(); armCrossHarnessRelay(null); await stopRelayMcpListener(); resetSessionControlForTests(); });
  const home = os.homedir();
  const policy = await openCodexRunPolicy({
    identity: { executablePath: '/fixture' }, userId: 7, cwd: home, env: { HOME: home }, codexHome: home,
    request: { permissionMode: mode, toolsSettings: { disallowedTools } }, writer, transport: 'app-server',
    memberOrigin: { principal, signal: signal.signal, peerRun: () => relay?.peerRun() ?? null, currentTurnId: () => live.turn },
  }, {
    claudeEnv: () => ({ HOME: home }), managedSettingsDir: home + '/managed',
    probe: async () => ({ outcome: 'pass', trust: [{ key: 'k', hash: 'sha256:' + 'a'.repeat(64) }] }),
  });
  assert.ok(policy);
  t.after(() => policy.end());
  relay = await attachRelayToRun({
    userId: 7, signal: signal.signal, sessionId: 'chat', cwd: home, permissionMode: mode, foreignSenders: () => [...foreignSenders(), ...live.foreign],
    memberTools: codexMemberTools({ principal, signal: signal.signal, consumeApproval: policy.consumeMemberApproval,
      consumePeerClose: policy.consumePeerClose }, true),
  });
  assert.ok(relay);
  policy.confirm();
  policy.bindMemberTools!('nassaj_relay_2', relay.memberToolNames!);
  policy.setSession('chat');
  const run = relay.peerRun()!;
  return { ...requests(policy, relay, frames), effects, audit, report, live, signal, run, ws, writer, policy, principal };
}

function requests(policy: NonNullable<Awaited<ReturnType<typeof openCodexRunPolicy>>>, relay: RelayRunAttachment, frames: Card[]) {
  let next = 0;
  const decide = (extra: object = {}) => hook(policy.env.NASSAJ_CODEX_POLICY_SOCKET, {
    hook_event_name: 'PreToolUse', tool_name: TOOL, tool_input: CLOSE, tool_use_id: 'call-' + ++next,
    session_id: 'chat', turn_id: 'turn', cwd: os.homedir(), ...extra,
  });
  const call = async (input: object = CLOSE, meta: object = TURN) => {
    const response = await fetch(relay!.url, { method: 'POST', headers: { Authorization: 'Bearer ' + relay!.token,
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'control_sessions', arguments: input, _meta: { 'x-codex-turn-metadata': meta } } }) });
    return JSON.parse((await response.json()).result.content[0].text);
  };
  const cards = () => frames.filter(frame => frame.kind === 'permission_request');
  const ask = async (extra: object = {}) => {
    const count = cards().length;
    const result = decide(extra);
    let settled = false;
    void result.then(() => { settled = true; });
    for (let i = 0; !settled && i < 200 && cards().length === count; i++) await new Promise(resolve => setTimeout(resolve, 5));
    const card = cards()[count];
    assert.ok(card, 'a peer report always requires a human card before closing, even in bypass');
    const answer = (fields: object = {}) => resolveParityPermission(card.requestId, {
      requesterUserId: 7, requesterAuthKind: 'session', allow: true, ...fields,
    });
    return { result, card, answer };
  };
  return { ask, decide, cards, call };
}

test('B-2268: after a peer report the starter can approve this close once, with each target checked and audited', async t => {
  const f = await fixture(t);
  await f.report();
  const { result, card, answer } = await f.ask();
  assert.equal(card.toolName, TOOL);
  assert.deepEqual(card.input, CLOSE);
  assert.deepEqual(f.effects, []);
  assert.equal(answer(), true);
  assert.equal((await result).decision, 'allow');
  assert.deepEqual((await f.call()).results, [
    { id: 'one', ok: true, closed: true }, { id: 'two', ok: true, closed: true }, { id: 'private', ok: false, code: 'not_found' },
  ]);
  assert.equal((await f.call()).code, 'hop_denied');
  assert.deepEqual(f.effects, ['one', 'two']);
  assert.deepEqual(f.audit.map(row => row.result), ['ok', 'ok', 'not_found', 'hop_denied', 'hop_denied', 'hop_denied']);
  assert.ok(!JSON.stringify(f.audit).includes(CLOSE.reason));
  assert.equal(f.run.peerHop, 1);
});

test('a report between the ordinary hook and MCP needs a fresh, explicitly approved invocation', async t => {
  const f = await fixture(t);
  assert.equal((await f.decide()).decision, 'allow');
  assert.equal(f.cards().length, 0);
  await f.report();
  assert.equal((await f.call()).code, 'hop_denied');
  const { answer, result } = await f.ask();
  assert.equal(answer({ requesterAuthKind: 'device_session' }), true);
  assert.equal((await result).decision, 'allow');
  assert.equal(f.policy.consumeMemberApproval!('control_sessions', TURN.turn_id, CLOSE), true, 'only the old ordinary approval');
  assert.equal(f.policy.consumeMemberApproval!('control_sessions', TURN.turn_id, CLOSE), false);
  assert.equal((await f.call()).results[0].ok, true);
  assert.deepEqual(f.effects, ['one', 'two']);
});

test('a normal ask shows one strict card and no automated, foreign, rewritten or negative answer can approve it', async t => {
  const f = await fixture(t, 'default');
  await f.report();
  const { answer, result, card } = await f.ask();
  assert.equal(resolveParityPermission(card.requestId, { allow: true }), false);
  for (const fields of [{ requesterUserId: undefined }, { requesterUserId: null }, { requesterUserId: 8 },
    { requesterAuthKind: undefined }, { requesterAuthKind: 'api_key' }, { requesterAuthKind: 'scheduled' }]) {
    assert.equal(answer(fields), false);
  }
  assert.equal(answer({ updatedInput: CLOSE }), true);
  assert.equal((await result).decision, 'deny');
  assert.equal(answer(), false);
  assert.equal(f.cards().length, 1);
  for (const fields of [{ allow: false }, { allow: 'true' }, { updatedInput: null }]) {
    const next = await f.ask();
    next.answer(fields);
    assert.equal((await next.result).decision, 'deny');
  }
  assert.equal((await f.call()).code, 'hop_denied');
  assert.deepEqual(f.effects, []);
});

test('only the same turn, root thread, exact full input, registered name and peer grant can use a card', async t => {
  const f = await fixture(t);
  await f.report();
  const { answer, result } = await f.ask();
  answer();
  assert.equal((await result).decision, 'allow');
  for (const meta of [{ thread_id: 'kid' }, { session_id: 'not-chat' }, { thread_source: 'subagent' }, { turn_id: 'other' },
    { turn_trigger: 'goal' }, { turn_trigger: null }, { agent_id: 'kid' }]) {
    assert.equal((await f.call(CLOSE, { ...TURN, ...meta })).code, 'hop_denied');
  }
  for (const fields of [{ reason: 'different' }, { extra: true }, { session_ids: ['two', 'one', 'private'] },
    { session_ids: ['one'] }, { action: 'stop' }, { action: 'stop_and_close' }, { action: 'reopen' }]) {
    assert.equal((await f.call({ ...CLOSE, ...fields })).code, 'hop_denied');
  }
  assert.deepEqual(f.effects, []);
  assert.equal((await f.decide({ tool_name: 'mcp__nassaj_relay__control_sessions' })).decision, 'allow');
  assert.equal(f.cards().length, 1);
  assert.equal(f.policy.consumePeerClose!({ ...f.run }, TURN.turn_id, CLOSE), false);
  assert.equal((await f.call()).code, 'hop_denied');
});

test('no card for invalid calls, foreign steers, ineligible turns, disabled accounts or peer-woken runs', async t => {
  const f = await fixture(t);
  await f.report();
  for (const payload of [{ session_id: 'kid' }, { agent_id: 'kid' }, { turn_trigger: 'goal' }, { turn_id: 'other' },
    { tool_input: { ...CLOSE, session_ids: ['..'] } }, { tool_input: { ...CLOSE, _meta: TURN } },
    ...['stop', 'reopen', 'stop_and_close'].map(action => ({ tool_input: { ...CLOSE, action } }))]) {
    assert.equal((await f.decide(payload)).decision, 'deny');
  }
  f.principal.authenticationKind = 'scheduled';
  assert.equal((await f.decide()).decision, 'deny');
  f.principal.authenticationKind = 'session';
  f.live.foreign.push(8);
  assert.equal((await f.decide()).decision, 'deny');
  f.live.foreign.length = 0;
  Object.assign(f.run, { peerWoken: true });
  assert.equal((await f.decide()).decision, 'deny');
  assert.equal((await f.call()).code, 'hop_denied');
  assert.equal(f.cards().length, 0);
  assert.deepEqual(f.effects, []);
});

for (const denied of [TOOL, 'mcp__nassaj-sessions__control_sessions']) {
  test('a deny rule wins before any card: ' + denied, async t => {
    const f = await fixture(t, 'bypassPermissions', [denied]);
    await f.report();
    assert.equal((await f.decide()).decision, 'deny');
    assert.equal((await f.call()).code, 'hop_denied');
    assert.deepEqual(f.cards(), []);
    assert.deepEqual(f.effects, []);
  });
}

test('a fresh report, loss of the owner socket or a foreign steer while deciding voids the answer', async t => {
  const f = await fixture(t);
  await f.report();
  const first = await f.ask();
  await f.report();
  first.answer();
  assert.equal((await first.result).decision, 'deny');
  const second = await f.ask();
  f.live.foreign.push(2);
  second.answer();
  assert.equal((await second.result).decision, 'deny');
  f.live.foreign.length = 0;
  const third = await f.ask();
  f.ws.readyState = 3;
  f.ws.emit('close');
  assert.equal((await third.result).decision, 'deny');
  assert.equal(third.answer(), false);
  assert.equal((await f.call()).code, 'hop_denied');
  assert.deepEqual(f.effects, []);
});

for (const change of ['foreign', 'turn', 'report', 'disconnect', 'toolDone', 'ended', 'identity', 'expired', 'cancel'] as const) {
  test('an approval is rechecked just before MCP: ' + change, async t => {
    const f = await fixture(t);
    await f.report();
    const { answer, result } = await f.ask();
    answer();
    assert.equal((await result).decision, 'allow');
    if (change === 'foreign') f.live.foreign.push(2);
    if (change === 'turn') f.live.turn = 'different';
    if (change === 'report') await f.report();
    if (change === 'disconnect') f.ws.readyState = 3;
    if (change === 'toolDone') f.policy.toolDone!('call-1');
    if (change === 'ended') f.policy.endTurn('turn');
    if (change === 'identity') f.live.current = false;
    if (change === 'expired') t.mock.method(Date, 'now', () => Number.MAX_SAFE_INTEGER);
    if (change === 'cancel') {
      f.signal.abort();
      assert.equal(f.policy.consumePeerClose!(f.run, TURN.turn_id, CLOSE), false);
    } else {
      assert.equal((await f.call()).code, change === 'identity' ? 'identity_changed' : 'hop_denied');
    }
    assert.deepEqual(f.effects, []);
  });
}
