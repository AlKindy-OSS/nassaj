/**
 * B-2038 stage 4 — Codex mid-turn steer, acceptance in the owner's terms:
 *
 *   "In a Codex chat, a message sent while Codex is working reaches it in the
 *    same turn and shows 'delivered'. If the connection drops it shows
 *    'unconfirmed' and is not sent twice. If Codex refuses it (the turn ended or
 *    moved on), it shows 'not delivered' (rejected), as a Claude steer does."
 *
 * Real queryCodex run path, real steer admission (handleSessionSteer), real
 * database. Only the processes are stand-ins: the App Server child is the fake
 * App Server (frames of codex-cli 0.177.4), and @openai/codex-sdk is mocked so a
 * fallback to `codex exec` would be visible (it must never happen here).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, mock } from 'node:test';

import { createFakeRun, fakeSpawn, waitUntil, type FakeRun } from './codex-app-server.fixture-helper.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'b2038-steer-accept-'));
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

let sdkRuns = 0;
class FakeThread {
  get id() { return null; }
  async runStreamed() {
    sdkRuns += 1;
    async function* events() { yield { type: 'turn.failed', error: { message: 'the SDK must not run in this test' } }; }
    return { events: events() };
  }
}
class FakeCodex {
  startThread() { return new FakeThread(); }
  resumeThread() { return new FakeThread(); }
}
mock.module('@openai/codex-sdk', { namedExports: { Codex: FakeCodex } });

const { setCodexRuntimeEvaluatorForTests } = await import('@/shared/codex-runtime-compat.js');
const database = await import('@/modules/database/index.js');
const { setCodexRunPolicyForTests } = await import('../codex-run-policy.js');
// eslint-disable-next-line boundaries/no-unknown -- the real run path under test.
const { queryCodex } = await import('@/openai-codex.js');
const { codexAppServerRuntime } = await import('../codex-app-server-run.js');
const { handleSessionSteer } = await import('@/modules/session-steer/index.js');
globalThis.setInterval = realSetInterval;

let fake: FakeRun;
let starter: { id: number };
let member: { id: number };
const savedRuntime = { ...codexAppServerRuntime };

const turnFrame = (method: string, item: Record<string, unknown>) => ({
  notify: { method, params: { threadId: '{{threadId}}', turnId: '{{turnId}}', item } },
});
const ANSWER = [
  turnFrame('item/started', { type: 'agentMessage', id: 'msg_1', text: 'READ_YOUR_NOTE', phase: null }),
  turnFrame('item/completed', { type: 'agentMessage', id: 'msg_1', text: 'READ_YOUR_NOTE', phase: null }),
];

before(async () => {
  // The stand-in cannot prove the permission hook (ADR-275 S6); codex-claude-rules.real-cli.test.ts does.
  setCodexRunPolicyForTests(async () => null);
  fake = await createFakeRun('b2038-steer-fake');
  setCodexRuntimeEvaluatorForTests(async (identity: { version: string }) => ({
    compatible: true, version: identity.version, reason: null,
    checks: { flags: 'fixture', config: 'fixture', enforcement: 'fixture', appServerTurn: 'verified' },
  }));
  process.env.FAKE_CODEX_DIR = fake.dir;
  Object.assign(codexAppServerRuntime, { spawn: fakeSpawn, exitGraceMs: 300, termGraceMs: 300, interruptGraceMs: 300 });
  await database.initializeDatabase();
  starter = database.userDb.createUser('b2038_starter', 'hash', 'user') as { id: number };
  member = database.userDb.createUser('b2038_member', 'hash', 'user') as { id: number };
});

after(() => {
  database.closeConnection();
  Object.assign(codexAppServerRuntime, savedRuntime);
  setCodexRuntimeEvaluatorForTests(null);
  setCodexRunPolicyForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in ORIGINAL)) delete process.env[key];
  Object.assign(process.env, ORIGINAL);
  fake.cleanup();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

type Frame = Record<string, any>;

/** Starts a Codex chat whose turn holds until released; returns its frames and the run promise. */
async function startHeldChat(steps: unknown[]) {
  fs.rmSync(path.join(fake.dir, 'release'), { force: true });
  process.env.FAKE_CODEX_SCRIPT = fake.writeScript(steps);
  const frames: Frame[] = [];
  const ws = { userId: starter.id, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
    send: (m: unknown) => frames.push(typeof m === 'string' ? JSON.parse(m) : structuredClone(m)) };
  const traceBefore = fake.trace().length;
  const done = queryCodex('please refactor the parser', { cwd, permissionMode: 'default' }, ws);
  await waitUntil(() => fake.trace().slice(traceBefore).some(row => row.event === 'held'), 'the turn to be working');
  await waitUntil(() => frames.some(frame => frame.type === 'steer-turn-state' && frame.steerable), 'the steerable turn');
  const turnState = frames.find(frame => frame.type === 'steer-turn-state' && frame.steerable)!;
  return { frames, done, turnState, trace: () => fake.trace().slice(traceBefore) };
}

