/**
 * B-2038 stage 3 — App Server notifications → the SDK ThreadEvents `codex exec`
 * prints (ADR-222 D6, calibrated on codex-cli 0.177.4). Pure mapper, no process.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createCodexAppServerEventMapper, mapCodexAppServerItem } from '../codex-app-server-events.js';

const T = 'thread-1';
const note = (method: string, params: Record<string, unknown>) => ({ method, params });
const turn = (id: string, status = 'inProgress', error: unknown = null) => ({ threadId: T, turn: { id, items: [], status, error } });
const item = (turnId: string, payload: Record<string, unknown>) => ({ threadId: T, turnId, item: payload });

function bound(turnId = 'turn-1') {
  const mapper = createCodexAppServerEventMapper(T);
  mapper.expectTurn();
  mapper.bindTurn(turnId);
  return mapper;
}

describe('B-2038 App Server → SDK events', () => {
  it('items map to the SDK shapes exec prints', () => {
    assert.deepEqual(mapCodexAppServerItem({ type: 'agentMessage', id: 'm', text: 'hi', phase: null }), { id: 'm', type: 'agent_message', text: 'hi' });
    assert.deepEqual(mapCodexAppServerItem({ type: 'reasoning', id: 'r', summary: ['a', 'b'], content: [] }), { id: 'r', type: 'reasoning', text: 'a\n\nb' });
    assert.deepEqual(mapCodexAppServerItem({ type: 'commandExecution', id: 'c', command: 'ls', status: 'declined', aggregatedOutput: null, exitCode: null }),
      { id: 'c', type: 'command_execution', command: 'ls', aggregated_output: '', exit_code: null, status: 'failed' });
    assert.deepEqual(mapCodexAppServerItem({ type: 'fileChange', id: 'f', status: 'completed', changes: [{ path: 'a', kind: { type: 'add' }, diff: '' }] }),
      { id: 'f', type: 'file_change', changes: [{ path: 'a', kind: 'add' }], status: 'completed' });
    assert.deepEqual(mapCodexAppServerItem({ type: 'mcpToolCall', id: 'p', server: 's', tool: 't', arguments: {}, status: 'inProgress' }),
      { id: 'p', type: 'mcp_tool_call', server: 's', tool: 't', arguments: {}, status: 'in_progress' });
    assert.deepEqual(mapCodexAppServerItem({ type: 'webSearch', id: 'w', query: 'q' }), { id: 'w', type: 'web_search', query: 'q' });
    assert.deepEqual(mapCodexAppServerItem({ type: 'collabAgentToolCall', id: 'k', tool: 'spawnAgent', status: 'inProgress' }),
      { id: 'k', type: 'collab_tool_call', tool: 'spawn_agent', status: 'in_progress' });
    assert.equal(mapCodexAppServerItem({ type: 'userMessage', id: 'u', content: [] }), null, 'the prompt is not an SDK item');
  });

  it('item.started only for tool items, as exec', () => {
    const mapper = bound();
    assert.deepEqual(mapper.map(note('item/started', item('turn-1', { type: 'agentMessage', id: 'm', text: '' }))).events, []);
    assert.deepEqual(mapper.map(note('item/started', item('turn-1', { type: 'reasoning', id: 'r', summary: [] }))).events, []);
    assert.equal(mapper.map(note('item/started', item('turn-1', { type: 'commandExecution', id: 'c', command: 'ls', status: 'inProgress' }))).events[0].type, 'item.started');
  });

  it('the turn binds from turn/started when the reply has not arrived; a second turn is foreign', () => {
    const mapper = createCodexAppServerEventMapper(T);
    mapper.expectTurn();
    assert.deepEqual(mapper.map(note('turn/started', turn('turn-1'))), { events: [{ type: 'turn.started' }] });
    assert.equal(mapper.turnId, 'turn-1');
    assert.throws(() => mapper.bindTurn('turn-2'), /TURN_MISMATCH/u);
    assert.deepEqual(mapper.map(note('turn/started', turn('turn-2'))), { events: [], foreignTurnId: 'turn-2' });
    assert.deepEqual(mapper.map(note('item/completed', item('turn-2', { type: 'agentMessage', id: 'x', text: 'foreign' }))).events, []);
  });

  it('usage is the latest thread total; completed / failed / unrequested interrupt', () => {
    const mapper = bound();
    const total = { inputTokens: 40, cachedInputTokens: 8, cacheWriteInputTokens: 0, outputTokens: 12, reasoningOutputTokens: 1 };
    mapper.map(note('thread/tokenUsage/updated', { threadId: T, turnId: 'turn-1', tokenUsage: { total, last: {} } }));
    assert.deepEqual(mapper.map(note('turn/completed', turn('turn-1', 'completed'))), { ended: true, events: [{ type: 'turn.completed',
      usage: { input_tokens: 40, cached_input_tokens: 8, cache_write_input_tokens: 0, output_tokens: 12, reasoning_output_tokens: 1 } }] });
    assert.deepEqual(bound().map(note('turn/completed', turn('turn-1', 'failed', { message: 'boom' }))).events,
      [{ type: 'turn.failed', error: { message: 'boom' } }]);
    assert.deepEqual(bound().map(note('turn/completed', turn('turn-1', 'interrupted'))).events,
      [{ type: 'turn.failed', error: { message: 'Turn interrupted' } }]);
    const stopped = bound();
    stopped.markInterruptRequested();
    assert.deepEqual(stopped.map(note('turn/completed', turn('turn-1', 'interrupted'))), { events: [], ended: true }, 'our own stop is not a failure');
  });

  it('errors: a retried error is silent; a final one is an SDK error; a warning is an error item', () => {
    const mapper = bound();
    assert.deepEqual(mapper.map(note('error', { threadId: T, turnId: 'turn-1', willRetry: true, error: { message: 'retrying' } })).events, []);
    assert.deepEqual(mapper.map(note('error', { threadId: T, turnId: 'turn-1', willRetry: false, error: { message: 'quota' } })).events,
      [{ type: 'error', message: 'quota' }]);
    assert.deepEqual(mapper.map(note('warning', { threadId: T, message: 'Model metadata for `x` not found.' })).events,
      [{ type: 'item.completed', item: { id: 'warning_0', type: 'error', message: 'Model metadata for `x` not found.' } }]);
    assert.deepEqual(mapper.map(note('configWarning', { summary: 'bubblewrap' })).events, []);
  });

  it('plan updates are one todo_list item: started, updated, completed at turn end', () => {
    const mapper = bound();
    const plan = (status: string) => note('turn/plan/updated', { threadId: T, turnId: 'turn-1', plan: [{ step: 'one', status }] });
    assert.equal(mapper.map(plan('inProgress')).events[0].type, 'item.started');
    const updated = mapper.map(plan('completed')).events[0];
    assert.deepEqual(updated, { type: 'item.updated', item: { id: 'plan_0', type: 'todo_list', items: [{ text: 'one', completed: true }] } });
    const end = mapper.map(note('turn/completed', turn('turn-1', 'completed'))).events;
    assert.deepEqual(end[0], { type: 'item.completed', item: { id: 'plan_0', type: 'todo_list', items: [{ text: 'one', completed: true }] } });
    assert.equal(end[1].type, 'turn.completed');
  });

  it('another thread (a sub-agent) is not forwarded; remote control status is surfaced', () => {
    const mapper = bound();
    assert.deepEqual(mapper.map(note('item/completed', { threadId: 'child', turnId: 'turn-1', item: { type: 'agentMessage', id: 'c', text: 'x' } })).events, []);
    assert.equal(mapper.map(note('remoteControl/status/changed', { status: 'connecting' })).remoteControlStatus, 'connecting');
  });

  it('a turn one of the member\'s hooks ended is a finished turn, even with a steer waiting', () => {
    const mapper = createCodexAppServerEventMapper(T, { holdCompletion: () => true });
    mapper.expectTurn();
    mapper.bindTurn('turn-1');
    mapper.markHookStopped();
    const { events, ended } = mapper.map(note('turn/completed', turn('turn-1', 'interrupted')));
    assert.deepEqual([ended, events.map((event) => event.type), mapper.completionHeld], [true, ['turn.completed'], false]);
    assert.equal(events[0].hookStopped, true, 'a hook stop cannot trigger a deferred ordinary send');
  });
});
