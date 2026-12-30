/**
 * B-2038 stage 3 — the App Server transport of one Codex turn, against the fake
 * App Server (no real CLI, no network): event parity with `codex exec`, the
 * fallback rule (I-9), the hook-trust refusal (I-1), the method allowlist, and
 * cancellation of the whole process group (also while the server drains).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';

import {
  APP_SERVER_TURN_STEPS, EXEC_TURN_EVENTS, createFakeRun, fakeSpawn, pidAlive, projectEvents, sdkThreadStub,
  waitUntil, type FakeRun,
} from './codex-app-server.fixture-helper.js';

const { codexAppServerRuntime, createCodexAppServerThread } = await import('../codex-app-server-run.js');
const { CODEX_APP_SERVER_RUN_METHODS } = await import('../codex-app-server-rpc.js');

let fake: FakeRun;
const savedRuntime = { ...codexAppServerRuntime };

before(async () => { fake = await createFakeRun('b2038-run'); });
after(() => { Object.assign(codexAppServerRuntime, savedRuntime); fake.cleanup(); });
beforeEach(() => {
  Object.assign(codexAppServerRuntime, savedRuntime, { spawn: fakeSpawn, termGraceMs: 300, interruptGraceMs: 400, exitGraceMs: 300 });
});

const THREAD_OPTIONS = {
  workingDirectory: process.cwd(), skipGitRepoCheck: true, sandboxMode: 'workspace-write', approvalPolicy: 'on-request',
  webSearchEnabled: false, webSearchMode: 'disabled',
};

function makeThread(env: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  const sdkThread = sdkThreadStub();
  const thread = createCodexAppServerThread({
    policy: null,
    identity: fake.identity,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/', FAKE_CODEX_DIR: fake.dir, CCUI_PROCESS_TAG: 'pe-test', ...env },
    config: { mcp_servers: {}, developer_instructions: 'x' },
    threadOptions: THREAD_OPTIONS,
    resumeThreadId: null,
    codexHome: '/nonexistent-codex-home',
    expectedHookTrust: [],
    sdkThread,
    ...extra,
  });
  return { thread, sdkThread };
}

async function collect(thread: { runStreamed: Function }, signal?: AbortSignal) {
  const events: Array<Record<string, any>> = [];
  const { events: stream } = await thread.runStreamed('hello', { signal });
  for await (const event of stream) events.push(event);
  return events;
}

describe('B-2038 App Server transport (fake App Server)', () => {
  it('T-2294 refuses a changed model or revoked source before turn/start, without fallback', async () => {
    for (const reason of ['wrong_model', 'revoked']) {
      const start = fake.trace().length;
      let current = true;
      const { thread, sdkThread } = makeThread({}, {
        threadOptions: { ...THREAD_OPTIONS, model: reason === 'wrong_model' ? 'gpt-5.5' : 'gpt-6.1-sol' },
        verifyCreation(model: string) {
          if (model !== (reason === 'wrong_model' ? 'gpt-5.5' : 'gpt-6.1-sol')) throw new Error('wrong_model');
          if (!current) throw new Error('revoked');
        },
      });
      const { events } = await thread.runStreamed('hello');
      await assert.rejects(async () => {
        for await (const event of events) if (event.type === 'thread.started') current = false;
      }, new RegExp(reason));
      assert.ok(!fake.trace().slice(start).some(row => row.method === 'turn/start'));
      assert.equal(sdkThread.runs.length, 0);
    }
  });

  it('yields the same SDK events `codex exec` printed for the same turn', async () => {
    const { thread, sdkThread } = makeThread({ FAKE_CODEX_SCRIPT: fake.writeScript(APP_SERVER_TURN_STEPS) });
    const events = await collect(thread);
    assert.equal(sdkThread.runs.length, 0, 'the SDK was not used');
    assert.equal(thread.transport, 'app-server');
    assert.equal(events[0].type, 'thread.started');
    assert.equal(events[0].thread_id, thread.id);
    assert.deepEqual(projectEvents(events.slice(1)), projectEvents(EXEC_TURN_EVENTS));
  });

  it('sends only allowlisted methods and answers a server request as exec does (-32601)', async () => {
    const steps = [{ serverRequest: 'item/commandExecution/requestApproval' }, ...APP_SERVER_TURN_STEPS];
    const before = fake.trace().length;
    const { thread } = makeThread({ FAKE_CODEX_SCRIPT: fake.writeScript(steps) });
    await collect(thread);
    // The fake does not wait for our answer before it goes on, so it may trace it after the turn ended.
    await waitUntil(() => fake.trace().slice(before).some(row => row.event === 'server-request-answer'), 'the answer to be traced');
    const trace = fake.trace().slice(before);
    assert.ok(trace.filter(entry => entry.event === 'rpc').length >= 5);
    for (const entry of trace.filter(row => row.event === 'rpc')) {
      assert.ok((CODEX_APP_SERVER_RUN_METHODS as readonly string[]).includes(entry.method as string), entry.method);
    }
    assert.equal(trace.filter(row => row.event === 'forbidden-method').length, 0);
    const answer = trace.find(row => row.event === 'server-request-answer');
    assert.equal(answer?.error?.code, -32601);
    const started = trace.find(row => row.event === 'started');
    assert.equal(started?.env.lever, '1', 'the remote-control lever rides the env');
    assert.equal(started?.env.tag, 'pe-test', 'the B-395 process tag rides the env');
    assert.deepEqual(started?.argv.slice(-3), ['app-server', '--listen', 'stdio://']);
  });

  it('ADR-134 A2: the relay rides thread/start and thread/resume only; without it no config is sent or read', async () => {
    const relay = { url: 'http://127.0.0.1:9/mcp', token: 'nprt_fixture', toolNames: ['list_sessions', 'send_message'] };
    for (const [extra, method] of [[{ relay }, 'thread/start'], [{ relay, resumeThreadId: 't-1' }, 'thread/resume']] as const) {
      const before = fake.trace().length;
      await collect(makeThread({ FAKE_CODEX_SCRIPT: fake.writeScript([]) }, extra).thread);
      const trace = fake.trace().slice(before);
      assert.deepEqual(Object.keys(trace.find(row => row.method === method)?.params.config.mcp_servers), ['nassaj_relay']);
      const argv = trace.find(row => row.event === 'started')?.argv as string[];
      assert.ok(argv.includes('mcp_servers={}'));
      assert.doesNotMatch(argv.join(' '), /nassaj_relay|nprt_/u);
      assert.ok(trace.filter(row => row.event === 'rpc' && row.params?.config).length === 1);
    }
    const before = fake.trace().length;
    await collect(makeThread({ FAKE_CODEX_SCRIPT: fake.writeScript([]) }).thread);
    assert.ok(!fake.trace().slice(before).some(row => row.method === 'config/read' || row.params?.config));
  });

  it('I-9: falls back to the SDK when remote control is not disabled (before any thread)', async () => {
    const before = fake.trace().length;
    const { thread, sdkThread } = makeThread({ FAKE_RC_STATUS: 'connecting', FAKE_CODEX_SCRIPT: fake.writeScript(APP_SERVER_TURN_STEPS) });
    const events = await collect(thread);
    assert.equal(sdkThread.runs.length, 1, 'the turn ran on the SDK');
    assert.equal(thread.transport, 'sdk');
    assert.deepEqual(events, [{ type: 'thread.started', thread_id: 'sdk-thread' }]);
    const rpcs = fake.trace().slice(before).filter(row => row.event === 'rpc').map(row => row.method);
    assert.ok(!rpcs.includes('thread/start') && !rpcs.includes('turn/start'), `no thread was opened: ${rpcs}`);
  });

  it('I-9: falls back to the SDK when the App Server child cannot start', async () => {
    Object.assign(codexAppServerRuntime, { spawn: (command: string, args: string[], options: object) => fakeSpawn(command, ['nonsense'], options) });
    let handoffs = 0;
    const { thread, sdkThread } = makeThread({}, {
      onSdkFallback: () => { handoffs++; },
      onRelayUnavailable: () => assert.fail('the SDK may still attach its relay'),
    });
    await collect(thread);
    assert.equal(sdkThread.runs.length, 1);
    assert.equal(handoffs, 1, 'even when the first relay failed to attach');
  });

  it('ADR-275 S13: a late fallback tells the member which hooks he lost, and a guarded run is refused by name', async () => {
    Object.assign(codexAppServerRuntime, { spawn: (command: string, args: string[], options: object) => fakeSpawn(command, ['nonsense'], options) });
    let told = 0;
    const policy = (unrestricted: boolean) => ({ policy: {
      configLines: [], env: {}, expectedHook: { key: 'k', hash: 'h' }, unrestricted, onTurnStop() {}, end() {}, ranUnguarded() { told += 1; }, lateRefusal: () => new Error('names the Stop hook'),
    } });
    const open = makeThread({}, policy(true));
    await collect(open.thread);
    assert.deepEqual([open.sdkThread.runs.length, told], [1, 1]);
    const guarded = makeThread({}, policy(false));
    await assert.rejects(collect(guarded.thread), /names the Stop hook/u);
    assert.deepEqual([guarded.sdkThread.runs.length, told], [0, 1]);
  });

  it('I-9: never falls back once turn/start was written (a crash is an error)', async () => {
    const { thread, sdkThread } = makeThread({ FAKE_CODEX_SCRIPT: fake.writeScript([{ exit: 3 }]) });
    await assert.rejects(collect(thread), (error: { code?: string }) => error.code === 'codex_app_server_exited');
    assert.equal(sdkThread.runs.length, 0, 'the turn was not re-run on the SDK');
  });

  it('reopens without session overrides if the replacement for the home redactor is untrusted', async () => {
    const start = fake.trace().length;
    let warnings = 0;
    const { thread } = makeThread({ FAKE_CODEX_SCRIPT: fake.writeScript([]) }, {
      redaction: { lines: [], trust: { key: 'replacement', hash: 'new' },
        homeHook: { key: 'redactor', hash: 'old' }, untrusted: () => { warnings++; } },
    });
    await collect(thread);
    const trace = fake.trace().slice(start);
    assert.equal(trace.filter(row => row.method === 'hooks/list').length, 2);
    assert.equal(trace.filter(row => row.method === 'thread/start').length, 1);
    assert.equal(warnings, 1);
  });

  it('I-1: an untrusted nassaj hook refuses the run before any thread (no silent skip, no fallback)', async () => {
    const before = fake.trace().length;
    const { thread, sdkThread } = makeThread({ FAKE_TRUST: 'none' }, {
      codexHome: '/srv/member/.codex', expectedHookTrust: [{ key: 'k1', hash: 'sha256:x' }],
    });
    await assert.rejects(collect(thread), (error: { code?: string }) => error.code === 'CODEX_HOOK_TRUST_FAILED');
    assert.equal(sdkThread.runs.length, 0);
    const rpcs = fake.trace().slice(before).filter(row => row.event === 'rpc').map(row => row.method);
    assert.ok(rpcs.includes('hooks/list') && !rpcs.includes('thread/start'), `${rpcs}`);
  });

  it('cancellation: interrupt, then SIGTERM/SIGKILL of the process group, tool grandchildren included', async () => {
    const steps = [{ grandchildren: 2 }, { hold: true }];
    const before = fake.trace().length;
    const { thread } = makeThread({ FAKE_CODEX_SCRIPT: fake.writeScript(steps), FAKE_IGNORE_INTERRUPT: '1', FAKE_IGNORE_SIGTERM: '1' });
    const abort = new AbortController();
    const run = collect(thread, abort.signal);
    await waitUntil(() => fake.trace().slice(before).some(row => row.event === 'held'), 'the turn to hold');
    const trace = fake.trace().slice(before);
    const pids = [trace.find(row => row.event === 'started')!.pid as number, ...trace.find(row => row.event === 'grandchildren')!.pids];
    assert.ok(pids.every(pidAlive));
    abort.abort();
    await assert.rejects(run, (error: Error) => error.name === 'AbortError');
    assert.ok(fake.trace().slice(before).some(row => row.event === 'interrupt'), 'turn/interrupt was sent first');
    assert.ok(fake.trace().slice(before).some(row => row.event === 'sigterm-ignored'), 'SIGTERM reached the group');
    await waitUntil(() => pids.every(pid => !pidAlive(pid)), 'every group member to die');
  });

  it('drain: a held turn keeps its child (nothing signals it) and ends normally; background work survives', async () => {
    const steps = [{ grandchildren: 1 }, { hold: true }, ...APP_SERVER_TURN_STEPS];
    const before = fake.trace().length;
    const { thread } = makeThread({ FAKE_CODEX_SCRIPT: fake.writeScript(steps) });
    const run = collect(thread);
    await waitUntil(() => fake.trace().slice(before).some(row => row.event === 'held'), 'the turn to hold');
    const trace = fake.trace().slice(before);
    const leader = trace.find(row => row.event === 'started')!.pid as number;
    const [grandchild] = trace.find(row => row.event === 'grandchildren')!.pids as number[];
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.ok(pidAlive(leader) && pidAlive(grandchild), 'a draining server leaves the run alone');
    fake.release();
    const events = await run;
    assert.equal(events.at(-1)?.type, 'turn.completed');
    await waitUntil(() => !pidAlive(leader), 'the App Server to exit after stdin closed');
    assert.ok(pidAlive(grandchild), 'a normal end does not kill background work (as after codex exec)');
    process.kill(grandchild, 'SIGKILL');
    fs.rmSync(`${fake.dir}/release`);
  });
});


describe('ADR-272 shared Codex resume', () => {
  it('sends the original path and id, rechecks authority before turn/start and never runs the SDK', async () => {
    const checks: string[] = [];
    const { thread, sdkThread } = makeThread({ FAKE_CODEX_SCRIPT: fake.writeScript(APP_SERVER_TURN_STEPS) }, {
      resumeThreadId: 'shared',
      sharedBridge: {
        path: '/source',
        verify() { checks.push('verify'); },
        resumed(id: string, file: string) { checks.push(id + ':' + file); },
      },
    });
    const events = await collect(thread);
    assert.equal(events[0].thread_id, 'shared');
    assert.deepEqual(checks, ['verify', 'shared:/source', 'verify']);
    assert.equal(sdkThread.runs.length, 0);
  });

  it('never sends or forks if the writer loses access before turn/start', async () => {
    let resumed = false;
    const before = fake.trace().length;
    const { thread, sdkThread } = makeThread({ FAKE_CODEX_SCRIPT: fake.writeScript(APP_SERVER_TURN_STEPS) }, {
      resumeThreadId: 'shared',
      sharedBridge: { path: '/source', resumed() { resumed = true; }, verify() { if (resumed) throw new Error('demoted'); } },
    });
    await assert.rejects(collect(thread), { code: 'shared_write_transcript_unavailable' });
    assert.equal(sdkThread.runs.length, 0);
    assert.ok(!fake.trace().slice(before).some(row => row.method === 'turn/start'));
  });

  it('refuses an unexpected rollout instead of silently using the SDK', async () => {
    const { thread, sdkThread } = makeThread({ FAKE_CODEX_SCRIPT: fake.writeScript(APP_SERVER_TURN_STEPS) }, {
      resumeThreadId: 'shared',
      sharedBridge: { path: '/source', resumed() { throw new Error('mismatch'); }, verify() {} },
    });
    await assert.rejects(collect(thread));
    assert.equal(sdkThread.runs.length, 0);
  });
});
