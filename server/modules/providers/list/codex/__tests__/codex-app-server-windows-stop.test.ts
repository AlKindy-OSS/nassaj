/** T-2255 W3: a stopped Codex turn ends through taskkill on Windows, and a finished child is left alone. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { after, before, it, mock } from 'node:test';

import { createFakeRun, fakeSpawn, sdkThreadStub, waitUntil, type FakeRun } from './codex-app-server.fixture-helper.js';

const { codexAppServerRuntime, createCodexAppServerThread, killCodexAppServerGroupsNow } = await import('../codex-app-server-run.js');
const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
const killed: string[][] = [];
let fake: FakeRun;
let taskkillWorks = true;

/** taskkill does not exist here, so the kill it would do is done by its arguments. */
function taskkill(file: string, args: string[]) {
  killed.push([file, args[0], ...args.slice(2)]);
  if (!taskkillWorks) return false;
  try { process.kill(Number(args[1]), 'SIGKILL'); } catch { /* already gone */ }
  return true;
}

before(async () => {
  fake = await createFakeRun('t2255-stop');
  Object.assign(codexAppServerRuntime, { spawn: fakeSpawn, termGraceMs: 300, interruptGraceMs: 100, exitGraceMs: 300 });
  mock.method(childProcess, 'execFile', (file: string, args: string[], _options: object, done: (error: Error | null) => void) => { done(taskkill(file, args) ? null : new Error('failed')); });
  mock.method(childProcess, 'spawnSync', (file: string, args: string[]) => ({ status: taskkill(file, args) ? 0 : 1 }));
  syncBuiltinESMExports();
});
after(() => { mock.restoreAll(); syncBuiltinESMExports(); Object.defineProperty(process, 'platform', platform); fake.cleanup(); });

/** A turn that never ends by itself, stopped by `stop` once this process calls itself Windows. */
async function stopRunningTurn(stop: () => void, signal?: AbortSignal) {
  let child: ReturnType<typeof fakeSpawn> | undefined;
  codexAppServerRuntime.spawn = (...args: Parameters<typeof fakeSpawn>) => (child = fakeSpawn(...args));
  killed.length = 0;
  Object.defineProperty(process, 'platform', platform);
  const thread = createCodexAppServerThread({
    policy: null, identity: fake.identity, resumeThreadId: null, codexHome: '/nonexistent-codex-home', expectedHookTrust: [], sdkThread: sdkThreadStub(),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, FAKE_CODEX_DIR: fake.dir, FAKE_CODEX_SCRIPT: fake.writeScript([{ hold: true }]) },
    config: { mcp_servers: {}, developer_instructions: 'x' },
    threadOptions: { workingDirectory: process.cwd(), skipGitRepoCheck: true, sandboxMode: 'workspace-write', approvalPolicy: 'on-request',
      webSearchEnabled: false, webSearchMode: 'disabled' },
  });
  const { events } = await thread.runStreamed('hello', { signal });
  await events.next();
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const rest = assert.rejects(async () => { for await (const event of events) assert.ok(event); });
  setTimeout(stop, 50);
  await rest;
  await waitUntil(() => (child?.exitCode ?? child?.signalCode ?? null) !== null, 'the child to end');
}

const TASKKILL = ['C:\\Windows\\System32\\taskkill.exe', '/PID', '/T', '/F'];

it('an abort ends the tree once', async () => {
  const controller = new AbortController();
  await stopRunningTurn(() => controller.abort(), controller.signal);
  assert.deepEqual(killed, [TASKKILL]);
});

it('a server that exits ends the tree at once, and not again after the child ended', async () => {
  await stopRunningTurn(() => {
    assert.equal(killCodexAppServerGroupsNow(), 1);
    assert.deepEqual(killed, [TASKKILL]);
  });
  assert.equal(killCodexAppServerGroupsNow(), 0);
});

it('a failed taskkill still ends the child, on an abort and on the exit of the server', async () => {
  taskkillWorks = false;
  const controller = new AbortController();
  await stopRunningTurn(() => controller.abort(), controller.signal);
  await stopRunningTurn(() => { killCodexAppServerGroupsNow(); });
});
