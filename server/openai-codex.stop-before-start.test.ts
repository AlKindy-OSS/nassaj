/**
 * B-2114, owner's terms: "I press Stop while Codex is still getting ready: it stops at once, nothing
 * starts afterwards, I see 'stopped' and not an error, and my next message works." Real queryCodex and
 * real live-run registry; the hook check is a gate each test opens, and the SDK thread a stand-in.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

import { acceptFixtureRuntimeCompat, createCodexMachineFixture } from './shared/tests/codex-release-fixture.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'b2114-stop-'));
const cwd = path.join(sandbox, 'project');
fs.mkdirSync(path.join(sandbox, '.claude'), { recursive: true });
fs.mkdirSync(cwd);
fs.writeFileSync(path.join(sandbox, '.claude', 'AGENTS.md'), '# AGENTS.md — neutral nassaj governance\n');
Object.assign(process.env, { HOME: sandbox, DATABASE_PATH: path.join(sandbox, 'db.sqlite') });
process.env.CODEX_PATH = createCodexMachineFixture(path.join(sandbox, 'codex-machine')).launcher;
await acceptFixtureRuntimeCompat();

const realSetInterval = globalThis.setInterval;
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => realSetInterval(...args).unref()) as typeof setInterval;

/** Turns that reached Codex, and what each one does there. */
let turns = 0;
let turnEvents: (signal: AbortSignal) => AsyncGenerator<unknown> = async function* none() { /* ends at once */ };
class FakeThread {
  async runStreamed(_input: unknown, { signal }: { signal: AbortSignal }) { turns += 1; return { events: turnEvents(signal) }; }
}
class FakeCodex { startThread() { return new FakeThread(); } resumeThread() { return new FakeThread(); } }
mock.module('@openai/codex-sdk', { namedExports: { Codex: FakeCodex } });

type Check = { signal?: AbortSignal };
/** What the hook check does; by default it passes at once. */
let check: (input: Check) => Promise<unknown[]> = async () => [];
const checks: Check[] = [];
const homeHooks = await import('./services/isolation/codex-home-hooks.js');
const hookTrust = await import('./services/isolation/codex-hook-trust.js');
mock.module('./services/isolation/codex-home-hooks.js', { namedExports: { ...homeHooks, materializeCodexHomeHooks: () => ({ ok: true, written: false }) } });
mock.module('./services/isolation/codex-hook-trust.js', { namedExports: { ...hookTrust,
  ensureCodexHomeHookTrust: (input: Check) => { checks.push(input); return check(input); } } });

const { initializeDatabase, closeConnection, participantsDb, projectsDb, sessionsDb, userDb } = await import('@/modules/database/index.js');
const { setCodexRunPolicyForTests } = await import('./modules/providers/list/codex/codex-run-policy.js');
const { abortCodexSession, countCodexRuns, getActiveCodexSessions, isCodexSessionActive, queryCodex } = await import('./openai-codex.js');
globalThis.setInterval = realSetInterval;
await initializeDatabase();
const { id: userId } = userDb.createUser('b2114-stop', 'hash', 'user');
projectsDb.createProjectPath(cwd, 'Codex stop project', userId);
let openPolicy: () => Promise<null> = async () => null;
setCodexRunPolicyForTests(() => openPolicy());
after(() => { setCodexRunPolicyForTests(null); closeConnection(); fs.rmSync(sandbox, { recursive: true, force: true }); });

const CHAT = '77777777-1111-4111-8111-111111111111';
const NEW_THREAD = '88888888-1111-4111-8111-111111111111';
const rollout = path.join(sandbox, '.nassaj-users', String(userId), '.codex', 'sessions/2026/12/23', `rollout-2026-12-23T00-00-00-${CHAT}.jsonl`);
fs.mkdirSync(path.dirname(rollout), { recursive: true });
fs.writeFileSync(rollout, `${JSON.stringify({ timestamp: '2026-12-23T00:00:00.000Z', type: 'session_meta', payload: { id: CHAT, cwd } })}\n`);
sessionsDb.createSession(CHAT, 'codex', cwd, undefined, undefined, undefined, rollout);
participantsDb.recordSpawn(CHAT, userId);

beforeEach(() => { turns = 0; checks.length = 0; check = async () => []; openPolicy = async () => null; turnEvents = async function* none() { /* ends */ }; });

type Frame = { kind: string; code?: string; content?: string };
type Execution = { trace: string[]; handle: object };
function execution(): Execution {
  const trace: string[] = [];
  const log = (name: string) => (value?: string) => { trace.push(value ? `${name}:${value}` : name); };
  return { trace, handle: { decisionId: '1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9', consume: log('consume'), markStarted: log('started'),
    settle: log('settle'), notStarted: log('not-started') } };
}
/** Sends one message, as the websocket layer does. `socket` is the tab it came from. */
function send(options: { sessionId?: string; clientMsgId?: string; permissionExecution?: object }, socket: object = {}) {
  const frames: Frame[] = [];
  const writer = { userId, ws: socket, isWebSocketWriter: true, send: (frame: Frame) => { frames.push(frame); } };
  return { frames, socket, done: Promise.resolve(queryCodex('ping', { cwd, model: 'gpt-5-codex', ...options }, writer as never)) };
}
const until = async (met: () => boolean, what: string) => {
  for (let i = 0; i < 2000; i += 1) { if (met()) return; await new Promise((resolve) => { setTimeout(resolve, 2); }); }
  assert.fail(`timed out waiting for ${what}`);
};
/** The check of a Codex that never answers: only its own stop ends it. */
const waitForStop = ({ signal }: Check) => new Promise<never>((_resolve, reject) => {
  if (!signal) return;
  signal.addEventListener('abort', () => reject(Object.assign(new Error('stopped'), { name: 'AbortError' })), { once: true });
});
const within = <T,>(work: Promise<T>) => Promise.race([work, new Promise<never>((_r, reject) => { setTimeout(() => reject(new Error('Stop did not end the wait')), 3000).unref(); })]);
const errorsOf = (chat: { frames: Frame[] }) => chat.frames.filter(({ kind }) => kind === 'error');
const nothingRuns = () => { assert.equal(countCodexRuns(), 0); assert.deepEqual(getActiveCodexSessions(), []); };

