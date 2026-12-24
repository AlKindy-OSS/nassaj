/**
 * B-2038 reviewer condition I-9 — a server drain while an App Server turn's detached
 * process group is running (the shutdown-drain path, never a live restart).
 *
 * Owner's terms: "When the server is asked to stop while Codex is working, the turn
 * either finishes before the server goes down, or it is stopped cleanly and nothing
 * Codex started keeps running behind the server's back. It is never shown as if
 * someone refused it."
 *
 * Real queryCodex run path, real session registry, the real createShutdownDrain with
 * the same Codex step index.js runs at exit; only the processes are stand-ins (the
 * fake App Server with tool grandchildren in its group, a mocked @openai/codex-sdk).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, mock } from 'node:test';

import { createFakeRun, fakeSpawn, pidAlive, waitUntil, type FakeRun } from './codex-app-server.fixture-helper.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'b2038-drain-'));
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

/** How many turns fell back to the SDK (`codex exec`); a drain must never cause one. */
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
const { queryCodex, getActiveCodexSessions } = await import('@/openai-codex.js');
const { codexAppServerRuntime, killCodexAppServerGroupsNow, stopCodexAppServerRuns } = await import('../codex-app-server-run.js');
// eslint-disable-next-line boundaries/no-unknown -- the real shutdown drain index.js uses.
const { createShutdownDrain } = await import('@/services/shutdown-drain.service.js');
globalThis.setInterval = realSetInterval;

let fake: FakeRun;
let starter: { id: number };
const savedRuntime = { ...codexAppServerRuntime };

const ANSWER = ['item/started', 'item/completed'].map(method => ({
  notify: { method, params: { threadId: '{{threadId}}', turnId: '{{turnId}}', item: { type: 'agentMessage', id: 'msg_1', text: 'FINISHED', phase: null } } },
}));

