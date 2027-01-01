import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
  armCrossHarnessRelay, attachRelayToRun, createPeerRunState, stopRelayMcpListener, type PeerDeliveryTurn,
} from '@/modules/peer-relay/index.js';

import { configureSessionControl, resetSessionControlForTests } from '@/modules/session-control/index.js';

import { codexMemberTools } from '../codex-member-tools.js';

const member = { userId: 1, sessionId: 'chat', permissionMode: 'default' };
const delivery: PeerDeliveryTurn = {
  peerMessageId: 'message', chainId: 'chain', hop: 1, ref: 'ref', fromMode: 'default',
  wrapped: 'peer', maxBudgetUsd: 1, disallowedTools: [], consumed: false, personGates: [], onResult() {},
};

/** What Codex sends with a call of the member's own turn (codex-cli 0.179.0). */
const TURN = { session_id: 'chat', thread_id: 'chat', turn_id: 'turn', model: 'gpt-6.1-sol' };
const metaOf = (turn: unknown) => ({ 'x-codex-turn-metadata': turn });
const originOf = (signal: AbortSignal, consumeApproval: (() => boolean) | undefined = () => true) => ({ principal: { id: 1 }, signal, consumeApproval });

test('a foreign steer, peer hop or abort blocks both member tools before any side effect', async t => {
  let checked = 0;
  configureSessionControl({ isPrincipalCurrent: () => { checked++; return false; } });
  t.after(resetSessionControlForTests);
  const controller = new AbortController();
  const tools = codexMemberTools(originOf(controller.signal), true)!;
  const run = createPeerRunState({ ...member, activeMemberCount: 2 });
  const check = async (code: string) => {
    const control = await tools[0].call(run, { action: 'close', session_ids: ['other'] }, metaOf(TURN));
    assert.equal(JSON.parse(control.content[0].text).code, code);
    const vendor = await tools[1].call(run, { provider: 'kimi', prompt: 'fixture' }, metaOf(TURN));
    assert.equal(vendor.isError, true);
    assert.match(vendor.content[0].text, /vendor delegation unavailable/u);
  };
  run.foreignSenders = () => [2];
  await check('origin_denied');
  run.foreignSenders = () => [];
  controller.abort();
  await check('origin_denied');
  run.peerHop = 1;
  await check('hop_denied');
  assert.equal(checked, 0, 'origin refusal comes before any credential or identity check');
});

test('a peer delivery never receives member tools even if the caller supplies them', async t => {
  armCrossHarnessRelay({});
  t.after(async () => { armCrossHarnessRelay(null); await stopRelayMcpListener(); });
  const { signal } = new AbortController();
  const relay = await attachRelayToRun({
    ...member, signal, delivery, cwd: null, foreignSenders: () => [],
    memberTools: codexMemberTools(originOf(signal), true),
  });
  assert.ok(relay);
  t.after(relay.end);
  assert.equal(relay.memberToolNames, undefined);
});

/** Every close and vendor credential check is recorded, none is real. */
function recorded(t: TestContext) {
  const effects: string[] = [];
  configureSessionControl({ isPrincipalCurrent: () => { effects.push('checked'); return true; }, canWrite: () => true, isClosed: () => false,
    closeSession: id => { effects.push(id); }, notifyChanged: () => undefined });
  t.after(resetSessionControlForTests);
  return effects;
}
const CLOSE = { action: 'close', session_ids: ['other'] };

test('T-2281: a call that Codex does not mark as the member\'s own turn is refused by both tools', async t => {
  const effects = recorded(t);
  const tools = codexMemberTools(originOf(new AbortController().signal), true)!;
  const run = createPeerRunState({ ...member, activeMemberCount: 2 });
  const { thread_id: _thread, ...noThread } = TURN;
  const { turn_id: _turn, ...noTurn } = TURN;
  const foreign: Array<[string, unknown]> = [
    ['no metadata', undefined], ['no turn metadata', { threadId: 'chat' }], ['text instead of an object', metaOf(JSON.stringify(TURN))],
    ['no thread', metaOf(noThread)], ['no turn', metaOf(noTurn)], ['an empty turn', metaOf({ ...TURN, turn_id: '' })],
    ['a goal', metaOf({ ...TURN, turn_trigger: 'goal' })], ['a trigger of a later release', metaOf({ ...TURN, turn_trigger: null })],
    ['a sub-agent', metaOf({ ...TURN, thread_id: 'kid', thread_source: 'subagent' })],
  ];
  for (const [what, meta] of foreign) {
    const control = await tools[0].call(run, CLOSE, meta);
    assert.equal(JSON.parse(control.content[0].text).code, 'origin_denied', what);
    assert.equal((await tools[1].call(run, { provider: 'kimi', prompt: 'fixture' }, meta)).isError, true, what);
  }
  const unborn = createPeerRunState({ ...member, sessionId: null, activeMemberCount: 2 });
  assert.equal((await tools[0].call(unborn, CLOSE, metaOf(TURN))).isError, true, 'a run that does not know its chat yet');
  assert.deepEqual(effects, []);
  assert.equal((await tools[0].call(run, CLOSE, metaOf(TURN))).isError, false);
  assert.deepEqual(effects, ['checked', 'other']);
});

test('T-2281: only a call the policy hook allowed runs, and without that hook the tools are not offered', async t => {
  const effects = recorded(t);
  const { signal } = new AbortController();
  const asked: unknown[] = [];
  const tools = codexMemberTools({ principal: { id: 1 }, signal, consumeApproval: (...call) => { asked.push(call); return false; } }, true)!;
  const run = createPeerRunState({ ...member, activeMemberCount: 2 });
  const vendor = { provider: 'kimi', prompt: 'fixture' };
  assert.equal((await tools[0].call(run, CLOSE, metaOf(TURN))).isError, true);
  assert.equal((await tools[1].call(run, vendor, metaOf(TURN))).isError, true);
  assert.deepEqual(asked, [['control_sessions', 'turn', CLOSE], ['delegate_to_vendor', 'turn', vendor]]);
  assert.deepEqual(effects, []);
  assert.equal(codexMemberTools({ principal: { id: 1 }, signal, consumeApproval: undefined }, true), undefined);
});

test('T-2281: the relay takes the metadata from the request, never from the tool\'s arguments', async t => {
  const effects = recorded(t);
  armCrossHarnessRelay({});
  t.after(async () => { armCrossHarnessRelay(null); await stopRelayMcpListener(); });
  const { signal } = new AbortController();
  const relay = (await attachRelayToRun({ ...member, sessionId: null, signal, delivery: null, cwd: null, foreignSenders: () => [],
    memberTools: codexMemberTools(originOf(signal), false) }))!;
  t.after(relay.end);
  relay.bindSession('chat');
  const call = async (params: object) => {
    const reply = await fetch(relay.url, { method: 'POST', headers: { Authorization: `Bearer ${relay.token}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'control_sessions', ...params } }) });
    return JSON.parse((await reply.json()).result.content[0].text);
  };
  assert.equal((await call({ arguments: { ...CLOSE, _meta: metaOf(TURN) } })).code, 'origin_denied');
  assert.equal((await call({ arguments: { ...CLOSE, _meta: metaOf(TURN) }, _meta: metaOf({ ...TURN, turn_trigger: 'goal' }) })).code, 'origin_denied');
  assert.deepEqual(effects, []);
  assert.deepEqual((await call({ arguments: CLOSE, _meta: metaOf(TURN) })).results, [{ id: 'other', ok: true, closed: true }]);
});
