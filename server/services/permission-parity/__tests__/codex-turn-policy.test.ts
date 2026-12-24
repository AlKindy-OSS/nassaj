/** ADR-275 F3 (T-2261): what ends with a turn, what ends with the run, and who can answer. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { createCodexTurnPolicy } from '../codex-turn-policy.js';
import { resolveParityPermission } from '../parity-permissions.js';

type Frame = { kind: string; requestId: string };

/** A policy whose engine asks about every call, with one connected member (id 7). */
function setup({ connected = true, cardMs = 5000 } = {}) {
  const frames: Frame[] = [];
  const writer = connected ? { ws: Object.assign(new EventEmitter(), { readyState: 1 }), send: (frame: Frame) => frames.push(frame) } : undefined;
  const engine = { decideTool: async () => ({ behavior: 'ask', decision: 'ask', reason: 'asks', suggestions: [] }), setSession() {} };
  const policy = createCodexTurnPolicy({ engine, ownerUserId: 7, writer, cardMs });
  const call = (turn: string, agent?: string, signal = new AbortController().signal) => policy.decide({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'x' }, tool_use_id: 'c', turn_id: turn, cwd: '/', ...(agent ? { agent_id: agent } : {}),
  }, signal);
  const cards = () => frames.filter((frame) => frame.kind === 'permission_request');
  const card = async (count = 1) => {
    for (let i = 0; i < 200 && cards().length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    return cards()[count - 1];
  };
  const allow = (frame: Frame) => resolveParityPermission(frame.requestId, { allow: true, requesterUserId: 7 });
  return { policy, call, card, allow, frames };
}

test('nothing is allowed before the run\'s process listed the hook as trusted', async () => {
  const { call, frames } = setup();
  assert.equal((await call('t1')).decision, 'deny');
  assert.equal(frames.length, 0);
});

test('an allow runs the call; the end of the turn closes its card and denies its later calls', async () => {
  const { policy, call, card, allow } = setup();
  policy.confirm();
  const first = call('t1');
  allow(await card(1));
  assert.deepEqual(await first, { decision: 'allow' });
  const waiting = call('t1');
  const open = await card(2);
  policy.endTurn('t1');
  assert.deepEqual([(await waiting).decision, allow(open)], ['deny', false]);
  assert.match((await call('t1')).reason ?? '', /turn has ended/u);
});

test('a steer\'s follow-up turn and a sub-agent go on after a turn ends; nothing does after the run', async () => {
  const { policy, call, card, allow } = setup();
  policy.confirm();
  policy.endTurn('t1');
  const [steer, agent] = [call('t2'), call('t1', 'kid')];
  allow(await card(1));
  allow(await card(2));
  assert.deepEqual([(await steer).decision, (await agent).decision], ['allow', 'allow']);
  const last = call('t2', 'kid');
  await card(3);
  policy.end();
  assert.equal((await last).decision, 'deny');
  assert.equal((await call('t3', 'kid')).decision, 'deny');
});

test('nobody connected, no answer in time, or Codex gone: denied', async () => {
  const offline = setup({ connected: false });
  offline.policy.confirm();
  assert.match((await offline.call('t1')).reason ?? '', /nobody is connected/u);
  const slow = setup({ cardMs: 60 });
  slow.policy.confirm();
  assert.match((await slow.call('t1')).reason ?? '', /nobody answered/u);
  const gone = setup();
  gone.policy.confirm();
  const abort = new AbortController();
  const waiting = gone.call('t1', undefined, abort.signal);
  await gone.card();
  abort.abort();
  assert.equal((await waiting).decision, 'deny');
});

test('a payload that is not a tool call is denied', async () => {
  const { policy } = setup();
  policy.confirm();
  assert.equal((await policy.decide({ hook_event_name: 'Stop' }, new AbortController().signal)).decision, 'deny');
});

test('PreToolUse `continue: false`: the call runs, and its end ends the turn; a sub-agent\'s ends only itself', async () => {
  const stops: string[] = [];
  let aborted = 0;
  const engine = { decideTool: async ({ args }: { args: { input: { command: string } } }) => ({ decision: 'allow', claude: { tool_name: 'Bash', tool_input: {} },
    ...(args.input.command === 'stop' ? { stopTurn: 'enough' } : {}) }), hooks: { abort: () => { aborted += 1; } } };
  const policy = createCodexTurnPolicy({ engine, ownerUserId: 7, cardMs: 5000, onTurnStop: (reason) => { stops.push(reason); } });
  policy.confirm();
  const call = async (command: string, id: string, agent?: string) => (await policy.decide({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command },
    tool_use_id: id, turn_id: 't', cwd: '/', ...(agent ? { agent_id: agent } : {}) }, new AbortController().signal)).decision;
  assert.equal(await call('stop', 'k1', 'kid'), 'allow');
  assert.deepEqual([policy.unfinished('t'), policy.unfinished('other')], [[], []], 'a sub-agent\'s call is not the turn\'s');
  policy.toolDone('k1');
  assert.deepEqual([await call('ls', 'k2', 'kid'), await call('ls', 'c1')], ['deny', 'allow']);
  assert.deepEqual(policy.unfinished('t'), ['c1']);
  policy.toolDone('c1');
  assert.deepEqual(policy.unfinished('t'), []);
  assert.equal(await call('stop', 'c2'), 'allow');
  assert.deepEqual(stops, []);
  policy.toolDone('unknown');
  policy.toolDone('c2');
  assert.deepEqual(stops, ['enough']);
  assert.equal(await call('ls', 'c3'), 'deny');
  policy.end();
  assert.equal(aborted, 1, 'hooks still running go with the run');
});

test('the second MCP prompt consumes only the same approved tool, turn and arguments, once', async () => {
  const { policy, card, allow } = setup();
  const name = 'mcp__nassaj_relay__control_sessions';
  const input = { action: 'stop', session_ids: ['one'] };
  policy.confirm();
  for (const count of [1, 2, 3, 4]) {
    const turn = 't' + count;
    const id = 'id' + count;
    const decision = policy.decide({
      hook_event_name: 'PreToolUse', tool_name: name, tool_input: input, tool_use_id: id, turn_id: turn, cwd: '/',
    }, new AbortController().signal);
    const frame = await card(count);
    assert.equal(policy.consumeApproval(name, turn, input), false);
    allow(frame);
    assert.equal((await decision).decision, 'allow');
    assert.equal(policy.consumeApproval(name, 'other', input), false);
    assert.equal(policy.consumeApproval('mcp__other__control_sessions', turn, input), false);
    assert.equal(policy.consumeApproval(name, turn, { ...input, session_ids: ['other'] }), false);
    if (count === 1) assert.equal(policy.consumeApproval(name, turn, structuredClone(input)), true);
    if (count === 2) policy.toolDone(id);
    if (count === 3) policy.endTurn(turn);
    if (count === 4) policy.end();
    assert.equal(policy.consumeApproval(name, turn, input), false);
  }
});
