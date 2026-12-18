/**
 * ADR-258 C4 (T-2231): the REST surfaces refuse a harness the owner turned off
 * before any clone, writer, registration, diff read or launcher:
 *
 *   - `POST /api/agent` answers 409 `harness_disabled` (A9), 503
 *     `harness_availability_unavailable` when the setting is unreadable, and
 *     runs the node default when no provider is named (A10);
 *   - `POST /api/git/generate-commit-message` answers the same (A11).
 *
 * The REAL routers run against the case-local database; only the launchers are
 * module-mocked, as recorders, so "nothing was spawned" is observed.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';

import express from 'express';

import {
  HARNESS_AVAILABILITY_KEY,
  OWNER_TOGGLEABLE_HARNESS_IDS,
} from '../../shared/harness-availability.contract.js';

const launched: string[] = [];
const recorder = (name: string) => async () => { launched.push(name); };

mock.module('@/claude-sdk.js', {
  namedExports: {
    queryClaudeSDK: recorder('claude'),
    abortClaudeSDKSession: async () => false,
    isClaudeSDKSessionActive: () => false,
  },
});
mock.module('@/cursor-cli.js', { namedExports: { spawnCursor: recorder('cursor') } });
mock.module('@/openai-codex.js', { namedExports: { queryCodex: recorder('codex') } });
mock.module('@/opencode-cli.js', { namedExports: { spawnOpenCode: recorder('opencode') } });

const {
  apiKeysDb, closeConnection, getConnection, initializeDatabase, projectsDb, userDb,
} = await import('@/modules/database/index.js');
const { currentApiKeyFence } = await import('@/modules/database/repositories/api-key-fence.fixture.js');
const { setExternalApiEnabled } = await import('@/services/external-api-config.js');
const { default: agentRouter } = await import('./agent.js');
const { default: gitRouter } = await import('./git.js');

let server: Server;
let baseUrl = '';
let apiKey = '';
let projectPath = '';
let projectId = '';

type RestResponse = { status: number; body: Record<string, any> };

async function request(routePath: string, body: unknown, headers: Record<string, string> = {}): Promise<RestResponse> {
  const response = await fetch(`${baseUrl}${routePath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
}

function storeAvailability(value: string | null): void {
  const db = getConnection();
  if (value === null) db.prepare('DELETE FROM app_config WHERE key = ?').run(HARNESS_AVAILABILITY_KEY);
  else db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(HARNESS_AVAILABILITY_KEY, value);
}

const turnedOff = (harnessId: string) => JSON.stringify({
  disabled: [harnessId], defaultHarness: OWNER_TOGGLEABLE_HARNESS_IDS.find(id => id !== harnessId) ?? null, revision: 1,
});

function assertRefused(response: RestResponse, status: number, code: string, label: string): void {
  assert.equal(response.status, status, `${label}: ${JSON.stringify(response.body)}`);
  assert.equal(response.body.code, code, label);
  assert.equal(response.body.notStarted, true, label);
  assert.deepEqual(launched, [], `${label}: no launcher is called`);
}

before(async () => {
  closeConnection();
  await initializeDatabase();
  const owner = userDb.createUser('availability-rest-owner', 'hash', 'owner');
  apiKey = apiKeysDb.createApiKey(owner.id, 'availability-rest', currentApiKeyFence(owner.id)).apiKey;
  projectPath = path.join(os.homedir(), 'availability-rest-project');
  await fs.mkdir(projectPath, { recursive: true });
  projectId = projectsDb.createProjectPath(projectPath, null, owner.id).project.project_id;
  setExternalApiEnabled(true);

  const app = express();
  app.use(express.json());
  const session: express.RequestHandler = (req, _res, next) => {
    (req as express.Request & { user?: unknown }).user = { id: owner.id, role: 'owner' };
    (req as unknown as { assertCurrentIdentity: () => boolean }).assertCurrentIdentity = () => true;
    next();
  };
  app.use('/api/git', session, gitRouter);
  app.use('/api/agent', agentRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => { launched.length = 0; });
afterEach(() => {
  storeAvailability(null);
  delete process.env.NASSAJ_OPENCODE_CARRIER;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeConnection();
  await fs.rm(projectPath, { recursive: true, force: true });
});

describe('POST /api/agent', () => {
  const agent = (provider?: unknown) => request('/api/agent', {
    projectPath: process.cwd(), message: 'hello', stream: false, ...(provider === undefined ? {} : { provider }),
  }, { 'x-api-key': apiKey });

  for (const harnessId of OWNER_TOGGLEABLE_HARNESS_IDS) {
    it(`A9: names ${harnessId} after it was turned off → 409 harness_disabled before anything starts`, async () => {
      storeAvailability(turnedOff(harnessId));
      assertRefused(await agent(harnessId), 409, 'harness_disabled', harnessId);
    });
  }

  it('B1: a GLM run rides the OpenCode carrier and is refused when opencode is off', async () => {
    process.env.NASSAJ_OPENCODE_CARRIER = '1';
    storeAvailability(turnedOff('opencode'));
    assertRefused(await agent('glm'), 409, 'harness_disabled', 'glm');
  });

  it('B2: an unreadable setting answers 503, named provider or not', async () => {
    storeAvailability('{corrupt');
    assertRefused(await agent(OWNER_TOGGLEABLE_HARNESS_IDS[0]), 503, 'harness_availability_unavailable', 'named');
    assertRefused(await agent(), 503, 'harness_availability_unavailable', 'unnamed');
  });

  it('A10: no provider runs the node default, not a fixed harness', async () => {
    for (const harnessId of ['codex', 'opencode', 'claude']) {
      launched.length = 0;
      storeAvailability(JSON.stringify({ disabled: [], defaultHarness: harnessId, revision: 1 }));
      const response = await agent();
      const reached = launched[0] ?? response.body.credential?.provider;
      assert.equal(reached, harnessId, `${harnessId}: ${response.status} ${JSON.stringify(response.body)}`);
    }
  });
});

describe('POST /api/git/generate-commit-message', () => {
  const generate = (provider?: unknown) => request('/api/git/generate-commit-message', {
    project: projectId, files: ['a.txt'], ...(provider === undefined ? {} : { provider }),
  });

  for (const harnessId of OWNER_TOGGLEABLE_HARNESS_IDS) {
    it(`A11: names ${harnessId} after it was turned off → 409 harness_disabled`, async () => {
      storeAvailability(turnedOff(harnessId));
      assertRefused(await generate(harnessId), 409, 'harness_disabled', harnessId);
    });
  }

  it('A11: no provider and no enabled harness that writes commit messages → 409 harness_disabled', async () => {
    storeAvailability(turnedOff('claude'));
    assertRefused(await generate(), 409, 'harness_disabled', 'unnamed');
  });
});
