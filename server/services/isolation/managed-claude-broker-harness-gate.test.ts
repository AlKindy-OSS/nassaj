/**
 * B-1832 item 2: the managed `claude` terminal launcher runs in the PTY, whose
 * env has DATABASE_PATH stripped (host secret). Its local harness-update gate
 * therefore opened a fallback database inside the code tree
 * (`<tree>/database/auth.db`) and read an empty app_config, while the lease,
 * reconcile and live-launch state it consulted live in the SERVER process.
 *
 * Contract proven here:
 *   - the broker (server process, configured DB) refuses `authorize` while the
 *     claude harness is mid-update;
 *   - a started launch is registered in the server's live-launch registry until
 *     it settles, so the updater sees it;
 *   - the real PATH shim, run without DATABASE_PATH, creates no database in the
 *     code tree and reaches the broker instead of a local admission check.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { copyCodeTree } from '../../../tests/helpers/code-tree-copy.mjs';

mock.module('@/modules/providers/index.js', {
  namedExports: { assertSessionAccessible: () => undefined },
});
mock.module('./resolve-claude-run-profile.js', {
  namedExports: {
    resolveClaudeRunProfileOrThrow: async () => ({ env: { PATH: '/usr/bin' }, effectiveEngine: 'anthropic' }),
  },
});
const settlements: string[] = [];
mock.module('@/modules/execution-permissions/runtime-user-effect.js', {
  namedExports: {
    authorizeRuntimeUserProviderEffect: () => ({
      consume() {},
      markStarted() {},
      settle(outcome: string) { settlements.push(outcome); },
      notStarted() { settlements.push('not_started'); },
    }),
  },
});
mock.module('@/modules/execution-permissions/index.js', {
  namedExports: {
    readRuntimeProcessIdentity: (pid: number) => ({ pid, bootId: 'test-boot-id', startTicks: 'test-start-ticks' }),
  },
});

const broker = await import('./managed-claude-launch-broker.js');
const launcher = await import('./managed-claude-launcher.js');
// Test reaches the harness-update leaves directly, as the broker itself does.
// eslint-disable-next-line boundaries/dependencies
const lease = await import('@/modules/providers/harness-update/lease.js');
// eslint-disable-next-line boundaries/dependencies
const admission = await import('@/modules/providers/harness-update/spawn-admission.js');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const actor = Object.freeze({
  id: 7, role: 'admin', status: 'active', authenticationKind: 'session', authorizationGeneration: 4,
});

function registerBound(): { selector: string; socketPath: string } {
  const registration = broker.registerManagedClaudeTerminal({
    authenticatedPrincipal: actor, userId: 7, mode: 'general', sessionId: null,
    cwd: process.cwd(), realBinary: '/bin/true', baseEnv: { PATH: '/usr/bin' },
  });
  broker.bindManagedClaudeTerminal(registration.selector, process.pid);
  return registration;
}

function envFor(registration: { selector: string; socketPath: string }): NodeJS.ProcessEnv {
  return {
    NASSAJ_MANAGED_CLAUDE_BROKER_SOCKET: registration.socketPath,
    NASSAJ_MANAGED_CLAUDE_BROKER_SELECTOR: registration.selector,
  };
}

test('B-1832: broker authorize refuses while the claude harness is mid-update', async () => {
  const registration = registerBound();
  const acquired = lease.acquireHarnessLease('claude', 'job-b1832', 'harness-update');
  assert.ok('lease' in acquired);
  try {
    await assert.rejects(
      broker.requestManagedClaudeBroker(envFor(registration), 'authorize', { argv: [] }),
      (error: Error & { code?: string }) => error.code === 'harness_updating',
    );
  } finally {
    lease.releaseHarnessLease('claude', 'job-b1832');
    broker.revokeManagedClaudeTerminal(registration.selector);
  }
});

test('B-1832: a started brokered launch is live in the server registry until settled', async () => {
  admission._resetHarnessLaunches();
  const registration = registerBound();
  try {
    const authorization = await broker.requestManagedClaudeBroker(envFor(registration), 'authorize', { argv: [] });
    assert.equal(admission.hasLiveHarnessLaunch(['claude']), false, 'authorize alone registers nothing');
    await broker.requestManagedClaudeBroker(envFor(registration), 'start', { launch: authorization.launch });
    assert.equal(admission.hasLiveHarnessLaunch(['claude']), true);
    await broker.requestManagedClaudeBroker(envFor(registration), 'settle', { launch: authorization.launch, exitCode: 0 });
    assert.equal(admission.hasLiveHarnessLaunch(['claude']), false);
  } finally {
    broker.revokeManagedClaudeTerminal(registration.selector);
  }
});

test('B-1832: revoking a started launch releases its live-launch registration', async () => {
  admission._resetHarnessLaunches();
  const restore = broker.__setTerminateDepsForTest({ childAlive: () => false, kill: () => {} });
  const registration = registerBound();
  try {
    const authorization = await broker.requestManagedClaudeBroker(envFor(registration), 'authorize', { argv: [] });
    await broker.requestManagedClaudeBroker(envFor(registration), 'start', { launch: authorization.launch });
    assert.equal(admission.hasLiveHarnessLaunch(['claude']), true);
    broker.revokeManagedClaudeTerminal(registration.selector);
    await broker.__whenTerminationSettledForTest();
    assert.equal(admission.hasLiveHarnessLaunch(['claude']), false);
  } finally {
    restore();
  }
});

test('B-1832: the PTY shim without DATABASE_PATH creates no database in the code tree', (context) => {
  // A copy of the code tree: the shim and the legacy fallback resolve relative
  // to themselves, and a real checkout may hold a legacy database/auth.db.
  const copy = copyCodeTree(REPO_ROOT);
  context.after(copy.cleanup);
  const home = fs.mkdtempSync(path.join('/var/tmp', 'b1832-pty-home-'));
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = spawnSync('bash', [path.join(copy.root, 'server', 'bin', 'claude'), '--version'], {
    cwd: home,
    encoding: 'utf8',
    timeout: 60_000,
    // The managed-terminal env shape: no DATABASE_PATH, no test markers, and a
    // broker contract whose socket does not exist.
    env: {
      PATH: '/usr/bin:/bin',
      HOME: home,
      TMPDIR: '/var/tmp',
      NODE_ENV: 'development',
      NASSAJ_MANAGED_CLAUDE_MODE: 'general',
      NASSAJ_MANAGED_CLAUDE_USER_ID: '1',
      NASSAJ_MANAGED_CLAUDE_REAL_BIN: '/bin/true',
      NASSAJ_MANAGED_CLAUDE_BROKER_SOCKET: path.join(home, 'missing.sock'),
      NASSAJ_MANAGED_CLAUDE_BROKER_SELECTOR: 'selector-b1832',
    },
  });
  assert.equal(fs.existsSync(path.join(copy.root, 'database')), false, `launcher created a database: ${result.stderr}`);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /harness_updating/, 'no local admission check ran in the PTY');
  assert.match(result.stderr, /ENOENT|BROKER/, result.stderr);
});

/** Authorize and start one launch on a fresh bound terminal. */
async function startLaunch(): Promise<{ registration: { selector: string; socketPath: string }; launch: unknown }> {
  const registration = registerBound();
  const authorization = await broker.requestManagedClaudeBroker(envFor(registration), 'authorize', { argv: [] });
  await broker.requestManagedClaudeBroker(envFor(registration), 'start', { launch: authorization.launch });
  return { registration, launch: authorization.launch };
}

