/** Real Claude SDK and CLI, local scripted Anthropic responses, isolated relay database. */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { networkInterfaces } from 'node:os';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';

import { query, type McpServerConfig } from '@anthropic-ai/claude-agent-sdk';

import { closedSessionsDb, projectsDb } from '@/modules/database/index.js';
import { buildVendorDelegateMcp } from '@/modules/providers/index.js';
import {
  buildSessionControlMcp, configureSessionControl, resetSessionControlForTests, SESSION_CONTROL_SERVER_NAME, SESSION_CONTROL_TOOL,
} from '@/modules/session-control/index.js';
import { _resetProviderSecretsServerKeyCache, setProviderKey } from '@/services/isolation/provider-secrets-store.js';

import { createPeerRunState } from '../peer-run.js';
import { resetPeerRelayForTests } from '../peer-relay.service.js';
import { armCrossHarnessRelay, relayServerForNativeRun } from '../relay-run-attach.js';

import { createPeerWorld, type PeerWorld } from './peer-world.test.fixture.js';

const vendorTool = 'mcp__vendor-delegate__delegate_to_vendor';
const calls = [
  ['mcp__nassaj_relay__list_sessions', {}, /nassaj:sess-b/u],
  ['mcp__nassaj_relay__send_message', { to: 'nassaj:sess-b', message: 'local fixture only' }, /queued/iu],
  ['mcp__nassaj_relay__set_reminder', { text: 'fixture reminder', in_minutes: 60 }, /Reminder 1 set/u],
  ['mcp__nassaj_relay__list_reminders', {}, /fixture reminder/u],
  ['mcp__nassaj_relay__cancel_reminder', { id: 1 }, /cancelled/u],
  [SESSION_CONTROL_TOOL, { session_ids: ['sess-b'], action: 'stop' }, /stopped.*true/u],
  [SESSION_CONTROL_TOOL, { session_ids: ['sess-b'], action: 'close' }, /closed.*true/u],
  [SESSION_CONTROL_TOOL, { session_ids: ['sess-b'], action: 'reopen' }, /closed.*false/u],
  [vendorTool, { provider: 'kimi', prompt: 'local fixture only' }, /local vendor response/u],
] as const;

// Run only in a network namespace with just loopback and an explicitly selected CLI.
const isolated = Object.values(networkInterfaces()).flat().every((iface) => iface?.internal);
test('Claude calls nine operations with isolated stop and vendor effects', { skip: !isolated || !process.env.NASSAJ_TEST_CLAUDE_BIN, timeout: 35_000 }, async (t) => {
  const results = await exerciseClaude(t);
  assert.equal(results.length, calls.length);
  calls.forEach(([, , expected], i) => assert.match(results[i], expected));
});

function respond(res: http.ServerResponse, index: number) {
  const call = calls[index];
  const block = call ? { type: 'tool_use', id: 'tool_' + index, name: call[0], input: {} }
    : { type: 'text', text: '' };
  const usage = { input_tokens: 1, output_tokens: 1 };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const emit = (type: string, body: object = {}) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...body }) + '\n\n');
  emit('message_start', { message: { id: 'msg_' + index, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6',
    content: [], stop_reason: null, usage } });
  emit('content_block_start', { index: 0, content_block: block });
  emit('content_block_delta', { index: 0, delta: call ? { type: 'input_json_delta', partial_json: JSON.stringify(call[1]) }
    : { type: 'text_delta', text: 'complete' } });
  emit('content_block_stop', { index: 0 });
  emit('message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage });
  emit('message_stop');
  res.end();
}

function localModel(results: string[]) {
  return http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (!req.url?.startsWith('/v1/messages')) return res.writeHead(404).end();
    const { messages } = JSON.parse(body);
    const content = messages.findLast((m: { role: string }) => m.role === 'user')?.content;
    if (Array.isArray(content)) {
      for (const block of content) if (block.type === 'tool_result') results.push(JSON.stringify(block.content));
    }
    respond(res, results.length);
  });
}

