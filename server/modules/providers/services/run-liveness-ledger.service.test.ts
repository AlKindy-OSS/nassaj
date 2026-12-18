/**
 * B-213 Stage 1 — the run liveness ledger, on real processes.
 *
 * Every case spawns real `node` children as fake CLIs (detached, own process group) and
 * reads their real /proc identity; only the store and the two server identities are
 * injected. Review conditions pinned here: H2 (exact key, ANY live row, never idle while
 * the in-memory probe is true), M1 (stop right from the stored starter), M2 (one kernel
 * identity on both sides, run-tag re-check), M3 (writes fail open), M4 (unproven
 * providers are never signalled), L5 (SIGINT to one pid, cage wrappers skipped).
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import type { RunLivenessKey, RunLivenessRow } from '@/modules/database/index.js';
import { readRuntimeProcessIdentity } from '@/modules/execution-permissions/index.js';

import {
  createOrphanRunWatcher,
  createOrphanStopAuthorizer,
  createRunLivenessLedger,
  procfsRunProcesses,
  type RunLedgerProcesses,
  type RunLedgerStore,
} from './run-liveness-ledger.service.js';

const BOOT_ID = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
/** Identity A: the predecessor server (gone). Identity B: this process, the successor. */
const SERVER_A = { pid: 999_999_001, bootId: BOOT_ID, startTicks: '1' };
const SERVER_B = readRuntimeProcessIdentity(process.pid)!;

function memoryStore(): RunLedgerStore & { rows: Map<string, RunLivenessRow> } {
  const rows = new Map<string, RunLivenessRow>();
  const keyOf = (k: RunLivenessKey) => `${k.sessionId}|${k.bootId}|${k.cliPid}|${k.cliStartTicks}`;
  return {
    rows,
    insert: (row) => { rows.set(keyOf(row), { ...row }); },
    deleteExact: (key) => { rows.delete(keyOf(key)); },
    listBySession: (sessionId) => [...rows.values()].filter((r) => r.sessionId === sessionId),
    listAll: () => [...rows.values()],
  };
}

function brokenStore(): RunLedgerStore {
  const fail = () => { throw new Error('SQLITE_BUSY'); };
  return { insert: fail, deleteExact: fail, listBySession: fail, listAll: fail };
}

const children: ChildProcess[] = [];
function fakeCli(tag = 'tag-1'): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true, stdio: 'ignore', env: { ...process.env, CCUI_PROCESS_TAG: tag },
  });
  children.push(child);
  return child;
}
function exited(child: ChildProcess): Promise<NodeJS.Signals | number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.signalCode ?? child.exitCode);
  return new Promise((resolve) => child.once('exit', (code, signal) => resolve(signal ?? code)));
}
test.after(() => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
});

const allowAll = () => true;
function ledgerFor(server: typeof SERVER_A, store: RunLedgerStore, overrides: Partial<Parameters<typeof createRunLivenessLedger>[0]> = {}) {
  return createRunLivenessLedger({ store, serverIdentity: () => server, authorizeStop: allowAll, now: () => 1000, ...overrides });
}
const start = (ledger: ReturnType<typeof ledgerFor>, child: ChildProcess, extra: Record<string, unknown> = {}) =>
  ledger.recordRunStart({ sessionId: 's1', provider: 'claude', cliPid: child.pid!, runTag: 'tag-1', starterUserId: 7, ...extra });

test('a predecessor run with a live CLI reads as processing for the successor only', () => {
  const store = memoryStore();
  const cli = fakeCli();
  const key = start(ledgerFor(SERVER_A, store), cli);
  assert.ok(key, 'recorded');
  const row = [...store.rows.values()][0];
  assert.equal(row.cliStartTicks, readRuntimeProcessIdentity(cli.pid!)!.startTicks, 'M2: the kernel identity is stored');
  assert.equal(row.serverPid, SERVER_A.pid);
  assert.equal(row.starterUserId, 7, 'M1: internal starter id');
  assert.equal(ledgerFor(SERVER_B, store).isOrphanRunAlive('s1'), true, 'successor sees the orphan');
  assert.equal(ledgerFor(SERVER_A, store).isOrphanRunAlive('s1'), false, 'own run: the in-memory probe answers');
  assert.equal(ledgerFor(SERVER_B, store).isOrphanRunAlive('other'), false);
  assert.equal(ledgerFor(SERVER_B, store).isOrphanRunAlive(''), false);
});