test('B-1832 M1: a settle after the selector TTL still releases the live registration', async () => {
  admission._resetHarnessLaunches();
  settlements.length = 0;
  const { registration, launch } = await startLaunch();
  const realNow = Date.now.bind(Date);
  const clock = mock.method(Date, 'now', () => realNow() + 31 * 60_000);
  try {
    await broker.requestManagedClaudeBroker(envFor(registration), 'settle', { launch, exitCode: 0 });
  } finally {
    clock.mock.restore();
    broker.revokeManagedClaudeTerminal(registration.selector);
  }
  assert.equal(admission.hasLiveHarnessLaunch(['claude']), false);
  assert.deepEqual(settlements, ['succeeded']);
});

test('B-1832 M1: the sweeper releases a started launch whose wrapper is proven dead', async () => {
  admission._resetHarnessLaunches();
  settlements.length = 0;
  const { registration } = await startLaunch();
  const restore = broker.__setTerminateDepsForTest({ childAlive: () => true });
  try {
    await broker.__sweepDeadWrappersForTest();
    assert.equal(admission.hasLiveHarnessLaunch(['claude']), true, 'a live wrapper keeps its registration');
    broker.__setTerminateDepsForTest({ childAlive: () => false });
    await broker.__sweepDeadWrappersForTest();
    assert.equal(admission.hasLiveHarnessLaunch(['claude']), false);
    assert.deepEqual(settlements, ['failed']);
  } finally {
    restore();
    broker.revokeManagedClaudeTerminal(registration.selector);
  }
});

test('B-1832 M4: revoke keeps the registration until the wrapper settlement is proven', async () => {
  admission._resetHarnessLaunches();
  settlements.length = 0;
  let tick = 0;
  const restore = broker.__setTerminateDepsForTest({
    childAlive: () => true, kill: () => {}, now: () => (tick += 1_000), delay: async () => {},
  });
  try {
    const { registration } = await startLaunch();
    broker.revokeManagedClaudeTerminal(registration.selector);
    assert.equal(admission.hasLiveHarnessLaunch(['claude']), true, 'still live while the wrapper may run');
    await broker.__whenTerminationSettledForTest();
    assert.equal(admission.hasLiveHarnessLaunch(['claude']), false);
    assert.deepEqual(settlements, ['reconciled_unknown']);
  } finally {
    // The fake identity is this process: never let the real kill run after restore.
    await broker.__whenTerminationSettledForTest();
    restore();
  }
});

/** A real direct child of this process (the test process is the fake wrapper). */
function spawnSleeper(): ChildProcess {
  return spawn('sleep', ['30'], { stdio: 'ignore' });
}

