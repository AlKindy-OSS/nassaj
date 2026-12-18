import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import express from 'express';

const root = await mkdtemp(path.join(os.tmpdir(), 'cost-usage-'));
Object.assign(process.env, {
  HOME: root, CLAUDE_CONFIG_DIR: path.join(root, '.claude'), DATABASE_PATH: path.join(root, 'test.db'),
  CODEX_HOME: path.join(root, '.codex'), NASSAJ_HARNESS_DATA_HOME: root, WORKSPACES_ROOT: root,
});
const id = '11111111-2222-7333-8444-555555555555';
const dir = path.join(root, '.codex', 'sessions', '2026', '10', '16');
const file = path.join(dir, 'rollout-2026-10-16T10-24-37-' + id + '.jsonl');
await mkdir(dir, { recursive: true });

const accessUrl = new URL('../../modules/providers/services/session-access.js', import.meta.url).href;
mock.module(accessUrl, {
  namedExports: { ...await import(accessUrl + '?cost'), isSessionAccessibleByUser: (
    sessionId: string, project: string, user: number, mode: string,
  ) => sessionId === id && project === root && user === 42 && mode === 'read' },
});
let rpcCompletedAt = 0;
let compactRecords: (at: number) => object[] = () => [];
mock.module(new URL('../../services/codex-app-server.js', import.meta.url).href, {
  namedExports: {
    callCodexAppServer: async () => { throw new Error('unexpected RPC'); },
    startCodexCompaction: async () => {
      for (const record of compactRecords(Date.now())) await appendFile(file, JSON.stringify(record) + '\n');
      await new Promise(resolve => setTimeout(resolve, 5));
      rpcCompletedAt = Date.now();
      return { status: 'completed', alreadyRunning: false };
    },
  },
});
const { default: commands } = await import('../commands.js');
const { projectsDb, sessionsDb } = await import('../../modules/database/index.js');
const { providerModelsService } = await import('../../modules/providers/services/provider-models.service.js');
mock.method(providerModelsService, 'getProviderModels', async () => ({ models: { DEFAULT: 'fallback' } }));
mock.method(providerModelsService, 'getCurrentActiveModel', async () => ({ model: 'fixture' }));
mock.method(projectsDb, 'getProjectPath', () => ({ project_id: 'test', project_path: root }));
mock.method(projectsDb, 'getProjectPathById', () => root);
mock.method(sessionsDb, 'getSessionById', () => ({
  session_id: id, provider: 'codex', project_path: root, jsonl_path: file,
}));

const app = express();
app.use(express.json(), (req, _res, next) => {
  Object.assign(req, { user: { id: Number(req.headers['x-test-user']) } });
  next();
});
app.use('/api/commands', commands);
const server = app.listen(0, '127.0.0.1');
await new Promise<void>(resolve => server.once('listening', resolve));
after(async () => {
  server.close();
  mock.restoreAll();
  await rm(root, { recursive: true, force: true });
});