test('a reused pid (different start ticks), another boot or a dead pid is not alive', async () => {
  const store = memoryStore();
  const cli = fakeCli();
  const real = readRuntimeProcessIdentity(cli.pid!)!;
  const base: RunLivenessRow = {
    sessionId: 's1', provider: 'claude', bootId: BOOT_ID, cliPid: cli.pid!, cliStartTicks: String(Number(real.startTicks) + 1),
    runTag: null, starterUserId: 7, serverPid: SERVER_A.pid, serverStartTicks: SERVER_A.startTicks, recordedAt: 1,
  };
  store.insert(base);
  store.insert({ ...base, sessionId: 's2', bootId: 'another-boot', cliStartTicks: real.startTicks });
  const successor = ledgerFor(SERVER_B, store);
  assert.equal(successor.isOrphanRunAlive('s1'), false, 'pid reuse guard');
  assert.equal(successor.isOrphanRunAlive('s2'), false, 'rows from another boot are dead');
  cli.kill('SIGKILL');
  await exited(cli);
  store.insert({ ...base, sessionId: 's3', cliStartTicks: real.startTicks });
  assert.equal(successor.isOrphanRunAlive('s3'), false, 'dead pid');
});

test('H2: recordRunEnd deletes only the exact row; ANY live row keeps the session processing', async () => {
  const store = memoryStore();
  const predecessor = ledgerFor(SERVER_A, store);
  const first = fakeCli();
  const second = fakeCli();
  const firstKey = start(predecessor, first);
  start(predecessor, second);
  assert.equal(store.rows.size, 2);
  predecessor.recordRunEnd({ ...firstKey!, cliStartTicks: '0' });
  assert.equal(store.rows.size, 2, 'a different identity deletes nothing');
  first.kill('SIGKILL');
  await exited(first);
  assert.equal(ledgerFor(SERVER_B, store).isOrphanRunAlive('s1'), true, 'the second row is still alive');
  predecessor.recordRunEnd(firstKey);
  assert.equal(store.rows.size, 1);
});

test('M3: ledger writes and reads fail open; the delete busy source fails closed', () => {
  const cli = fakeCli();
  const warnings: unknown[] = [];
  const ledger = ledgerFor(SERVER_A, brokenStore(), { warn: (...args: unknown[]) => warnings.push(args) });
  assert.equal(start(ledger, cli), null, 'no throw into the poll loop');
  assert.doesNotThrow(() => ledger.recordRunEnd({ sessionId: 's1', bootId: BOOT_ID, cliPid: cli.pid!, cliStartTicks: '1' }));
  assert.equal(ledger.isOrphanRunAlive('s1'), false, "today's answer on a read fault");
  assert.throws(() => ledger.liveOrphanSessionIds(), /SQLITE_BUSY/, 'hard delete must not treat an unreadable ledger as idle');
  assert.ok(warnings.length >= 2);
  assert.equal(ledgerFor(SERVER_A, memoryStore(), { serverIdentity: () => null }).recordRunStart({
    sessionId: 's1', provider: 'claude', cliPid: cli.pid!, runTag: null, starterUserId: null,
  }), null, 'no server identity (no /proc): ledger off');
});

test('L3: liveOrphanSessionIds lists only sessions with a live predecessor run', async () => {
  const store = memoryStore();
  const predecessor = ledgerFor(SERVER_A, store);
  const live = fakeCli();
  const dead = fakeCli();
  start(predecessor, live, { sessionId: 'live' });
  start(predecessor, dead, { sessionId: 'dead' });
  start(ledgerFor(SERVER_B, store), fakeCli(), { sessionId: 'mine' });
  dead.kill('SIGKILL');
  await exited(dead);
  assert.deepEqual(ledgerFor(SERVER_B, store).liveOrphanSessionIds(), ['live']);
});

