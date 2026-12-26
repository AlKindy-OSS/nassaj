/**
 * B-2038 stage 4 — `turn/steer` on the App Server transport, against the fake
 * App Server (no real CLI, no network):
 *
 * - the write names the server-side thread and the running native turn;
 * - before the native turn id is known the transport is not ready (I-10 row 1);
 * - a refused write is `rejected`, a lost reply is `unknown` (never retried);
 * - the witness is the `userMessage` item with our clientId;
 * - I-10 row 2: a steer accepted at the turn tail runs in a follow-up turn the
 *   server starts itself; that turn is followed (not interrupted as foreign),
 *   its witness counts, and the run still reports ONE turn.completed.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createFakeRun, fakeSpawn, sdkThreadStub, waitUntil, type FakeRun } from './codex-app-server.fixture-helper.js';

const { codexAppServerRuntime, createCodexAppServerThread } = await import('../codex-app-server-run.js');

let fake: FakeRun;
const savedRuntime = { ...codexAppServerRuntime };
before(async () => { fake = await createFakeRun('b2038-steer'); });
after(() => { Object.assign(codexAppServerRuntime, savedRuntime); fake.cleanup(); });
beforeEach(() => {
  Object.assign(codexAppServerRuntime, savedRuntime, { spawn: fakeSpawn, termGraceMs: 300, interruptGraceMs: 400, exitGraceMs: 300 });
  fs.rmSync(path.join(fake.dir, 'release'), { force: true });
});

const THREAD_OPTIONS = { workingDirectory: process.cwd(), skipGitRepoCheck: true, sandboxMode: 'workspace-write', approvalPolicy: 'on-request' };
const ANSWER = { notify: { method: 'item/completed', params: { threadId: '{{threadId}}', turnId: '{{turnId}}',
  item: { type: 'agentMessage', id: 'msg_1', text: 'DONE', phase: null } } } };
const text = (value: string) => [{ type: 'text', text: value, text_elements: [] }];

function start(steps: unknown[], env: Record<string, string> = {}) {
  const witnesses: Array<{ clientId: string; content: unknown }> = [];
  let pending = new Set<string>();
  const thread = createCodexAppServerThread({
    policy: null,
    identity: fake.identity,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/', FAKE_CODEX_DIR: fake.dir,
      FAKE_CODEX_SCRIPT: fake.writeScript(steps), ...env },
    config: { developer_instructions: 'x' }, threadOptions: THREAD_OPTIONS as never, resumeThreadId: null,
    codexHome: '/nonexistent-codex-home', expectedHookTrust: [], sdkThread: sdkThreadStub(),
  });
  thread.setSteerObserver({
    onWitness: (clientId, content) => { witnesses.push({ clientId, content }); pending.delete(clientId); },
    pending: () => pending.size > 0,
  });
  const events: Array<Record<string, any>> = [];
  const traceBefore = fake.trace().length;
  const done = (async () => {
    const { events: stream } = await thread.runStreamed('hello');
    for await (const event of stream) events.push(event);
  })();
  return {
    thread, events, witnesses, done,
    expect: (clientId: string) => { pending = new Set([...pending, clientId]); },
    trace: () => fake.trace().slice(traceBefore),
  };
}

describe('B-2038 turn/steer on the App Server transport', () => {
  it('is not ready before the native turn id is known, then writes to the running turn once', async () => {
    const run = start([{ hold: true }, { deliverSteers: true }, ANSWER]);
    assert.equal(run.thread.steerReady(), false, 'no process, no turn yet');
    assert.equal(await run.thread.steer({ uuid: 'u-early', input: text('early') }), 'rejected');
    await waitUntil(() => run.trace().some(row => row.event === 'held'), 'held');
    await waitUntil(() => run.thread.steerReady(), 'ready');
    run.expect('u-1');
    assert.equal(await run.thread.steer({ uuid: 'u-1', input: text('note') }), 'sent');
    fake.release();
    await run.done;
    const steers = run.trace().filter(row => row.event === 'steer');
    assert.deepEqual(steers.map(row => [row.clientId, row.sameTurn, row.text]), [['u-1', true, 'note']]);
    const started = run.events.find(event => event.type === 'thread.started');
    assert.equal(steers[0].threadId, started?.thread_id, 'the server-side thread id');
    assert.deepEqual(run.witnesses, [{ clientId: 'u-1', content: text('note') }]);
    assert.equal(run.events.filter(event => event.type === 'turn.completed').length, 1);
    assert.equal(run.thread.steerReady(), false, 'the turn ended');
    assert.equal(await run.thread.steer({ uuid: 'u-late', input: text('late') }), 'rejected');
  });

  it('a lost reply is unknown and is never re-sent; the witness still arrives', async () => {
    const run = start([{ hold: true }, { deliverSteers: true }, ANSWER], { FAKE_STEER_NO_ACK: '1' });
    codexAppServerRuntime.steerTimeoutMs = 200;
    await waitUntil(() => run.thread.steerReady(), 'ready');
    run.expect('u-2');
    assert.equal(await run.thread.steer({ uuid: 'u-2', input: text('lost ack') }), 'unknown');
    fake.release();
    await run.done;
    assert.equal(run.trace().filter(row => row.event === 'steer').length, 1);
    assert.deepEqual(run.witnesses.map(w => w.clientId), ['u-2']);
  });

  it('I-10: a steer accepted at the turn tail is followed into the server\'s follow-up turn', async () => {
    const run = start([{ hold: true }, ANSWER]);
    await waitUntil(() => run.thread.steerReady(), 'ready');
    run.expect('u-3');
    assert.equal(await run.thread.steer({ uuid: 'u-3', input: text('tail note') }), 'sent');
    fake.release();
    await run.done;
    const trace = run.trace();
    assert.equal(trace.filter(row => row.event === 'follow-up-turn').length, 1);
    assert.equal(trace.filter(row => row.event === 'interrupt').length, 0, 'the follow-up turn is not treated as foreign');
    assert.deepEqual(run.witnesses.map(w => w.clientId), ['u-3']);
    assert.equal(run.events.filter(event => event.type === 'turn.completed').length, 1, 'one turn for the user');
    assert.equal(run.events.at(-1)?.type, 'turn.completed');
    assert.ok(run.events.some(event => event.item?.text === 'FOLLOW_UP_ANSWER'), 'its answer is shown');
  });

  it('I-10: a follow-up turn that starts and ends in one read loses neither its answer nor its end (B-2255)', async () => {
    const run = start([{ hold: true }, ANSWER], { FAKE_FOLLOWUP_ONE_WRITE: '1', FAKE_FOLLOWUP_DELAY_MS: '200' });
    await waitUntil(() => run.thread.steerReady(), 'ready');
    run.expect('u-5');
    assert.equal(await run.thread.steer({ uuid: 'u-5', input: text('tail note') }), 'sent');
    fake.release();
    await run.done;
    assert.deepEqual(run.witnesses.map(w => w.clientId), ['u-5']);
    assert.ok(run.events.some(event => event.item?.text === 'FOLLOW_UP_ANSWER'), 'its answer is shown');
    assert.equal(run.events.filter(event => event.type === 'turn.completed').length, 1, 'one turn for the user');
    assert.equal(run.events.at(-1)?.type, 'turn.completed');
  });

  it('without a pending steer a server-started turn stays foreign (interrupted)', async () => {
    const run = start([{ hold: true }, ANSWER]);
    await waitUntil(() => run.thread.steerReady(), 'ready');
    // Accepted, but the caller no longer waits for it (already witnessed or settled).
    assert.equal(await run.thread.steer({ uuid: 'u-4', input: text('ignored') }), 'sent');
    fake.release();
    await run.done;
    assert.equal(run.events.filter(event => event.type === 'turn.completed').length, 1);
    assert.ok(!run.events.some(event => event.item?.text === 'FOLLOW_UP_ANSWER'));
  });
});
