/**
 * B-2038 stage 3 — acceptance in the owner's terms (owner 2026-12-17: «خليه مفعل افتراضيا»):
 *
 *   "Codex runs on the App Server unless I switch it off. With the switch on, a
 *    Codex conversation looks and costs the same as before; with it off, nothing
 *    changed. Only I can flip it, and every flip is recorded."
 *
 * Real router, real database, real queryCodex run path. Only the processes are
 * stand-ins: @openai/codex-sdk is mocked at the module boundary (it replays what
 * `codex exec` printed on 0.177.4) and the App Server child is the fake App Server
 * (it replays what `codex app-server` sent for the same turn).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, mock } from 'node:test';

import express from 'express';

import {
  APP_SERVER_TURN_STEPS, EXEC_TURN_EVENTS, createFakeRun, fakeSpawn, type FakeRun,
} from './codex-app-server.fixture-helper.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'b2038-accept-'));
const ORIGINAL = { ...process.env };
const home = path.join(sandbox, 'home');
const cwd = path.join(sandbox, 'project');
fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
fs.mkdirSync(cwd, { recursive: true });
fs.writeFileSync(path.join(home, '.claude', 'AGENTS.md'), '# AGENTS.md — neutral nassaj governance\n');
process.env.HOME = home;
process.env.DATABASE_PATH = path.join(sandbox, 'db.sqlite');

const realSetInterval = globalThis.setInterval;
globalThis.setInterval = function patched(this: unknown, ...args: unknown[]) {
  const timer = (realSetInterval as unknown as (...a: unknown[]) => NodeJS.Timeout)(...args);
  timer.unref();
  return timer;
} as unknown as typeof globalThis.setInterval;

type CtorOptions = { env?: Record<string, string | undefined>; config?: Record<string, unknown> };
const constructions: CtorOptions[] = [];
const threadOptions: Array<Record<string, unknown>> = [];
let sdkRuns = 0;

class FakeThread {
  private threadId: string | null;
  constructor(id: string | null) { this.threadId = id; }
  get id() { return this.threadId; }
  async runStreamed() {
    sdkRuns += 1;
    const id = crypto.randomUUID();
    this.threadId = id;
    async function* events() {
      yield { type: 'thread.started', thread_id: id };
      for (const event of EXEC_TURN_EVENTS) yield structuredClone(event);
    }
    return { events: events() };
  }
}
class FakeCodex {
  constructor(options: CtorOptions) { constructions.push(options); }
  startThread(options: Record<string, unknown>) { threadOptions.push(options); return new FakeThread(null); }
  resumeThread(id: string, options: Record<string, unknown>) { threadOptions.push(options); return new FakeThread(id); }
}
mock.module('@openai/codex-sdk', { namedExports: { Codex: FakeCodex } });

let fake: FakeRun;
const { setCodexRuntimeEvaluatorForTests } = await import('@/shared/codex-runtime-compat.js');
const { acquireCodexLaunchIdentity } = await import('@/shared/codex-executable.js');
const database = await import('@/modules/database/index.js');
// eslint-disable-next-line boundaries/no-unknown -- the real run path under test.
const { queryCodex } = await import('@/openai-codex.js');
const { codexAppServerRuntime } = await import('../codex-app-server-run.js');
const { serializeCodexConfigOverrides, codexThreadConfigLines } = await import('../codex-app-server-launch.js');
const { createCodexTransportRouter } = await import('../codex-transport.routes.js');
globalThis.setInterval = realSetInterval;

let server: Server;
let baseUrl = '';
let currentUser: { id: number; role: string } | null = null;
let owner: { id: number; role: string };
let member: { id: number; role: string };
const savedRuntime = { ...codexAppServerRuntime };

/** Release checks: `appServerTurn` is what the transport choice reads. */
const verdict = (appServerTurn?: string) => setCodexRuntimeEvaluatorForTests(async (identity: { version: string }) => ({
  compatible: true, version: identity.version, reason: null,
  checks: { flags: 'fixture', config: 'fixture', enforcement: 'fixture', ...(appServerTurn ? { appServerTurn } : {}) },
}));