async function runCost(info: object, user = 42, sessionId = id) {
  const records = [
    { type: 'session_meta', payload: { id, session_id: id, cwd: root } },
    { type: 'turn_context', payload: { model: 'fixture' } },
    { type: 'event_msg', payload: { type: 'token_count', info } },
  ];
  await writeFile(file, records.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  return executeCommand('/cost', user, sessionId);
}

async function executeCommand(commandName: string, user = 42, sessionId = id) {
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const response = await fetch('http://127.0.0.1:' + address.port + '/api/commands/execute', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': String(user) },
    body: JSON.stringify({ commandName, context: {
      provider: 'codex', sessionId, userId: 42, tokenUsage: { used: 9999, cumulativeUsed: 9999 },
    } }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { data: Record<string, unknown> }).data;
}

const last = { input_tokens: 5, output_tokens: 2, total_tokens: 7 };
const both = { last_token_usage: last, total_token_usage: { input_tokens: 20, output_tokens: 3, total_tokens: 23 } };

test('Codex cost uses native session and request counts separately and ignores caller estimates', async () => {
  const result = await runCost(both);
  assert.deepEqual(result.sessionUsage, { input: 20, output: 3, total: 23 });
  assert.deepEqual(result.lastRequestUsage, { input: 5, output: 2, total: 7 });
  assert.equal(result.model, 'fixture');
});
test('a last request alone cannot become a session sum', async () => {
  const result = await runCost({ last_token_usage: last });
  assert.equal(result.sessionUsage, null);
  assert.deepEqual(result.lastRequestUsage, { input: 5, output: 2, total: 7 });
});
test('absent readings stay unknown and partial readings retain explicit zeroes', async () => {
  const result = await runCost({});
  assert.equal(result.sessionUsage, null);
  assert.equal(result.lastRequestUsage, null);
  const partial = await runCost({ total_token_usage: { input_tokens: 0, output_tokens: -1 } });
  assert.deepEqual(partial.sessionUsage, { input: 0, output: null, total: null });
  const zero = await runCost({ total_token_usage: { input_tokens: 0, output_tokens: 0 } });
  assert.deepEqual(zero.sessionUsage, { input: 0, output: 0, total: 0 });
});
test('unreadable or unrelated ids disclose no counts despite spoofed caller context', async () => {
  for (const data of [await runCost(both, 43), await runCost(both, 42, 'other')]) {
    assert.equal(data.sessionUsage, null);
    assert.equal(data.lastRequestUsage, null);
  }
});
test('a native request total remains a measurement without breakdown or context window', async () => {
  const result = await runCost({ last_token_usage: { total_tokens: 17 } });
  assert.deepEqual(result.lastRequestUsage, { input: null, output: null, total: 17 });
  assert.equal(result.sessionUsage, null);
  assert.equal(result.tokenUsage, undefined);
});
test('a session owned by another provider cannot supply Codex counters', async (t) => {
  t.mock.method(sessionsDb, 'getSessionById', () => ({
    session_id: id, provider: 'claude', project_path: root, jsonl_path: file,
  }));
  const data = await runCost(both);
  assert.equal(data.lastRequestUsage, null);
  assert.equal(data.sessionUsage, null);
});

const boundary = (at: number) => ({ type: 'compacted', timestamp: new Date(at).toISOString() });
const count = (at: number, total: number) => ({
  type: 'event_msg', timestamp: new Date(at).toISOString(),
  payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: total }, model_context_window: 258400 } },
});

test('Codex /compact refreshes the same session from the native count following the boundary', async () => {
  await runCost(both);
  compactRecords = at => [count(at, 232555), boundary(at), count(at + 15, 42485), count(at - 1, 232555)];
  const data = await executeCommand('/compact');
  assert.equal(data.status, 'completed');
  const usage = data.tokenUsage as {used: number; total: number; contextSnapshot: { sessionId: string; modelId: string }};
  assert.equal(usage?.used, 42485);
  assert.equal(usage.total, 258400);
  assert.equal(usage.contextSnapshot.sessionId, id);
  assert.equal(usage.contextSnapshot.modelId, 'fixture');
});

test('Codex /compact keeps success but withholds unproven or unauthorized counts', async () => {
  for (const records of [
    (at: number) => [count(at, 232555)],
    (at: number) => [boundary(at - 60000), count(at, 232555)],
    (at: number) => [boundary(at), count(at - 1, 232555)],
    (at: number) => [boundary(at)],
    (at: number) => [boundary(at), { type: 'turn_context', payload: {} }, count(at + 1, 42300)],
  ]) {
    await runCost(both);
    compactRecords = records;
    const data = await executeCommand('/compact');
    assert.equal(data.status, 'completed');
    assert.equal(data.tokenUsage, null);
    assert.ok(Date.parse(String(data.compactionCompletedAt)) >= rpcCompletedAt);
    assert.equal(data.compactionStartedAt, undefined);
  }
  compactRecords = at => [boundary(at), count(at + 1, 42485)];
  assert.equal((await executeCommand('/compact', 43)).tokenUsage, null);
});

test('Codex /compact finds a large replacement history behind the new turn context', async () => {
  for (const size of [456887, 1200000]) {
    await runCost(both);
    compactRecords = at => [
      count(at, 232555),
      { ...boundary(at), payload: { replacement_history: ['x'.repeat(size)] } },
      { type: 'world_state', payload: { data: 'x'.repeat(50643) } },
      { type: 'turn_context', payload: { model: 'fixture' } },
      { type: 'thread_settings_applied' },
      count(at + 15, 42485),
    ];
    const data = await executeCommand('/compact');
    assert.equal((data.tokenUsage as { used: number })?.used, 42485);
  }
});
