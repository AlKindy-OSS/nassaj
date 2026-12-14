/**
 * ADR-254 (T-2209) — the per-spawn `nassaj-sessions` MCP server: an in-process
 * `sdk` entry (so B-524 keeps it off argv), the tool name the guards match, the
 * tool handler's text result, and a fail-closed runtime before boot wiring.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

// eslint-disable-next-line boundaries/no-unknown -- the real B-524 split, as claude-sdk.js runs it.
import { splitSdkMcpServers } from '@/services/mcp-config-file.js';

import {
  buildSessionControlMcp,
  configureSessionControl,
  createControlSessionsHandler,
  getSessionControlDependencies,
  resetSessionControlForTests,
  SESSION_CONTROL_SERVER_NAME,
  SESSION_CONTROL_TOOL,
  type SessionControlRun,
} from '../index.js';

const run: SessionControlRun = { userId: 7, principal: null, liveSessionId: () => 'self', originDenial: () => null };

test('the tool is addressed as mcp__nassaj-sessions__control_sessions', () => {
  assert.equal(SESSION_CONTROL_SERVER_NAME, 'nassaj-sessions');
  assert.equal(SESSION_CONTROL_TOOL, 'mcp__nassaj-sessions__control_sessions');
});

test('the built server is an in-process sdk entry that survives the B-524 split', () => {
  const server = buildSessionControlMcp(run) as { type?: string; name?: string };
  assert.equal(server.type, 'sdk');
  assert.equal(server.name, SESSION_CONTROL_SERVER_NAME);
  const { inProcess, external } = splitSdkMcpServers({ [SESSION_CONTROL_SERVER_NAME]: server as never });
  assert.ok(inProcess[SESSION_CONTROL_SERVER_NAME]);
  assert.deepEqual(external, {});
});

test('before boot wiring every target is not_found and nothing is stopped (fail closed)', async () => {
  resetSessionControlForTests();
  const deps = getSessionControlDependencies();
  assert.equal(deps.canWrite('any', 7), false);
  assert.deepEqual(await deps.stopTurn('any', 7), { stopped: false, code: 'provider_runtime_unavailable' });
  const handler = createControlSessionsHandler(run);
  const answer = await handler({ session_ids: ['any'], action: 'close' });
  assert.equal(answer.isError, true, 'no principal check is wired, so the batch is refused');
  assert.equal(JSON.parse(answer.content[0].text).code, 'identity_changed');
  configureSessionControl({ isPrincipalCurrent: () => true });
  const gated = await handler({ session_ids: ['any'], action: 'close' });
  assert.deepEqual(JSON.parse(gated.content[0].text).results, [{ id: 'any', ok: false, code: 'not_found' }]);
  resetSessionControlForTests();
});

test('the handler returns the batch as JSON text and marks a refused batch as an error', async () => {
  const closed: string[] = [];
  configureSessionControl({
    canWrite: () => true,
    isClosed: () => false,
    closeSession: (id) => { closed.push(id); },
    isPrincipalCurrent: () => true,
  });
  try {
    const handler = createControlSessionsHandler(run);
    const ok = await handler({ session_ids: ['s-1'], action: 'close' });
    assert.equal(ok.isError, false);
    assert.deepEqual(JSON.parse(ok.content[0].text), { action: 'close', results: [{ id: 's-1', ok: true, closed: true }] });
    assert.deepEqual(closed, ['s-1']);
    const bad = await handler({ session_ids: [''], action: 'close' });
    assert.equal(bad.isError, true);
    assert.equal(JSON.parse(bad.content[0].text).code, 'invalid_input');
  } finally {
    resetSessionControlForTests();
  }
});