test('STOP: the starter interrupts the orphan with one SIGINT to its pid', async () => {
  const store = memoryStore();
  const cli = fakeCli();
  start(ledgerFor(SERVER_A, store), cli);
  const decisions: unknown[] = [];
  const successor = ledgerFor(SERVER_B, store, { authorizeStop: (input) => { decisions.push(input); return true; } });
  assert.equal(successor.stopOrphanRun('s1', 7), 'signalled');
  assert.equal(await exited(cli), 'SIGINT');
  assert.deepEqual(decisions, [{ sessionId: 's1', provider: 'claude', starterUserId: 7, requesterUserId: 7 }]);
  assert.equal(successor.stopOrphanRun('s1', 7), 'not_found', 'nothing left to stop');
  assert.equal(successor.stopOrphanRun('', 7), 'not_found', 'an empty id never reaches the signal path');
});

test('STOP refusals send no signal: forbidden, unproven provider, tag mismatch', async () => {
  const store = memoryStore();
  const predecessor = ledgerFor(SERVER_A, store);
  const claudeCli = fakeCli();
  const codexCli = fakeCli();
  const wrongTagCli = fakeCli('another-run');
  start(predecessor, claudeCli);
  start(predecessor, codexCli, { sessionId: 'codex-session', provider: 'codex' });
  start(predecessor, wrongTagCli, { sessionId: 'tag-session' });
  assert.equal(ledgerFor(SERVER_B, store, { authorizeStop: () => false }).stopOrphanRun('s1', 8), 'forbidden');
  const successor = ledgerFor(SERVER_B, store);
  assert.equal(successor.stopOrphanRun('codex-session', 7), 'unstoppable', 'M4: codex is not proven');
  assert.equal(successor.stopOrphanRun('tag-session', 7), 'failed', 'M2: run tag re-check refuses');
  await new Promise((resolve) => setTimeout(resolve, 200));
  for (const child of [claudeCli, codexCli, wrongTagCli]) assert.equal(child.exitCode === null && child.signalCode === null, true);
  assert.equal(successor.isOrphanRunAlive('codex-session'), true, 'an unstoppable run still reads as working');
});

test('L5 + M4: a cage wrapper chain is walked to the single non-bwrap process; ambiguity refuses', () => {
  const identity = (pid: number) => ({ pid, bootId: BOOT_ID, startTicks: `t${pid}` });
  const tree: Record<number, { exe: string; kids: number[] }> = {
    10: { exe: '/opt/codex-resources/bwrap', kids: [11] },
    11: { exe: '/opt/codex-resources/bwrap', kids: [12] },
    12: { exe: '/home/user/.local/share/claude/versions/2.1.325', kids: [13] },
    13: { exe: '/usr/bin/bash', kids: [] },
    20: { exe: '/opt/bwrap', kids: [21, 22] },
  };
  const signals: Array<[number, string]> = [];
  const processes: RunLedgerProcesses = {
    identity,
    isZombie: () => false,
    children: (pid) => tree[pid]?.kids ?? [],
    executable: (pid) => tree[pid]?.exe ?? '',
    environ: () => Buffer.from('A=1\0CCUI_PROCESS_TAG=tag-1\0'),
    signal: (pid, signal) => { signals.push([pid, signal]); },
  };
  const store = memoryStore();
  for (const [sessionId, pid] of [['caged', 10], ['ambiguous', 20]] as const) {
    store.insert({
      sessionId, provider: 'claude', bootId: BOOT_ID, cliPid: pid, cliStartTicks: `t${pid}`, runTag: 'tag-1',
      starterUserId: 7, serverPid: SERVER_A.pid, serverStartTicks: SERVER_A.startTicks, recordedAt: 1,
    });
  }
  const successor = ledgerFor(SERVER_B, store, { processes });
  assert.equal(successor.stopOrphanRun('caged', 7), 'signalled');
  assert.deepEqual(signals, [[12, 'SIGINT']], 'the CLI inside the cage, never the wrapper or its tool child');
  assert.equal(successor.stopOrphanRun('ambiguous', 7), 'failed');
  assert.equal(signals.length, 1);
});

