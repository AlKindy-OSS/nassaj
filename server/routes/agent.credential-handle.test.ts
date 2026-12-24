/**
 * ADR-273 P1-L2 at POST /api/agent: the admitted credential handle reaches the
 * launcher (no re-resolve), and the run is re-admitted once at its start point
 * (after the clone and model lookups) against that same handle. The gate is a
 * recording stub; its decisions have their own suite
 * (services/isolation/multi-credentials.entry-handle.acceptance.test.ts).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

import express from 'express';

import { CREDENTIAL_HANDLE } from '@/services/isolation/credential-handle-key.js';

type Options = Record<PropertyKey, unknown>;
const launched: Options[] = [];
const admissions: Array<{ admitted?: unknown; requestedCredentialId?: unknown }> = [];
const ENTRY = Object.freeze({ credentialId: 'p9-claude', actorId: 1, grantedBy: 9 });
let atDequeue: (admitted: unknown) => unknown = (admitted) => admitted;

type Writer = { noteTurnCredential?: (sessionId: string, report: object) => void, send: (frame: object) => void };
let report: object | null = null;
const record = async (_message: string, options: Options, writer: Writer) => {
  launched.push(options);
  if (report) writer.noteTurnCredential?.('s-1', report);
  writer.send({ kind: 'complete', provider: 'claude', sessionId: 's-1', success: true });
};
mock.module('@/claude-sdk.js', {
  namedExports: { queryClaudeSDK: record, abortClaudeSDKSession: async () => false, isClaudeSDKSessionActive: () => false },
});
mock.module('@/openai-codex.js', { namedExports: { queryCodex: record } });
mock.module('@/opencode-cli.js', { namedExports: { spawnOpenCode: async () => {} } });
mock.module('@/services/isolation/credential-gate.js', {
  namedExports: {
    admitCredentialTurn: (input: { admitted?: unknown }) => {
      admissions.push(input);
      return input.admitted ? atDequeue(input.admitted) : ENTRY;
    },
    credentialNotLinkedPayload: (error: { code?: string; details?: object }) =>
      (error?.code === 'CREDENTIAL_NOT_LINKED' ? { ...error.details } : null),
  },
});

const {
  apiKeysDb, closeConnection, getConnection, initializeDatabase, projectsDb, userDb,
} = await import('@/modules/database/index.js');
const { currentApiKeyFence } = await import('@/modules/database/repositories/api-key-fence.fixture.js');
const { writeDisabledRecordOn } = await import('@/modules/database/repositories/sso-oidc-config.js');
const { setExternalApiEnabled } = await import('@/services/external-api-config.js');
const { default: agentRouter } = await import('./agent.js');

let server: Server;
let baseUrl = '';
let projectPath = '';
let apiKey = '';
let workspacesRoot = '';
const previousRoot = process.env.WORKSPACES_ROOT;

before(async () => {
  const root = fs.mkdtempSync('/var/tmp/adr273-l2-agent-');
  workspacesRoot = root;
  process.env.WORKSPACES_ROOT = root;
  closeConnection();
  await initializeDatabase();
  writeDisabledRecordOn(getConnection(), 'owner', Date.now());
  setExternalApiEnabled(true);
  const owner = userDb.createUser('l2-owner', 'hash', 'admin');
  apiKey = apiKeysDb.createApiKey(owner.id, 'owner', currentApiKeyFence(owner.id)).apiKey;
  projectPath = fs.mkdtempSync(path.join(root, 'proj-'));
  projectsDb.createProjectPath(projectPath, 'L2', owner.id);
  const app = express();
  app.use(express.json());
  app.locals.authorizeProviderExecution = () => ({
    kind: 'authorized',
    execution: {
      mode: 'enforce', effectivePolicy: { profileId: 'full_delegation' }, consume: () => undefined,
      markStarted: () => undefined, attachChildIdentity: () => undefined, settle: () => undefined,
      notStarted: () => undefined,
    },
  });
  app.use('/api/agent', agentRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeConnection();
  if (previousRoot === undefined) delete process.env.WORKSPACES_ROOT;
  else process.env.WORKSPACES_ROOT = previousRoot;
  fs.rmSync(workspacesRoot, { recursive: true, force: true });
});

beforeEach(() => {
  launched.length = 0;
  admissions.length = 0;
  atDequeue = (admitted) => admitted;
});

async function run(provider = 'claude', extra: Record<string, unknown> = {}) {
  const response = await fetch(`${baseUrl}/api/agent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ projectPath, message: 'hi', provider, stream: false, cleanup: false, model: 'm', ...extra }),
  });
  return { status: response.status, body: await response.json() as { code?: string; credential?: { reason?: string } } };
}

describe('POST /api/agent carries the admitted credential (ADR-273 P1-L2)', () => {
  it('P3: body credentialId is the request with the flag on only', async () => {
    await run('claude', { credentialId: 'p9-claude' });
    process.env.NASSAJ_MULTI_CREDENTIALS = '1';
    try { await run('claude', { credentialId: 'p9-claude' }); } finally { delete process.env.NASSAJ_MULTI_CREDENTIALS; }
    assert.deepEqual(admissions.map((input) => input.requestedCredentialId ?? null), [null, null, 'p9-claude', 'p9-claude']);
  });

  it('P3: a run on another credential than its chat\'s is a 409 naming the pin', async () => {
    atDequeue = () => {
      throw Object.assign(new Error('pinned to another credential'), {
        code: 'CREDENTIAL_PIN_MISMATCH', details: { code: 'CREDENTIAL_PIN_MISMATCH', provider: 'claude' },
      });
    };
    const { status, body } = await run();
    assert.deepEqual([status, body.code, launched.length], [409, 'CREDENTIAL_PIN_MISMATCH', 0]);
  });

  it('the answer says what the run used and why it left the chat\'s credential, as JSON and as a stream', async () => {
    report = { pinnedCredentialId: 'p9-claude', ranOnCredentialId: 'p1-claude', selectionLost: { reason: 'grant_unavailable' } };
    try {
      const { body } = await run() as { body: Record<string, unknown> };
      const { pinnedCredentialId, ranOnCredentialId, selectionLost } = body;
      assert.deepEqual({ pinnedCredentialId, ranOnCredentialId, selectionLost }, report);
      const stream = await fetch(`${baseUrl}/api/agent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({ projectPath, message: 'hi', provider: 'claude', stream: true, cleanup: false, model: 'm' }),
      });
      const frames = (await stream.text()).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
      const final = frames.find((frame) => frame.kind === 'complete');
      assert.deepEqual([final.ranOnCredentialId, final.selectionLost], ['p1-claude', { reason: 'grant_unavailable' }]);
    } finally { report = null; }
    assert.equal('ranOnCredentialId' in (await run()).body, false, 'nothing is added when the harness reported nothing');
  });

  it('the launcher receives the entry handle, re-admitted once at the start point', async () => {
    await run();
    assert.equal(launched.length, 1);
    assert.equal(launched[0][CREDENTIAL_HANDLE], ENTRY, 'the entry handle is the spawn handle');
    assert.equal(admissions.length, 2);
    assert.equal(admissions[1].admitted, ENTRY);
  });

  it('revoked before the start point: 409 with the loss-rule refusal, nothing launched', async () => {
    atDequeue = () => {
      throw Object.assign(new Error('The claude share you chose is no longer available.'), {
        code: 'CREDENTIAL_NOT_LINKED', details: { code: 'CREDENTIAL_NOT_LINKED', reason: 'selected_grant_unavailable' },
      });
    };
    const res = await run();
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'CREDENTIAL_NOT_LINKED');
    assert.equal(res.body.credential?.reason, 'selected_grant_unavailable');
    assert.equal(launched.length, 0);
  });

  it('revoked before the start point, own linked: the launcher gets the own handle, never another', async () => {
    const own = Object.freeze({ credentialId: 'p1-claude', actorId: 1, grantedBy: null });
    atDequeue = () => own;
    await run();
    assert.equal(launched.length, 1);
    assert.equal(launched[0][CREDENTIAL_HANDLE], own);
  });
});