test('Stop during the hook check ends the wait, starts no turn and shows no error; the next message works', async () => {
  check = waitForStop;
  const chat = send({ sessionId: CHAT });
  await until(() => checks.length === 1, 'the check');
  assert.equal(isCodexSessionActive(CHAT), true, 'the chat shows as running');
  assert.deepEqual(getActiveCodexSessions().map(({ id }) => id), [CHAT]);
  assert.equal(abortCodexSession(CHAT), true);
  assert.equal(isCodexSessionActive(CHAT), false);
  check = async () => [];
  const next = send({ sessionId: CHAT }); // at once, before the stopped one has unwound
  await within(chat.done);
  await within(next.done);
  assert.deepEqual(errorsOf(chat), []);
  assert.equal(next.frames.some(({ code }) => code === 'session_busy'), false);
  assert.equal(turns, 1, 'only the second message reached Codex');
  nothingRuns();
});

test('Stop before the check: the check is not even asked', async () => {
  const chat = send({ sessionId: CHAT });
  assert.equal(abortCodexSession(CHAT), true);
  await within(chat.done);
  assert.deepEqual([checks.length, turns, errorsOf(chat)], [0, 0, []]);
  nothingRuns();
});

test('Stop between the check and the start: no turn, and the permission is given back unused', async () => {
  let policyAsked = false;
  openPolicy = () => { policyAsked = true; return new Promise(() => {}); };
  const { trace, handle } = execution();
  const { acquireCodexLaunchIdentity } = await import('@/shared/codex-executable.js');
  const chat = send({ sessionId: CHAT, permissionExecution: { ...handle, launchIdentity: acquireCodexLaunchIdentity() } });
  await until(() => policyAsked, 'the step after the check');
  assert.equal(abortCodexSession(CHAT), true);
  await within(chat.done);
  assert.deepEqual(trace, ['not-started']);
  assert.deepEqual([turns, errorsOf(chat)], [0, []]);
  nothingRuns();
});

test('a check that passes although the chat was stopped still starts nothing', async () => {
  let pass: (hooks: unknown[]) => void = () => {};
  check = () => new Promise((resolve) => { pass = resolve; });
  const chat = send({ sessionId: CHAT });
  await until(() => checks.length === 1, 'the check');
  abortCodexSession(CHAT);
  pass([]);
  await within(chat.done);
  assert.equal(turns, 0);
});

test('a refused check says why and leaves nothing running', async () => {
  check = async () => { throw Object.assign(new Error('the guard is missing'), { code: hookTrust.CODEX_HOOK_TRUST_CODE }); };
  const chat = send({ sessionId: CHAT });
  await chat.done;
  assert.deepEqual(errorsOf(chat).map(({ content }) => content), ['the guard is missing']);
  assert.equal(abortCodexSession(CHAT), false);
  nothingRuns();
});

test('a new chat has no id yet: Stop finds it by its tab and message, and the server waits for it', async () => {
  check = waitForStop;
  const tab = {};
  const first = send({ clientMsgId: 'turn-1' }, tab);
  const other = send({ clientMsgId: 'turn-2' }, {});
  await until(() => checks.length === 2, 'both checks');
  assert.deepEqual([countCodexRuns(), getActiveCodexSessions()], [2, []], 'counted for a restart, never listed without an id');
  assert.deepEqual(abortCodexSession('', tab, 'turn-9'), { aborted: false, staleTarget: true });
  assert.equal(abortCodexSession('', {}, 'turn-1'), false, 'another tab');
  assert.equal(abortCodexSession(''), false, 'no tab at all');
  assert.equal(countCodexRuns(), 2);
  assert.equal(abortCodexSession('', tab, 'turn-1'), true);
  await within(first.done);
  assert.equal(countCodexRuns(), 1);
  assert.equal(abortCodexSession('', other.socket), true, 'an older client sends no message key');
  await within(other.done);
  assert.deepEqual([turns, errorsOf(first), errorsOf(other)], [0, [], []]);
  nothingRuns();
});

test('a new chat that starts is listed once under its new id, and Stop by that id reaches it', async () => {
  turnEvents = async function* started(signal) {
    yield { type: 'thread.started', thread_id: NEW_THREAD };
    await new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }); });
  };
  const chat = send({ clientMsgId: 'turn-1' });
  await until(() => getActiveCodexSessions().length === 1, 'the new id');
  assert.deepEqual([getActiveCodexSessions()[0].id, countCodexRuns()], [NEW_THREAD, 1]);
  assert.deepEqual(abortCodexSession(NEW_THREAD, null, 'turn-0'), { aborted: false, staleTarget: true }, 'a late Stop of an older message');
  assert.equal(abortCodexSession(NEW_THREAD, null, 'turn-1'), true);
  await within(chat.done);
  nothingRuns();
});