// Exercise the real handlers, replacing the live process and the paid endpoint only.
function controlFixture(world: PeerWorld) {
  const effects: string[] = [];
  configureSessionControl({
    canWrite: (id, user) => id === world.b && user === world.alice,
    isPrincipalCurrent: (_, user) => user === world.alice,
    stopTurn: async (id) => {
      effects.push('stop:' + id);
      return { stopped: true, code: null };
    },
    isClosed: (id) => closedSessionsDb.isClosed(id),
    closeSession: (id, user) => closedSessionsDb.closeSession(id, user),
    reopenSession: (id) => closedSessionsDb.reopenSession(id),
    notifyChanged: (id) => effects.push((closedSessionsDb.isClosed(id) ? 'close:' : 'reopen:') + id),
  });
  const server = buildSessionControlMcp({
    userId: world.alice, principal: null, liveSessionId: () => world.a, originDenial: () => null,
  });
  return { server, effects };
}

function vendorFixture(t: TestContext, world: PeerWorld) {
  const original = process.env.NASSAJ_PROVIDER_SECRETS_KEY;
  t.after(() => {
    if (original === undefined) delete process.env.NASSAJ_PROVIDER_SECRETS_KEY;
    else process.env.NASSAJ_PROVIDER_SECRETS_KEY = original;
    _resetProviderSecretsServerKeyCache();
  });
  process.env.NASSAJ_PROVIDER_SECRETS_KEY = randomBytes(32).toString('base64');
  _resetProviderSecretsServerKeyCache();
  const key = randomUUID();
  setProviderKey(String(world.alice), 'kimi', key);
  const fetchOriginal = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (new Headers(init?.headers).get('x-api-key') !== key) return fetchOriginal(url, init);
    assert.equal(JSON.parse(String(init?.body)).messages[0].content, 'local fixture only');
    return Response.json({ content: [{ type: 'text', text: 'local vendor response' }] });
  });
  return buildVendorDelegateMcp(world.alice);
}

async function exerciseClaude(t: TestContext) {
  const world = await createPeerWorld(process.env.TMPDIR);
  const cwd = world.root + '/project';
  const results: string[] = [];
  const server = localModel(results);
  try {
    projectsDb.createProjectPath(cwd, 'Relay project', world.alice);
    resetPeerRelayForTests({ canReadSession: () => true });
    armCrossHarnessRelay({});
    const run = createPeerRunState({ activeMemberCount: 1, userId: world.alice, sessionId: world.a, permissionMode: 'default' });
    const relay = relayServerForNativeRun(run, { cwd, liveSessionId: () => world.a, servers: {} });
    assert.ok(relay);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const control = controlFixture(world);
    const stream = query({ prompt: 'Exercise local tools', options: {
      cwd, pathToClaudeCodeExecutable: process.env.NASSAJ_TEST_CLAUDE_BIN,
      env: { HOME: world.root, TMPDIR: world.root, PATH: process.env.PATH, ANTHROPIC_API_KEY: 'test',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + address.port, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
      allowedTools: [...relay.toolNames, SESSION_CONTROL_TOOL, vendorTool], settingSources: [], maxTurns: calls.length + 2,
      // Production passes the low-level MCP Server directly. SDK types only describe its McpServer wrapper.
      mcpServers: {
        ...relay.servers as unknown as Record<string, McpServerConfig>,
        [SESSION_CONTROL_SERVER_NAME]: control.server,
        'vendor-delegate': vendorFixture(t, world),
      },
    } });
    let discovered: string[] = [];
    for await (const message of stream) {
      if (message.type === 'system' && message.subtype === 'init') {
        discovered = message.tools.filter((tool) => tool.startsWith('mcp__'));
      }
      if (message.type === 'result') assert.equal(message.subtype, 'success');
    }
    assert.deepEqual(discovered.sort(), [...new Set(calls.map(([name]) => name))].sort());
    assert.deepEqual(control.effects, ['stop:sess-b', 'close:sess-b', 'reopen:sess-b']);
    return results;
  } finally {
    resetSessionControlForTests();
    server.close();
    armCrossHarnessRelay(null);
    await world.close();
  }
}
