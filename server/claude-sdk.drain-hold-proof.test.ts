/**
 * B-1132 acceptance (docs/decisions/B-213-restart-drain-fixes.md, section 2.2b), in the
 * owner's terms:
 *
 *   "A background task that is counted but not actually running no longer delays a
 *    restart for an hour: the restart proceeds about a minute after it is requested.
 *    A background task that is still running, even a silent one, is never cut off by a
 *    restart request."
 *
 * The real shutdown drain and the real Claude run loop, on a fake drain clock. The SDK
 * is a fake whose streams, process trees and task-set frames come from the caged spike
 * logs (fixture b1132-drain-hold.fixture.json): run A is the leaked shell entry (S2-on,
 * shell gone, level frame without the id), run B the silent live `sleep` (S1-on, bash
 * and sleep under the CLI). /proc is a fake read through the real strict reader.
 *
 * Runner: node:test with --experimental-test-module-mocks (SDK mock before import).
 */

// T-1873: harness CLIs resolve to sandbox stubs, never the host's installs.
import './shared/__tests__/stub-harness-binaries.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock, afterEach } from 'node:test';

import {
  fakeProcFs, ledgerRowFor, spikeFixture, type TreeRow,
} from './modules/providers/list/claude/__tests__/drain-hold-fake-proc.js';
import { createShutdownDrain } from './services/shutdown-drain.service.js';

type SdkMessage = Record<string, unknown>;
type FakeRun = {
  sessionId: string;
  stream: SdkMessage[];
  frame: SdkMessage;
  reinitCalls: number;
  promptClosed: boolean;
};

/** Scripts handed out to query() calls in order. */
const scripts: FakeRun[] = [];

/** A fake CLI: plays its stream, answers reinitialize() with its level frame, exits once its input closes. */
function fakeQuery(run: FakeRun, prompt: AsyncIterable<unknown>) {
  const queue: SdkMessage[] = [...run.stream];
  let wake: () => void = () => {};
  let ended = false;
  const iterator = prompt[Symbol.asyncIterator]();
  void (async () => {
    while (!(await iterator.next()).done) { /* turns are not used */ }
    run.promptClosed = true;
    ended = true;
    wake();
  })();
  return {
    async *[Symbol.asyncIterator]() {
      while (true) {
        while (queue.length) yield queue.shift()!;
        if (ended) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
    reinitialize: async () => {
      run.reinitCalls += 1;
      setImmediate(() => { queue.push(run.frame); wake(); });
      return { pid: 2 };
    },
    interrupt: async () => {},
    supportedCommands: async () => [],
    supportedModels: async () => [],
  };
}

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: (arg: { prompt: AsyncIterable<unknown> }) => fakeQuery(scripts.shift()!, arg.prompt),
    createSdkMcpServer: () => ({}),
    tool: () => ({}),
  },
});
mock.module('./modules/providers/services/claude-usage.service.js', {
  namedExports: { claudeUsageService: { getUsage: async () => ({ session: { utilization: 10 } }) } },
});
mock.module('./services/isolation/resolve-claude-run-profile.js', {
  namedExports: {
    resolveClaudeRunProfileOrThrow: async ({ baseEnv = process.env } = {}) => (
      { env: { ...baseEnv }, effectiveEngine: null, engineHosts: null, pin: {} }),
  },
});

{
  const memberDb = await import('@/modules/database/index.js');
  await memberDb.initializeDatabase();
  if (!memberDb.userDb.getUserById(1)) memberDb.userDb.createUser('member-1', 'hash', 'user');
}
const sdk = (await import('./claude-sdk.js')) as unknown as {
  queryClaudeSDK: (command: string, options: Record<string, unknown>, ws: unknown) => Promise<unknown>;
  getDrainBlockingClaudeSessions: () => string[];
  startBackgroundHoldProofForDrain: () => boolean;
  setDrainHoldProofPortsForTests: (ports: Record<string, unknown>) => void;
  resetDrainHoldProofForTests: () => void;
};