before(async () => {
  fake = await createFakeRun('b2038-accept-fake');
  verdict('verified');
  Object.assign(process.env, { FAKE_CODEX_DIR: fake.dir, FAKE_CODEX_SCRIPT: fake.writeScript(APP_SERVER_TURN_STEPS) });
  Object.assign(codexAppServerRuntime, { spawn: fakeSpawn, exitGraceMs: 300, termGraceMs: 300 });
  await database.initializeDatabase();
  const make = (name: string, role: string) => {
    const created = database.userDb.createUser(name, 'hash', 'user') as { id: number };
    if (role !== 'user') database.userDb.setRole(created.id, role);
    return { id: created.id, role };
  };
  owner = make('b2038_owner', 'owner');
  member = make('b2038_member', 'user');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as unknown as { user: unknown }).user = currentUser; next(); });
  app.use('/api/providers/codex/transport', createCodexTransportRouter());
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server?.close();
  database.closeConnection();
  Object.assign(codexAppServerRuntime, savedRuntime);
  setCodexRuntimeEvaluatorForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in ORIGINAL)) delete process.env[key];
  Object.assign(process.env, ORIGINAL);
  fake.cleanup();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

async function call(method: 'GET' | 'PUT', user: { id: number; role: string }, body?: unknown) {
  currentUser = user;
  const response = await fetch(`${baseUrl}/api/providers/codex/transport`, {
    method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json().catch(() => ({})) as Record<string, unknown> };
}

const audit = () => database.getConnection()
  .prepare("SELECT user_id, metadata FROM audit_log WHERE action = 'codex_transport_changed' ORDER BY id")
  .all() as Array<{ user_id: number; metadata: string }>;

const UUIDISH = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
/**
 * What the user's chat receives, with ids and clocks blanked (they differ per run by design).
 * The one intended difference is dropped: an App Server turn is announced steerable (B-2038
 * stage 4), an exec turn is not; codex-steer.acceptance.test.ts covers that frame.
 */
function userView(sent: string[]) {
  return sent.filter(raw => !raw.includes('"type":"steer-turn-state"')).map(raw => JSON.parse(raw, (key, value) => {
    if (['id', 'uuid', 'timestamp', 'receivedAt', 'createdAt', 'startedAt', 'completedAt', 'durationMs'].includes(key)) return undefined;
    return typeof value === 'string' ? value.replace(UUIDISH, '<id>').replace(/codex-<id>-[\w-]+/gu, 'codex-<id>-<item>') : value;
  }));
}

/** B-2057 (3): the one-use launch permit, recording how many App Server children existed at each call. */
function recordingPermit(startsSince: () => number) {
  const calls: Array<[string, number]> = [];
  const note = (name: string) => () => { calls.push([name, startsSince()]); };
  const launchIdentity = acquireCodexLaunchIdentity();
  return { calls, handle: { launchIdentity, launchIdentityError: null, consume: note('consume'), markStarted: note('markStarted'), settle: note('settle'), notStarted: note('notStarted') } };
}

async function chat(prompt: string) {
  const sent: string[] = [];
  const ws = { userId: owner.id, isRunOutputRevoked: () => false, sendViewerFrames: () => {}, send: (m: unknown) => sent.push(typeof m === 'string' ? m : JSON.stringify(m)) };
  const traceBefore = fake.trace().length;
  const runsBefore = sdkRuns;
  await queryCodex(prompt, { cwd, permissionMode: 'default' }, ws);
  const started = fake.trace().slice(traceBefore).filter(row => row.event === 'started');
  return { sent, appServerStarts: started, sdkRuns: sdkRuns - runsBefore, ctor: constructions.at(-1)!, thread: threadOptions.at(-1)! };
}

describe('B-2038: the owner\'s Codex transport switch', () => {
  let appServerChat: Awaited<ReturnType<typeof chat>>;

  it('is on (App Server) by default for every signed-in user', async () => {
    assert.deepEqual((await call('GET', member)).json, { transport: 'app-server', default: 'app-server', isDefault: true });
  });

  it('with the switch on, the turn runs on the App Server, launched exactly as `codex exec` would be', async () => {
    appServerChat = await chat('hello');
    assert.equal(appServerChat.appServerStarts.length, 1, 'one App Server child');
    assert.equal(appServerChat.sdkRuns, 0, 'no codex exec');
    const argv = appServerChat.appServerStarts[0].argv as string[];
    const configLines = argv.flatMap((arg, index) => (arg === '--config' ? [argv[index + 1]] : []));
    assert.deepEqual(configLines, [...serializeCodexConfigOverrides(appServerChat.ctor.config),
      ...codexThreadConfigLines(appServerChat.thread as never)], 'the same config the SDK was built with');
    assert.match(String(appServerChat.appServerStarts[0].env.tag), /\S/u, 'the B-395 process tag');
    assert.ok(appServerChat.sent.some(frame => frame.includes('"kind":"complete"')), 'the turn completed');
  });

  it('consumes the one-use launch permit before the App Server child is spawned (B-2057)', async () => {
    const traceBefore = fake.trace().length;
    const startsSince = () => fake.trace().slice(traceBefore).filter(row => row.event === 'started').length;
    const permit = recordingPermit(startsSince);
    const sent: string[] = [];
    const ws = { userId: owner.id, isRunOutputRevoked: () => false, sendViewerFrames: () => {}, send: (m: unknown) => sent.push(typeof m === 'string' ? m : JSON.stringify(m)) };
    await queryCodex('hello', { cwd, permissionMode: 'default', permissionExecution: permit.handle }, ws);
    assert.equal(startsSince(), 1, `one App Server child; sent=${sent.join('\n').slice(0, 600)}`);
    const consumed = permit.calls.filter(([name]) => name === 'consume');
    assert.deepEqual(consumed, [['consume', 0]], 'consumed exactly once, while no child existed yet');
    assert.ok(!permit.calls.some(([name]) => name === 'notStarted'), 'the launch was not reported as not started');
  });

  it('only the owner can flip it; a bad body is refused; the flip is audited', async () => {
    assert.equal((await call('PUT', member, { transport: 'sdk' })).status, 403);
    assert.equal((await call('PUT', owner, { transport: 'exec' })).status, 400);
    assert.equal((await call('PUT', owner, { transport: 'sdk', extra: 1 })).status, 400);
    assert.equal(audit().length, 0);
    const put = await call('PUT', owner, { transport: 'sdk' });
    assert.deepEqual([put.status, put.json], [200, { transport: 'sdk', default: 'app-server', isDefault: false }]);
    assert.deepEqual(audit().map(row => [row.user_id, JSON.parse(row.metadata)]), [[owner.id, { from: 'app-server', to: 'sdk' }]]);
    assert.equal((await call('GET', member)).json.transport, 'sdk');
  });

  it('with it off nothing changed (codex exec), and the user sees the same conversation and cost', async () => {
    const sdkChat = await chat('hello');
    assert.equal(sdkChat.appServerStarts.length, 0, 'no App Server child');
    assert.equal(sdkChat.sdkRuns, 1);
    assert.deepEqual(userView(appServerChat.sent), userView(sdkChat.sent));
    assert.ok(userView(sdkChat.sent).some(frame => frame.kind === 'status' && frame.text === 'token_budget'), 'cost frames compared too');
  });

  it('a Codex release whose own schema lacks the App Server methods runs on the SDK', async () => {
    assert.equal((await call('PUT', owner, { transport: 'app-server' })).status, 200);
    verdict(undefined);
    const unverified = await chat('hello');
    verdict('verified');
    assert.deepEqual([unverified.appServerStarts.length, unverified.sdkRuns], [0, 1]);
  });
});