async function reap(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

test('B-1840: the sweeper holds a launch whose wrapper died while its claude child lives', async () => {
  admission._resetHarnessLaunches();
  settlements.length = 0;
  const { registration, launch } = await startLaunch();
  const child = spawnSleeper();
  const restore = broker.__setTerminateDepsForTest({ childAlive: () => false });
  try {
    await broker.requestManagedClaudeBroker(envFor(registration), 'spawned', { launch, childPid: child.pid });
    await broker.__sweepDeadWrappersForTest();
    assert.equal(admission.hasLiveHarnessLaunch(['claude']), true, 'a surviving claude child keeps it live');
    assert.deepEqual(settlements, []);
    await reap(child);
    await broker.__sweepDeadWrappersForTest();
    assert.equal(admission.hasLiveHarnessLaunch(['claude']), false, 'released once the child is gone');
    assert.deepEqual(settlements, ['failed']);
  } finally {
    await reap(child);
    restore();
    broker.revokeManagedClaudeTerminal(registration.selector);
  }
});

test('B-1840: a reported child that is not a direct child of the wrapper is refused', async () => {
  admission._resetHarnessLaunches();
  const { registration, launch } = await startLaunch();
  try {
    for (const childPid of [1, process.pid, -5, 'x']) {
      await assert.rejects(
        broker.requestManagedClaudeBroker(envFor(registration), 'spawned', { launch, childPid }),
        (error: Error & { code?: string }) => error.code === 'BROKER_CHILD_INVALID',
      );
    }
  } finally {
    broker.revokeManagedClaudeTerminal(registration.selector);
  }
});

test('B-1840: the brokered launcher reports its claude child to the broker', async () => {
  admission._resetHarnessLaunches();
  const registration = registerBound();
  let child: ChildProcess | null = null;
  const spawnImpl = ((..._args: unknown[]) => { child = spawnSleeper(); return child; }) as never;
  const run = launcher.runManagedClaudeLauncher([], {
    PATH: '/usr/bin', NASSAJ_MANAGED_CLAUDE_MODE: 'general', NASSAJ_MANAGED_CLAUDE_USER_ID: '7',
    NASSAJ_MANAGED_CLAUDE_REAL_BIN: '/bin/true', ...envFor(registration),
  }, { spawnImpl });
  try {
    const deadline = Date.now() + 5_000;
    while (!(child && broker.__reportedChildPidsForTest().includes((child as ChildProcess).pid!))) {
      assert.ok(Date.now() < deadline, 'the launcher never reported its child');
      await delay(20);
    }
  } finally {
    if (child) await reap(child);
    await run.catch(() => undefined);
    broker.revokeManagedClaudeTerminal(registration.selector);
  }
});

const launchInvalid = (error: Error & { code?: string }) => error.code === 'BROKER_LAUNCH_INVALID';

test('B-1840: a reused child pid (same pid, other start time) counts as gone and releases', async () => {
  admission._resetHarnessLaunches();
  // The previous test's revoke settles asynchronously; keep it out of this count.
  await broker.__whenTerminationSettledForTest();
  settlements.length = 0;
  const { registration, launch } = await startLaunch();
  const child = spawnSleeper();
  const restore = broker.__setTerminateDepsForTest({ childAlive: () => false });
  try {
    await broker.requestManagedClaudeBroker(envFor(registration), 'spawned', { launch, childPid: child.pid });
    // The pid still runs, but the kernel now reports another start time for it.
    broker.__setTerminateDepsForTest({ startTicks: () => 'reused-start-ticks' });
    await broker.__sweepDeadWrappersForTest();
    assert.equal(admission.hasLiveHarnessLaunch(['claude']), false);
    assert.deepEqual(settlements, ['failed']);
  } finally {
    await reap(child);
    restore();
    broker.revokeManagedClaudeTerminal(registration.selector);
  }
});

test('B-1840: a second spawned report for the same launch is refused', async () => {
  admission._resetHarnessLaunches();
  const { registration, launch } = await startLaunch();
  const first = spawnSleeper();
  const second = spawnSleeper();
  try {
    await broker.requestManagedClaudeBroker(envFor(registration), 'spawned', { launch, childPid: first.pid });
    await assert.rejects(
      broker.requestManagedClaudeBroker(envFor(registration), 'spawned', { launch, childPid: second.pid }),
      launchInvalid,
    );
    assert.deepEqual(broker.__reportedChildPidsForTest(), [first.pid]);
  } finally {
    await reap(first);
    await reap(second);
    broker.revokeManagedClaudeTerminal(registration.selector);
  }
});

test('B-1840: a spawned report before start is refused', async () => {
  admission._resetHarnessLaunches();
  const registration = registerBound();
  const child = spawnSleeper();
  try {
    const authorization = await broker.requestManagedClaudeBroker(envFor(registration), 'authorize', { argv: [] });
    await assert.rejects(
      broker.requestManagedClaudeBroker(envFor(registration), 'spawned',
        { launch: authorization.launch, childPid: child.pid }),
      launchInvalid,
    );
    assert.deepEqual(broker.__reportedChildPidsForTest(), []);
  } finally {
    await reap(child);
    broker.revokeManagedClaudeTerminal(registration.selector);
  }
});