const TICK_MS = 15_000;
const HOUR_MS = 3_600_000;

/** The spike stream for a session, cut after its first result for a task that is still running. */
function streamFor(sessionId: string, messages: SdkMessage[], upToFirstResult: boolean): SdkMessage[] {
  const end = upToFirstResult ? messages.findIndex((m) => m.type === 'result') + 1 : messages.length;
  return messages.slice(0, end).map((m) => ({ ...m, session_id: sessionId }));
}

const flush = () => new Promise<void>((resolve) => { setImmediate(resolve); });

let logLines: string[] = [];
const originalLog = console.log;
const savedIdleMax = process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS;
const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b1132-cfg-'));
process.env.CLAUDE_CONFIG_DIR = configDir;

afterEach(() => {
  console.log = originalLog;
  sdk.resetDrainHoldProofForTests();
  if (savedIdleMax === undefined) delete process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS;
  else process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = savedIdleMax;
});
process.on('exit', () => fs.rmSync(configDir, { recursive: true, force: true }));

const closeReasonOf = (sessionId: string) => logLines
  .filter((line) => line.startsWith('[CONTROL-STREAM-CLOSE]') && line.includes(`session=${sessionId} `))
  .map((line) => /reason=(\S+)/u.exec(line)?.[1] ?? null)[0] ?? null;

