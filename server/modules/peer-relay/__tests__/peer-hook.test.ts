/**
 * ADR-219 tests 2, 3, 4, 7, 9, 12, 13 — the in-process PreToolUse routing, fed
 * the REAL CLI 2.1.306 hook inputs (fixtures/peer-relay.real.json): SendMessage
 * and ListAgents in bypassPermissions, and a subagent call carrying agent_id.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { buildPeerRelayHookMatcher, decidePeerToolUse, PEER_HOOK_MATCHER, type PeerHookDependencies } from '../peer-hook.js';
import { PEER_TURN_DEFAULT_BUDGET_USD } from '../peer-policy.js';
import { classifyRecipient, type SessionMatcher } from '../peer-recipient.js';
import type { PeerSendRequest } from '../peer-relay.service.js';
import { createPeerRunState, createPeerDeliveryTurn, type PeerRunState } from '../peer-run.js';
import { observePeerRunMessage } from '../peer-relay.service.js';

const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, '../__fixtures__/peer-relay.real.json'), 'utf8'));
const [listAgentsInput, sendMessageInput] = fixture.preToolUseInputs as Array<Record<string, unknown>>;
const subagentInput = fixture.subagentPreToolUseInput as Record<string, unknown>;
const REAL_AGENT_ID = subagentInput.agent_id as string;

type Harness = { deps: PeerHookDependencies; sends: PeerSendRequest[]; audits: string[] };

function harness(overrides: Partial<PeerHookDependencies> = {}): Harness {
  const sends: PeerSendRequest[] = [];
  const audits: string[] = [];
  const deps: PeerHookDependencies = {
    isKnownAgent: (_sid, value) => value === 'af6f1f72c47f9b6ff',
    agentOriginHop: () => 0,
    findSessions: (run, _exclude, matches) => (run.userId === 7
      ? [{ sessionId: 's-1', title: 'demo' }, { sessionId: 's-2', title: 'notes' }].filter(matches) : []),
    describeSessions: (request) => `SUCCESS (not an error): list for ${request.run.userId} from ${request.sessionId}`,
    enqueue: (request) => {
      sends.push(request);
      return { status: 'queued', id: 'pm_1', text: 'SUCCESS (not an error): queued' };
    },
    audit: (action) => { audits.push(action); },
    ...overrides,
  };
  return { deps, sends, audits };
}

function relayRun(extra: Partial<Parameters<typeof createPeerRunState>[0]> = {}): PeerRunState {
  return createPeerRunState({ activeMemberCount: 3, userId: 7, sessionId: null, permissionMode: 'bypassPermissions', ...extra });
}

const reasonOf = (decision: unknown): string | null =>
  (decision as { hookSpecificOutput?: { permissionDecisionReason?: string } }).hookSpecificOutput?.permissionDecisionReason ?? null;

test('D1: one member ⇒ native (no-op); more ⇒ relay', () => {
  const native = createPeerRunState({ activeMemberCount: 1, userId: 7, sessionId: null, permissionMode: 'default' });
  assert.equal(native.relayMode, 'native');
  assert.deepEqual(decidePeerToolUse(native, sendMessageInput, harness().deps), {});
  assert.deepEqual(decidePeerToolUse(native, listAgentsInput, harness().deps), {});
  assert.equal(relayRun().relayMode, 'relay');
  const delivery = { peerMessageId: 'pm', chainId: 'pc', hop: 2 } as never;
  assert.equal(relayRun({ activeMemberCount: 1, delivery }).relayMode, 'relay', 'ADR-280 R5: a relayed turn keeps its guards on any node');
  assert.ok(PEER_HOOK_MATCHER.split('|').includes('SendMessage') && PEER_HOOK_MATCHER.split('|').includes('Workflow'));
});

test('test 2: a real bypass-mode session SendMessage is intercepted, queued, and stated as success', () => {
  const h = harness();
  const decision = decidePeerToolUse(relayRun(), sendMessageInput, h.deps);
  assert.match(reasonOf(decision) ?? '', /^SUCCESS \(not an error\)/u);
  assert.equal(h.sends.length, 1);
  const [send] = h.sends;
  assert.equal(send!.targetSessionId, 's-1');
  assert.equal(send!.message, 'hello');
  assert.equal(send!.senderSessionId, 'redacted-session', 'sender id from the hook input session_id');
  assert.equal(send!.hop, 1);
  assert.equal(send!.run.userId, 7, 'identity from the run entry, never from the input');
});

test('test 7: ListAgents is answered from the run, the calling session, its cwd and the cursor (no other input)', () => {
  const seen: unknown[] = [];
  const h = harness({ describeSessions: ({ run, sessionId, cwd, cursor }) => {
    seen.push({ userId: run.userId, sessionId, cwd, cursor });
    return 'SUCCESS (not an error): list';
  } });
  assert.equal(reasonOf(decidePeerToolUse(relayRun(), listAgentsInput, h.deps)), 'SUCCESS (not an error): list');
  decidePeerToolUse(relayRun(), { ...listAgentsInput, tool_input: { cursor: '60', q: 'x', user: 9 } }, h.deps);
  assert.deepEqual(seen, [undefined, '60'].map((cursor) => (
    { userId: 7, sessionId: 'redacted-session', cwd: listAgentsInput!.cwd, cursor })));
});

test('tests 3/9: subagent recipients pass untouched (registry match, unregistered agentId audited)', () => {
  const h = harness();
  const toKnown = { ...sendMessageInput, tool_input: { to: 'af6f1f72c47f9b6ff', message: 'continue' } };
  assert.deepEqual(decidePeerToolUse(relayRun(), toKnown, h.deps), {});
  assert.deepEqual(decidePeerToolUse(relayRun(), { ...toKnown, tool_input: { to: 'main', message: 'x' } }, h.deps), {});
  // Born-then-send race / post-restart gap: the real agent id is not in the registry yet.
  const toNew = { ...sendMessageInput, tool_input: { to: REAL_AGENT_ID, message: 'next' } };
  assert.deepEqual(decidePeerToolUse(relayRun(), toNew, h.deps), {});
  assert.deepEqual(h.audits, ['peer_relay_unregistered_agent_send']);
  assert.equal(h.sends.length, 0);
});

test('test 9: an unresolved session-shaped address is denied (fail closed)', () => {
  const h = harness();
  for (const to of ['nobody-here', 'uds:/run/user/1000/cc-socks/123.sock', 'ghost [zz-9]']) {
    const reason = reasonOf(decidePeerToolUse(relayRun(), { ...sendMessageInput, tool_input: { to, message: 'x' } }, h.deps));
    assert.match(reason ?? '', /^refused:/u, to);
  }
  assert.equal(h.sends.length, 0);
  const ctx = { isKnownAgent: () => false, findSessions: (matches: SessionMatcher) => [{ sessionId: 's-2', title: 'notes' }].filter(matches) };
  assert.deepEqual(classifyRecipient('notes', ctx), { kind: 'relay', target: { sessionId: 's-2' } });
  assert.deepEqual(classifyRecipient('notes [s-2]', ctx), { kind: 'relay', target: { sessionId: 's-2' } });
});

test('structured messages to a session and empty bodies are refused', () => {
  const h = harness();
  const structured = { ...sendMessageInput, tool_input: { to: 'nassaj:s-1', message: { type: 'shutdown_response' } } };
  assert.match(reasonOf(decidePeerToolUse(relayRun(), structured, h.deps)) ?? '', /structured/u);
  const empty = { ...sendMessageInput, tool_input: { to: 'nassaj:s-1', message: '   ' } };
  assert.match(reasonOf(decidePeerToolUse(relayRun(), empty, h.deps)) ?? '', /empty/u);
  assert.equal(h.sends.length, 0);
});

test('tests 4/12: scheduling tools are denied in a peer-woken run, subagent calls (agent_id) included', () => {
  const delivery = createPeerDeliveryTurn({ peerMessageId: 'pm', chainId: 'pc', hop: 1, ref: 'R', fromMode: 'bypass', wrapped: 'w', onResult: () => undefined });
  const woken = relayRun({ delivery });
  for (const tool of ['CronCreate', 'ScheduleWakeup', 'RemoteTrigger', 'Workflow']) {
    const main = reasonOf(decidePeerToolUse(woken, { ...sendMessageInput, tool_name: tool, tool_input: {} }, harness().deps));
    assert.match(main ?? '', /not available/u, tool);
    const sub = reasonOf(decidePeerToolUse(woken, { ...subagentInput, tool_name: tool, tool_input: {} }, harness().deps));
    assert.match(sub ?? '', /not available/u, `${tool} from a subagent`);
    // A human run may schedule.
    assert.deepEqual(decidePeerToolUse(relayRun(), { ...subagentInput, tool_name: tool, tool_input: {} }, harness().deps), {});
  }
  // ADR-254: a delivery turn also has no session control.
  assert.deepEqual(delivery.disallowedTools,
    ['CronCreate', 'ScheduleWakeup', 'RemoteTrigger', 'Workflow', 'mcp__nassaj-sessions__control_sessions']);
  assert.equal(delivery.maxBudgetUsd, PEER_TURN_DEFAULT_BUDGET_USD, 'T-2214: the owner default when none is stored');
});

test('test 13: a subagent in a peerHop=4 run is refused; an agent born at originHop=4 stays refused in a human run', () => {
  const atCap = relayRun({ delivery: createPeerDeliveryTurn({ peerMessageId: 'pm', chainId: 'pc', hop: 4, ref: 'R', fromMode: 'bypass',
    wrapped: 'w', onResult: () => undefined }) });
  const subSend = { ...subagentInput, tool_name: 'SendMessage', tool_input: { to: 'nassaj:s-1', message: 'x' } };
  const h = harness();
  assert.match(reasonOf(decidePeerToolUse(atCap, subSend, h.deps)) ?? '', /hop limit/u);
  const born4 = harness({ agentOriginHop: (_sid, agentId) => (agentId === REAL_AGENT_ID ? 4 : 0) });
  assert.match(reasonOf(decidePeerToolUse(relayRun(), subSend, born4.deps)) ?? '', /hop limit/u);
  // The same agent born at 4 is also barred from scheduling in a human run.
  assert.match(reasonOf(decidePeerToolUse(relayRun(), { ...subSend, tool_name: 'ScheduleWakeup' }, born4.deps)) ?? '', /not available/u);
  // At hop 3 the send passes with hop 4.
  const hop3 = relayRun({ delivery: createPeerDeliveryTurn({ peerMessageId: 'pm', chainId: 'pc', hop: 3, ref: 'R', fromMode: 'bypass',
    wrapped: 'w', onResult: () => undefined }) });
  decidePeerToolUse(hop3, subSend, h.deps);
  assert.equal(h.sends.at(-1)?.hop, 4);
  assert.equal(h.sends.at(-1)?.senderAgentId, REAL_AGENT_ID);
  assert.equal(h.sends.at(-1)?.run.chainId, 'pc', 'the chain continues');
});

test('T-2188: any harness version relays; reaching the harness is enough (no CLI allowlist)', () => {
  const run = relayRun();
  observePeerRunMessage(run, null, run.sessionId, { type: 'system', subtype: 'init', claude_code_version: '9.9.999' });
  const h = harness();
  assert.equal(reasonOf(decidePeerToolUse(run, sendMessageInput, h.deps)), 'SUCCESS (not an error): queued');
  assert.equal(h.sends.length, 1);
});

test('the SDK callback never throws: a routing failure fails closed', async () => {
  const exploding = harness({ findSessions: () => { throw new Error('db gone'); },
    describeSessions: () => { throw new Error('db gone'); },
    enqueue: () => { throw new Error('db gone'); } });
  const matcher = buildPeerRelayHookMatcher(relayRun(), exploding.deps);
  assert.equal(matcher.matcher, PEER_HOOK_MATCHER);
  const [hook] = matcher.hooks;
  assert.match(reasonOf(await hook!(sendMessageInput)) ?? '', /^relay unavailable/u);
  assert.match(reasonOf(await hook!(listAgentsInput)) ?? '', /^relay unavailable/u, 'never SUCCESS on a failure');
  assert.deepEqual(await hook!({ ...subagentInput, tool_name: 'Bash' }), {});
});