/** The member sends a note to the running turn through the real admission path. */
function sendNote(turnState: Frame, clientMsgId: string, text: string) {
  return handleSessionSteer({ type: 'session-steer', sessionId: turnState.sessionId, turnId: turnState.turnId, clientMsgId, text }, {
    senderUserId: member.id,
    isWritable: () => true,
    getSessionProvider: () => 'codex',
    getDisplayName: () => 'member',
  });
}

const rowStatus = (clientMsgId: string) => (database.getConnection()
  .prepare("SELECT delivery_status AS status FROM message_coordination_ingress WHERE client_msg_id = ? AND delivery_kind = 'steer'")
  .get(clientMsgId) as { status: string } | undefined)?.status;

const steerFrames = (frames: Frame[], clientMsgId: string) => frames.filter(frame => frame.clientMsgId === clientMsgId
  && typeof frame.type === 'string' && frame.type.startsWith('steer-'));

describe('B-2038: a note sent while Codex works', () => {
  it('reaches Codex in the same turn and shows "delivered"', async () => {
    const chat = await startHeldChat([{ hold: true }, { deliverSteers: true }, ...ANSWER]);
    const result = sendNote(chat.turnState, 'note-1', 'also keep the old API');
    assert.deepEqual([result.ok, result.status, result.deliveryStatus], [true, 202, 'queued']);
    await waitUntil(() => chat.trace().some(row => row.event === 'steer'), 'the note to reach the App Server');
    fake.release();
    await chat.done;

    const steers = chat.trace().filter(row => row.event === 'steer');
    assert.equal(steers.length, 1, 'written once');
    const turns = chat.trace().filter(row => row.event === 'rpc' && row.method === 'turn/start');
    assert.equal(turns.length, 1, 'one turn');
    assert.equal(steers[0].sameTurn, true, 'expectedTurnId is the running turn (taken from the server-side run)');
    assert.match(String(steers[0].text), /also keep the old API/u);

    const shown = steerFrames(chat.frames, 'note-1').map(frame => [frame.type, frame.deliveryStatus]);
    assert.deepEqual(shown, [['steer-queued', 'queued'], ['steer-delivered', 'delivered']]);
    assert.equal(rowStatus('note-1'), 'delivered');
    assert.ok(chat.frames.some(frame => frame.kind === 'complete'), 'the turn completed');
    assert.ok(chat.frames.some(frame => frame.kind === 'text' && frame.content === 'READ_YOUR_NOTE'), 'Codex answered in that turn');
    assert.equal(sdkRuns, 0, 'never ran on codex exec');
  });

  it('when the connection drops it shows "unconfirmed" and the note is never sent twice', async () => {
    process.env.FAKE_STEER_CRASH = '1';
    try {
      const chat = await startHeldChat([{ hold: true }, { deliverSteers: true }, ...ANSWER]);
      const result = sendNote(chat.turnState, 'note-2', 'stop after the parser');
      assert.equal(result.ok, true);
      await chat.done;

      assert.equal(chat.trace().filter(row => row.event === 'steer-crash').length, 1, 'written once, then the connection dropped');
      assert.equal(chat.trace().filter(row => row.event === 'steer').length, 0);
      const shown = steerFrames(chat.frames, 'note-2').map(frame => [frame.type, frame.deliveryStatus]);
      assert.deepEqual(shown.at(-1)?.[1], 'unconfirmed');
      assert.ok(!shown.some(([, status]) => status === 'delivered'));
      assert.equal(rowStatus('note-2'), 'unconfirmed');
      // Nothing re-sends it later either: no retry path exists, the run is gone.
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(chat.trace().filter(row => row.event === 'steer' || row.event === 'steer-crash').length, 1);
      assert.equal(rowStatus('note-2'), 'unconfirmed');
    } finally {
      delete process.env.FAKE_STEER_CRASH;
    }
  });

  it('when Codex refuses the note (turn moved on) it shows "rejected", never "unconfirmed", and is not re-sent', async () => {
    process.env.FAKE_STEER_REFUSE = '1';
    try {
      const chat = await startHeldChat([{ hold: true }, ...ANSWER]);
      const result = sendNote(chat.turnState, 'note-3', 'too late for this turn');
      assert.equal(result.ok, true);
      await waitUntil(() => chat.trace().some(row => row.event === 'steer-refused'), 'the refusal');
      await waitUntil(() => rowStatus('note-3') !== 'queued', 'the note to settle');
      fake.release();
      await chat.done;

      const shown = steerFrames(chat.frames, 'note-3').map(frame => [frame.type, frame.deliveryStatus, frame.reason ?? null]);
      assert.deepEqual(shown, [['steer-queued', 'queued', null], ['steer-rejected', 'rejected', 'turn_not_active']]);
      assert.equal(rowStatus('note-3'), 'rejected', 'nothing was delivered for certain');
      assert.equal(chat.trace().filter(row => row.event === 'steer-refused' || row.event === 'steer').length, 1, 'written once');
      assert.ok(chat.frames.some(frame => frame.kind === 'complete'), 'the turn itself still completed');
    } finally {
      delete process.env.FAKE_STEER_REFUSE;
    }
  });
});