test('B-1132 acceptance: a counted-but-gone shell task frees the restart in about a minute; a silent live task is never cut', async () => {
  // The 1 h idle cap is real time here, so it is the only thing left that may close run B.
  process.env.CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS = '8000';
  logLines = [];
  console.log = (...args: unknown[]) => { logLines.push(args.map(String).join(' ')); };

  const leaked = spikeFixture.leaked;
  const live = spikeFixture.live;
  const runA: FakeRun = { sessionId: 'b1132-run-a', stream: streamFor('b1132-run-a', leaked.stream, false),
    frame: { ...leaked.reinitFrame, session_id: 'b1132-run-a' }, reinitCalls: 0, promptClosed: false };
  const runB: FakeRun = { sessionId: 'b1132-run-b', stream: streamFor('b1132-run-b', live.stream, true),
    frame: { ...live.reinitFrame, session_id: 'b1132-run-b' }, reinitCalls: 0, promptClosed: false };
  scripts.push(runA, runB);

  // One fake /proc for both CLIs; each CLI carries its own run's tag.
  const treeA = leaked.afterShellExit.tree as TreeRow[];
  const treeB = live.duringTask.tree as TreeRow[];
  const tagByPid = new Map<number, string>();
  const proc = fakeProcFs([...treeA, ...treeB], { tag: (pid) => tagByPid.get(pid) ?? null });
  const trees = new Map([['b1132-run-a', treeA], ['b1132-run-b', treeB]]);
  let tick: (() => void) | null = null;
  sdk.setDrainHoldProofPortsForTests({
    procFs: proc.procFs,
    ledgerKey: (sessionId: string, runTag: string) => {
      const tree = trees.get(sessionId);
      if (!tree) return null;
      for (const row of tree) tagByPid.set(row[0], runTag);
      return { sessionId, runTag };
    },
    ledgerRow: (key: { sessionId: string; runTag: string }) => ledgerRowFor(trees.get(key.sessionId)!, key.sessionId,
      key.runTag),
    schedule: (fn: () => void, ms: number) => { assert.equal(ms, TICK_MS); tick = fn; return () => { tick = null; }; },
  });

  const sent: Array<Record<string, unknown>> = [];
  const ws = { send: (payload: Record<string, unknown>) => { sent.push(payload); }, userId: 1, ws: { readyState: 1 } };
  // One at a time, so each query() call takes its own script.
  const started = async (sessionId: string) => {
    for (let i = 0; i < 200 && !sdk.getDrainBlockingClaudeSessions().includes(sessionId); i += 1) await flush();
  };
  const a = sdk.queryClaudeSDK('run a', { cwd: process.cwd() }, ws);
  await started('b1132-run-a');
  const b = sdk.queryClaudeSDK('run b', { cwd: process.cwd() }, ws);
  await started('b1132-run-b');
  for (let i = 0; i < 20; i += 1) await flush();
  assert.deepEqual(sdk.getDrainBlockingClaudeSessions().sort(), ['b1132-run-a', 'b1132-run-b']);
  assert.equal(closeReasonOf('b1132-run-a'), null, 'run A is held for its counted task before the restart');

  // The drain: its sleep advances a fake clock and fires the proof tick every 15 s of it.
  let now = 0;
  let realTime = false;
  let exitedAt: number | null = null;
  let releasedAAt: number | null = null;
  const drain = createShutdownDrain({
    server: { close: () => undefined },
    wss: { clients: [] },
    countActiveSessionsByProvider: () => ({ claude: sdk.getDrainBlockingClaudeSessions().length }),
    finalCleanup: async () => undefined,
    exit: () => { exitedAt = now; },
    onDrainStart: () => { sdk.startBackgroundHoldProofForDrain(); },
    pollMs: 1000,
    logger: { log: () => undefined, warn: () => undefined },
    now: () => now,
    sleep: async (ms: number) => {
      if (realTime) { await new Promise((resolve) => { setTimeout(resolve, 50); }); return; }
      const before = now;
      now += ms;
      if (Math.floor(now / TICK_MS) > Math.floor(before / TICK_MS)) tick?.();
      for (let i = 0; i < 5; i += 1) await flush();
      if (releasedAAt === null && closeReasonOf('b1132-run-a')) releasedAAt = now;
    },
  });
  const drained = drain('SIGINT');

  // Two simulated hours of drain ticks.
  while (now < 2 * HOUR_MS) await flush();
  assert.equal(closeReasonOf('b1132-run-a'), 'drain-background-proven-idle');
  assert.ok(releasedAAt !== null && releasedAAt >= 4 * TICK_MS && releasedAAt <= 5 * TICK_MS,
    `run A released about a minute into the drain (at ${releasedAAt} ms)`);
  assert.equal(runA.reinitCalls, 1, 'one task-set check, after the full window');
  const notices = sent.filter((p) => p.kind === 'notice' && p.noticeCode === 'background_hold_closed');
  assert.deepEqual(notices.map((p) => [p.sessionId, p.noticeReason]), [['b1132-run-a', 'drain_proven_idle']],
    'run A is told why its background-task wait ended');
  assert.equal(closeReasonOf('b1132-run-b'), null, 'run B (live sleep) is still open after two hours of ticks');
  assert.equal(runB.reinitCalls, 0, 'a run with a live child never reaches the task-set check');
  assert.equal(runB.promptClosed, false);
  assert.equal(exitedAt, null, 'the drain still waits for run B');
  assert.ok(logLines.some((line) => line.startsWith('[DRAIN-HOLD-PROOF] session=b1132-run-b verdict=held why=live-child')));

  // Only the existing idle plan ever closes run B; then the drain exits.
  realTime = true;
  await b;
  assert.equal(closeReasonOf('b1132-run-b'), 'background-idle-cap');
  await a;
  await drained;
  assert.notEqual(exitedAt, null, 'the drain exits once run B ends');
});

test('B-1132 kill switch: NASSAJ_DRAIN_HOLD_PROOF=off makes the drain step a no-op', () => {
  let scheduled = 0;
  sdk.setDrainHoldProofPortsForTests({ schedule: () => { scheduled += 1; return () => undefined; } });
  process.env.NASSAJ_DRAIN_HOLD_PROOF = 'off';
  try {
    assert.equal(sdk.startBackgroundHoldProofForDrain(), false);
    assert.equal(scheduled, 0, 'no proof ticks: every hold keeps today\'s plan');
  } finally {
    delete process.env.NASSAJ_DRAIN_HOLD_PROOF;
  }
  assert.equal(sdk.startBackgroundHoldProofForDrain(), true);
  assert.equal(sdk.startBackgroundHoldProofForDrain(), false, 'started once per drain');
  assert.equal(scheduled, 1);
});
