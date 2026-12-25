/**
 * T-2255 S7b1 (ADR-276 D8, A7/A7b): in the desktop edition POST /api/agent counts as running work
 * from its first step, for every harness, and starts nothing once the gate closed for an update.
 * Other editions take no lease, as before. The harnesses are recorders that the test finishes.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, afterEach, before, beforeEach, it, mock } from 'node:test';

import express from 'express';

const launched: string[] = [];
let finishRun: () => void = () => {};
const harness = (name: string) => () => {
  launched.push(name);
  return new Promise<void>((resolve) => { finishRun = resolve; });
};
mock.module('@/claude-sdk.js', {
  namedExports: {
    queryClaudeSDK: harness('claude'), abortClaudeSDKSession: async () => false, isClaudeSDKSessionActive: () => false,
  },
});
mock.module('@/openai-codex.js', { namedExports: { queryCodex: harness('codex') } });
mock.module('@/opencode-cli.js', { namedExports: { spawnOpenCode: harness('opencode') } });
mock.module('@/services/isolation/credential-gate.js', {
  namedExports: { admitCredentialTurn: () => ({ principalId: 1, grantedBy: null }), credentialNotLinkedPayload: () => null },
});

const { apiKeysDb, closeConnection, getConnection, initializeDatabase, projectsDb, userDb } = await import('@/modules/database/index.js');
const { currentApiKeyFence } = await import('@/modules/database/repositories/api-key-fence.fixture.js');
const { writeDisabledRecordOn } = await import('@/modules/database/repositories/sso-oidc-config.js');
const { activateDesktopProfile } = await import('@/platform/desktop-profile.js');
const { closeDesktopGateIfIdle, createDesktopUpdateGate, readDesktopActivity } = await import('@/platform/desktop-update-gate.js');
const { setExternalApiEnabled } = await import('@/services/external-api-config.js');
const { setApplicationWriterGateForTests } = await import('@/services/update-writer-lease.js');
const { default: agentRouter } = await import('./agent.js');

const NO_SESSIONS = { terminalKinds: [], countSessions: () => 0 };
const isBusy = () => readDesktopActivity(NO_SESSIONS).busy;
const execution = {
  mode: 'enforce', effectivePolicy: { profileId: 'full_delegation' }, consume: () => undefined,
  markStarted: () => undefined, attachChildIdentity: () => undefined, settle: () => undefined, notStarted: () => undefined,
};
/** What the gate said while the run was still being prepared, before any harness started. */
const whilePreparing: boolean[] = [];
const previousRoot = process.env.WORKSPACES_ROOT;
process.env.NODE_ENV = 'test'; // For the injected gate.
let server: Server;
let baseUrl = '';
let apiKey = '';
let projectPath = '';

before(async () => {
  const root = fs.mkdtempSync('/var/tmp/adr276-agent-');
  process.env.WORKSPACES_ROOT = root;
  closeConnection();
  await initializeDatabase();
  writeDisabledRecordOn(getConnection(), 'owner', Date.now());
  setExternalApiEnabled(true);
  const owner = userDb.createUser('desktop-owner', 'hash', 'admin');
  apiKey = apiKeysDb.createApiKey(owner.id, 'desktop', currentApiKeyFence(owner.id)).apiKey;
  projectPath = fs.mkdtempSync(path.join(root, 'proj-'));
  projectsDb.createProjectPath(projectPath, 'Desktop', owner.id);
  setApplicationWriterGateForTests(createDesktopUpdateGate({ projectPath: root }));
  const app = express();
  app.use(express.json());
  app.locals.authorizeProviderExecution = () => {
    whilePreparing.push(isBusy());
    return { kind: 'authorized', execution };
  };
  app.use('/api/agent', agentRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeConnection();
  fs.rmSync(process.env.WORKSPACES_ROOT ?? '', { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.WORKSPACES_ROOT;
  else process.env.WORKSPACES_ROOT = previousRoot;
});

beforeEach(() => { launched.length = 0; whilePreparing.length = 0; });
afterEach(() => finishRun()); // So a failed assertion never leaves a run behind.

const run = (provider: string, signal: AbortSignal = AbortSignal.timeout(10_000)) => fetch(`${baseUrl}/api/agent`, {
  method: 'POST', signal, headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
  body: JSON.stringify({ projectPath, message: 'hi', provider, stream: false, cleanup: false }),
});

async function until(condition: () => boolean, what: string) {
  for (const deadline = Date.now() + 10_000; !condition();) {
    assert.ok(Date.now() < deadline, what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

it('an ordinary server takes no lease for an agent run', async () => {
  const response = run('claude');
  await until(() => launched.length === 1, 'the harness started');
  assert.deepEqual([whilePreparing, isBusy()], [[false], false]);
  finishRun();
  assert.equal((await response).status, 200);
});

for (const provider of ['claude', 'codex', 'opencode']) {
  it(`a desktop agent run of ${provider} is work from its preparation to its end`, async () => {
    activateDesktopProfile({ dataLock: {} });
    const response = run(provider);
    await until(() => launched.length === 1, 'the harness started');
    assert.deepEqual([launched, whilePreparing, isBusy()], [[provider], [true], true]);
    finishRun();
    assert.equal((await response).status, 200);
    await until(() => !isBusy(), 'the lease was released');
  });
}

it('a run whose client left still counts until its harness ends', async () => {
  const leave = new AbortController();
  const response = run('codex', leave.signal);
  await until(() => launched.length === 1, 'the harness started');
  leave.abort();
  await assert.rejects(response);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(isBusy(), true);
  finishRun();
  await until(() => !isBusy(), 'the lease was released');
});

it('after the gate closed nothing starts and the caller is told so', async () => {
  assert.equal(closeDesktopGateIfIdle(NO_SESSIONS), true);
  const response = await run('claude');
  assert.equal(response.status, 409);
  const { code, notStarted } = await response.json() as { code: string; notStarted: boolean };
  assert.deepEqual({ code, notStarted, launched, whilePreparing },
    { code: 'update_maintenance_active', notStarted: true, launched: [], whilePreparing: [] });
});
