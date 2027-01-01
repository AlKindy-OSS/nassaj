/**
 * ADR-254 (T-2209) — the relay's guard for the agent session-control tool: a
 * peer delivery turn never has it, and a call at effective hop > 0 (a peer-woken
 * run, or a subagent born in one) is denied by the in-process PreToolUse hook.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { SESSION_CONTROL_TOOL } from '@/modules/session-control/index.js';

import { buildPeerRelayHookMatcher, decidePeerToolUse, PEER_HOOK_MATCHER, type PeerHookDependencies } from '../peer-hook.js';
import { createPeerDeliveryTurn, createPeerRunState } from '../peer-run.js';

const deps = (originHop = 0): PeerHookDependencies => ({
  isKnownAgent: () => false,
  agentOriginHop: () => originHop,
  findSessions: () => [],
  describeSessions: () => '',
  enqueue: () => { throw new Error('no relay in this test'); },
  audit: () => undefined,
});

const delivery = (hop: number) => createPeerDeliveryTurn({ peerMessageId: 'pm', chainId: 'pc', hop, ref: 'R',
  fromMode: 'bypass', wrapped: 'w', onResult: () => undefined });
const runAt = (hop: number, members = 3) => createPeerRunState({ activeMemberCount: members, userId: 7, sessionId: 's-1',
  permissionMode: 'bypassPermissions', delivery: hop > 0 ? delivery(hop) : null });
const call = (extra: Record<string, unknown> = {}) => ({ hook_event_name: 'PreToolUse', tool_name: SESSION_CONTROL_TOOL,
  tool_input: { session_ids: ['s-2'], action: 'close' }, session_id: 's-1', ...extra });
const reasonOf = (decision: unknown): string | null =>
  (decision as { hookSpecificOutput?: { permissionDecisionReason?: string } }).hookSpecificOutput?.permissionDecisionReason ?? null;

test('a peer delivery turn disallows the session-control tool', () => {
  assert.ok(delivery(1).disallowedTools.includes(SESSION_CONTROL_TOOL));
});

test('the relay hook matches the session-control tool', () => {
  assert.ok(PEER_HOOK_MATCHER.split('|').includes(SESSION_CONTROL_TOOL));
});

test('a human run (hop 0) passes; a peer-woken run is denied with hop_denied', () => {
  assert.deepEqual(decidePeerToolUse(runAt(0), call(), deps()), {});
  assert.match(reasonOf(decidePeerToolUse(runAt(2), call(), deps())) ?? '', /hop_denied/u);
});

test('hop_denied explains how to resume in the same chat after a peer wake, live message or inherited hop', async () => {
  const steered = runAt(0);
  steered.peerHop = 1;
  for (const [run, input, origin] of [
    [runAt(1), call(), 0],
    [steered, call(), 0],
    [runAt(0), call({ agent_id: 'a1b2c3' }), 1],
  ] as const) {
    const hook = buildPeerRelayHookMatcher(run, deps(origin)).hooks[0];
    const decision = await hook(input);
    assert.equal(decision.hookSpecificOutput?.permissionDecision, 'deny');
    const reason = reasonOf(decision) ?? '';
    assert.match(reason, /^hop_denied: .*message from another session.*started.*arrived during/iu);
    assert.match(reason, /subagents.*created/iu);
    assert.match(reason, /do not retry automatically/iu);
    assert.match(reason, /after this turn ends.*normal message.*same chat/iu);
    assert.match(reason, /no new chat.*required/iu);
    assert.match(reason, /close.*sidebar/iu);
  }
});

test('a subagent born in a peer-woken run is denied even inside a human run', () => {
  const subagent = call({ agent_id: 'a1b2c3' });
  assert.match(reasonOf(decidePeerToolUse(runAt(0), subagent, deps(1))) ?? '', /hop_denied/u);
  assert.deepEqual(decidePeerToolUse(runAt(0), subagent, deps(0)), {});
});

test('a routing failure denies the tool (fail closed)', async () => {
  const throwing = { ...deps(), agentOriginHop: () => { throw new Error('registry down'); } };
  const matcher = buildPeerRelayHookMatcher(runAt(0), throwing);
  const decision = await matcher.hooks[0](call({ agent_id: 'a1' }));
  assert.match(reasonOf(decision) ?? '', /not available/u);
});