test('M1: the stop right is decideTurnStop with the stored starter; a non-starter is audited', () => {
  const audits: unknown[] = [];
  const decide = (input: { requesterUserId: unknown; starterUserId: unknown }) => (
    input.requesterUserId === 1 ? { allowed: true, role: 'privileged' as const } : { allowed: false, role: null }
  );
  const authorize = createOrphanStopAuthorizer({
    sharingEnabled: () => true, decide, audit: (...args: unknown[]) => audits.push(args),
  });
  const input = { sessionId: 's1', provider: 'claude', starterUserId: 7 };
  assert.equal(authorize({ ...input, requesterUserId: 7 }), true, 'starter');
  assert.equal(audits.length, 0, 'the starter is not audited');
  assert.equal(authorize({ ...input, requesterUserId: 1 }), true, 'privileged');
  assert.equal(authorize({ ...input, requesterUserId: 9 }), false, 'another member');
  assert.equal(audits.length, 2);
  assert.deepEqual(audits[1], ['shared_turn_stop', 9, {
    sessionId: 's1', starterUserId: 7, role: null, allowed: false, stuck: false, orphanRun: true,
  }]);
  const legacy = createOrphanStopAuthorizer({ sharingEnabled: () => false, decide, audit: (...args: unknown[]) => audits.push(args) });
  assert.equal(legacy({ ...input, requesterUserId: 9 }), true, "flag off: today's gate (any writer)");
  assert.equal(audits.length, 3, 'still audited');
});

test('watcher: one idle per ended session, row removed, never idle while the in-memory probe is true', async () => {
  const store = memoryStore();
  const predecessor = ledgerFor(SERVER_A, store);
  const a = fakeCli();
  const b1 = fakeCli();
  const b2 = fakeCli();
  const dead = fakeCli();
  start(predecessor, a, { sessionId: 'a' });
  start(predecessor, b1, { sessionId: 'b' });
  start(predecessor, b2, { sessionId: 'b' });
  start(predecessor, dead, { sessionId: 'pruned' });
  dead.kill('SIGKILL');
  await exited(dead);
  const idles: string[] = [];
  let inMemoryA = true;
  const watcher = createOrphanRunWatcher({
    ledger: ledgerFor(SERVER_B, store),
    intervalMs: 20,
    isInMemoryActive: (sessionId) => sessionId === 'a' && inMemoryA,
    onIdle: (sessionId) => idles.push(sessionId),
  });
  assert.equal(watcher.start(), 3, 'boot load tracks the three live orphans');
  assert.equal(store.listBySession('pruned').length, 0, 'a dead row is pruned at boot without a frame');
  a.kill('SIGKILL');
  b1.kill('SIGKILL');
  await Promise.all([exited(a), exited(b1)]);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(idles, [], 'a: the in-memory run is live; b: one row is still alive');
  assert.equal(store.listBySession('a').length, 0, 'the ended row is deleted anyway');
  assert.equal(store.listBySession('b').length, 1);
  inMemoryA = false;
  b2.kill('SIGKILL');
  await exited(b2);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(idles, ['b'], 'exactly one idle frame when the last row of b ends');
  assert.equal(store.rows.size, 0);
  assert.equal(watcher.tracked(), 0, 'the set only shrinks; the poller stops when empty');
  watcher.stop();
});

test('procfs port reads the real environ and children of this process tree', () => {
  const cli = fakeCli('tag-proc');
  assert.ok(procfsRunProcesses.children(process.pid).includes(cli.pid!));
  assert.ok(procfsRunProcesses.environ(cli.pid!)?.includes('CCUI_PROCESS_TAG=tag-proc'));
  assert.equal(procfsRunProcesses.executable(cli.pid!), process.execPath);
  assert.equal(procfsRunProcesses.isZombie(cli.pid!), false);
});

test('B-1132: readRunRow returns exactly the row of its key, never a sibling run, and null on a read fault', () => {
  const store = memoryStore();
  const ledger = ledgerFor(SERVER_B, store);
  const first = start(ledger, fakeCli('tag-a'), { runTag: 'tag-a' });
  const second = start(ledger, fakeCli('tag-b'), { runTag: 'tag-b' });
  assert.ok(first && second);
  assert.equal(ledger.readRunRow(first)?.runTag, 'tag-a');
  assert.equal(ledger.readRunRow(second)?.runTag, 'tag-b');
  assert.equal(ledger.readRunRow({ ...first, cliStartTicks: '1' }), null, 'a reused pid is another row');
  assert.equal(ledger.readRunRow(null), null);
  const warnings: unknown[] = [];
  assert.equal(ledgerFor(SERVER_B, brokenStore(), { warn: (...args) => { warnings.push(args); } }).readRunRow(first), null);
  assert.equal(warnings.length, 1);
});