before(async () => {
  // The stand-in cannot prove the permission hook (ADR-275 S6); codex-claude-rules.real-cli.test.ts does.
  setCodexRunPolicyForTests(async () => null);
  fake = await createFakeRun('b2038-drain-fake');
  setCodexRuntimeEvaluatorForTests(async (identity: { version: string }) => ({
    compatible: true, version: identity.version, reason: null,
    checks: { flags: 'fixture', config: 'fixture', enforcement: 'fixture', appServerTurn: 'verified' },
  }));
  process.env.FAKE_CODEX_DIR = fake.dir;
  Object.assign(codexAppServerRuntime, { spawn: fakeSpawn, exitGraceMs: 300, termGraceMs: 300, interruptGraceMs: 300 });
  await database.initializeDatabase();
  starter = database.userDb.createUser('b2038_drain', 'hash', 'user') as { id: number };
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

/** A Codex chat whose turn has two tool grandchildren in its group and holds until released. */
async function startHeldChat(extraSteps: unknown[] = ANSWER) {
  fs.rmSync(path.join(fake.dir, 'release'), { force: true });
  process.env.FAKE_CODEX_SCRIPT = fake.writeScript([{ grandchildren: 2 }, { hold: true }, ...extraSteps]);
  const frames: Frame[] = [];
  const ws = { userId: starter.id, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
    send: (m: unknown) => frames.push(typeof m === 'string' ? JSON.parse(m) : structuredClone(m)) };
  const traceBefore = fake.trace().length;
  const done = queryCodex('please refactor the parser', { cwd, permissionMode: 'default' }, ws);
  await waitUntil(() => fake.trace().slice(traceBefore).some(row => row.event === 'held'), 'the turn to be working');
  await waitUntil(() => getActiveCodexSessions().length === 1, 'the run to count as a live session');
  const trace = () => fake.trace().slice(traceBefore);
  const leader = trace().find(row => row.event === 'started')!.pid as number;
  const grandchildren = trace().find(row => row.event === 'grandchildren')!.pids as number[];
  return { frames, done, trace, leader, grandchildren };
}

/** The drain index.js builds, reduced to the Codex parts: same counts source, same exit step. */
function drain(opts: { drainTimeoutMs?: number } = {}) {
  const exits: Array<{ code: number; aliveAtExit: boolean[] }> = [];
  let watched: number[] = [];
  const run = createShutdownDrain({
    server: { close: () => undefined },
    wss: { clients: [] },
    countActiveSessionsByProvider: () => ({ codex: getActiveCodexSessions().length }),
    finalCleanup: async () => { await stopCodexAppServerRuns(); },
    exit: (code) => { exits.push({ code, aliveAtExit: watched.map(pidAlive) }); },
    drainTimeoutMs: opts.drainTimeoutMs ?? 0,
    pollMs: 20,
    logger: { log: () => {}, warn: () => {} },
  });
  return { run, exits, watch(pids: number[]) { watched = pids; } };
}

/** No frame may read as a refusal by a person (the phantom-denial class of B-80/B-337). */
function assertNoPhantomDenial(frames: Frame[]) {
  const text = JSON.stringify(frames);
  assert.doesNotMatch(text, /doesn.t want|did not want|denied|refused by|user rejected/iu, 'nothing reads as a refusal');
  assert.ok(!frames.some(frame => frame.kind === 'permission_request'), 'no approval was left hanging');
}

describe('I-9: a server drain while an App Server turn runs', () => {
  it('the drain holds the server up until the turn finishes; then the App Server exits and nothing is interrupted', async () => {
    const chat = await startHeldChat();
    const d = drain();
    d.watch([chat.leader]);
    const draining = d.run('SIGTERM');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(d.exits.length, 0, 'the server waits: the running turn is a live session');
    assert.ok(chat.trace().every(row => row.event !== 'interrupt'), 'the drain did not touch the turn');
    fake.release();
    await chat.done;
    await draining;
    assert.equal(d.exits.length, 1);
    assert.equal(d.exits[0].code, 0);
    assert.ok(chat.frames.some(frame => frame.kind === 'complete'), 'the turn completed for the user');
    assert.ok(chat.frames.some(frame => frame.kind === 'text' && frame.content === 'FINISHED'));
    assert.ok(!chat.frames.some(frame => frame.kind === 'error'), 'no error');
    assertNoPhantomDenial(chat.frames);
    await waitUntil(() => !pidAlive(chat.leader), 'the App Server to exit after its turn');
    // Background work of a finished turn stays, as after `codex exec` (ADR-206 reaps tagged ones).
    for (const pid of chat.grandchildren) if (pidAlive(pid)) process.kill(pid, 'SIGKILL');
  });

  it('a drain deadline interrupts the turn cleanly: turn/interrupt, then the whole group is gone before the server exits', async () => {
    const chat = await startHeldChat();
    const d = drain({ drainTimeoutMs: 200 });
    d.watch([chat.leader, ...chat.grandchildren]);
    await d.run('SIGTERM');
    assert.equal(d.exits.length, 1, 'the server exited at the deadline');
    assert.deepEqual(d.exits[0].aliveAtExit, [false, false, false], 'App Server and its tool grandchildren were gone at exit');
    assert.ok(chat.trace().some(row => row.event === 'interrupt'), 'turn/interrupt was sent first');
    await chat.done;
    const errors = chat.frames.filter(frame => frame.kind === 'error');
    assert.deepEqual(errors.map(frame => frame.code), ['codex_app_server_shutdown'], 'one honest error: the server stopped');
    assert.match(errors[0].content, /server stopped/u);
    assert.ok(!chat.frames.some(frame => frame.kind === 'text' && frame.content === 'FINISHED'), 'nothing after the interrupt was forwarded');
    assertNoPhantomDenial(chat.frames);
    assert.equal(getActiveCodexSessions().length, 0);
  });

  it('a turn that ignores the interrupt and SIGTERM is SIGKILLed with its group before the server exits', async () => {
    process.env.FAKE_IGNORE_INTERRUPT = '1';
    process.env.FAKE_IGNORE_SIGTERM = '1';
    try {
      const chat = await startHeldChat();
      const d = drain({ drainTimeoutMs: 200 });
      d.watch([chat.leader, ...chat.grandchildren]);
      await d.run('SIGTERM');
      assert.deepEqual(d.exits[0].aliveAtExit, [false, false, false]);
      assert.ok(chat.trace().some(row => row.event === 'sigterm-ignored'), 'SIGTERM reached the group, then SIGKILL');
      await chat.done;
      assertNoPhantomDenial(chat.frames);
    } finally {
      delete process.env.FAKE_IGNORE_INTERRUPT;
      delete process.env.FAKE_IGNORE_SIGTERM;
    }
  });

  it('a forced exit (second signal) leaves no group behind: the exit listener SIGKILLs it, and says so', async () => {
    const chat = await startHeldChat();
    const d = drain();
    const draining = d.run('SIGTERM');
    await new Promise(resolve => setTimeout(resolve, 100));
    await d.run('SIGTERM');
    assert.equal(d.exits.length, 1, 'the second signal exits at once, with no time for turn/interrupt');
    assert.ok(process.listeners('exit').some(listener => String(listener).includes('killCodexAppServerGroupsNow')),
      'the process exit listener is installed');
    const warnings: unknown[][] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    try {
      assert.equal(killCodexAppServerGroupsNow(), 1, 'what the exit listener runs as the process dies');
    } finally {
      console.warn = warn;
    }
    assert.ok(warnings.some(args => String(args[0]).includes('killed unfinished App Server turn group')), 'not silent');
    await waitUntil(() => [chat.leader, ...chat.grandchildren].every(pid => !pidAlive(pid)), 'the whole group to die');
    await chat.done;
    assertNoPhantomDenial(chat.frames);
    void draining;
  });

  it('a drain during startup (before thread/start answers) stops the App Server and never falls back to the SDK', async () => {
    fs.rmSync(path.join(fake.dir, 'release'), { force: true });
    process.env.FAKE_CODEX_SCRIPT = fake.writeScript(ANSWER);
    process.env.FAKE_HOLD_THREAD_START = '1';
    try {
      const frames: Frame[] = [];
      const ws = { userId: starter.id, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
        send: (m: unknown) => frames.push(typeof m === 'string' ? JSON.parse(m) : structuredClone(m)) };
      const traceBefore = fake.trace().length;
      const sdkBefore = sdkRuns;
      const done = queryCodex('please refactor the parser', { cwd, permissionMode: 'default' }, ws);
      const trace = () => fake.trace().slice(traceBefore);
      await waitUntil(() => trace().some(row => row.event === 'thread-start-held'), 'startup to hang on thread/start');
      const leader = trace().find(row => row.event === 'started')!.pid as number;
      const d = drain({ drainTimeoutMs: 200 });
      d.watch([leader]);
      await d.run('SIGTERM');
      await done;
      assert.equal(d.exits.length, 1);
      assert.deepEqual(d.exits[0].aliveAtExit, [false], 'the App Server was gone at exit');
      assert.equal(sdkRuns, sdkBefore, 'no `codex exec` fallback was spawned after the drain');
      const errors = frames.filter(frame => frame.kind === 'error');
      assert.deepEqual(errors.map(frame => frame.code), ['codex_app_server_shutdown'], 'one honest error: the server stopped');
      assertNoPhantomDenial(frames);
      assert.equal(getActiveCodexSessions().length, 0);
    } finally {
      delete process.env.FAKE_HOLD_THREAD_START;
    }
  });
});


it('ADR-272 queryCodex resumes a project member’s thread as the writer and removes the disposable index', async () => {
  const owner = database.userDb.createUser('shared_author', 'hash', 'user')!;
  const project = database.projectsDb.createProjectPath(cwd, 'Shared', owner.id).project!;
  database.projectMembersDb.addAndRotateProjectAccess(project.project_id, starter.id, 'member', owner.id);
  const sessionId = '55555555-1111-4111-8111-111111111111';
  const jsonlPath = path.join(home, '.nassaj-users', String(owner.id), '.codex', 'sessions/2026/12/21',
    'rollout-2026-12-21T12-00-00-' + sessionId + '.jsonl');
  fs.mkdirSync(path.dirname(jsonlPath), {recursive:true});
  fs.writeFileSync(jsonlPath, JSON.stringify({ type:'session_meta', payload:{id:sessionId,cwd} }) + '\n');
  database.sessionsDb.createSession(sessionId, 'codex', cwd, undefined, undefined, undefined, jsonlPath);
  database.participantsDb.recordSpawn(sessionId, owner.id, {provider:'codex',projectPath:cwd});
  const frames: Frame[] = [];
  const ws = { userId: starter.id, isRunOutputRevoked: () => false, sendViewerFrames: () => {},
    send: (m: unknown) => frames.push(typeof m === 'string' ? JSON.parse(m) : structuredClone(m)) };
  const before = fake.trace().length;
  const runs = sdkRuns;
  process.env.FAKE_CODEX_SCRIPT = fake.writeScript(ANSWER);
  const options = { cwd, projectPath:cwd, sessionId, sharedResume:true, permissionMode:'default',
    authorizeCodexSharedResume: () => ({ownerId:owner.id,userId:starter.id,sessionId,projectPath:cwd,jsonlPath}) };
  const writerRow = () => database.getConnection().prepare(
    'SELECT attribution FROM session_participants WHERE session_id = ? AND user_id = ?',
  ).get(sessionId, starter.id);
  process.env.FAKE_RC_STATUS = 'enabled';
  try { await queryCodex('blocked', options, ws); } finally { delete process.env.FAKE_RC_STATUS; }
  assert.equal(writerRow(), undefined);
  assert.ok(frames.some(row => row.code === 'shared_write_transcript_unavailable'));
  const first = queryCodex('continue', options, ws);
  await queryCodex('overlap', options, ws);
  await first;
  assert.ok(frames.some(row => row.code === 'session_busy'));
  const trace = fake.trace().slice(before);
  assert.equal(trace.find(row => row.method === 'thread/resume')?.params.path, jsonlPath, JSON.stringify(frames.map(row => row.code)));
  assert.equal(trace.find(row => row.method === 'turn/start')?.params.threadId, sessionId);
  assert.deepEqual(writerRow(), {attribution:'shared_write'});
  const temporary = trace.filter(row => row.event === 'started').at(-1)!.env.codexHome;
  assert.ok(temporary.includes('.codex-shared-turns'));
  assert.equal(fs.existsSync(temporary), false);
  assert.equal(sdkRuns, runs);
  assert.equal(database.participantsDb.resolveStrictSpawnOwnerUserId(sessionId), owner.id);
  assert.equal(database.participantsDb.hasSpawnConsent(sessionId, starter.id), false);
});
