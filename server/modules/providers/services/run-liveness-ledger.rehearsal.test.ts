/**
 * B-213 Stage 1 — restart rehearsal (review M7), owner terms: "After a restart that cut a
 * reply short, the chat still shows it working and STOP works; when the reply ends the
 * spinner stops."
 *
 * Identity A is a SEPARATE child process (the "previous server"): it opens the same temp
 * SQLite file, spawns a fake CLI with piped stdio, records the run through the real ledger
 * and exits without unregistering — a real orphan: the CLI is re-parented and its stdout
 * pipe is broken, and it keeps appending to its transcript (the fake ignores EPIPE as the
 * real CLI did in the A1 spike). This test process is identity B, the successor, using the
 * production singletons: the REST answer, `orphanRunControl` (wired as the websocket
 * `orphanRuns` port; chat-websocket.orphan-run.test.ts pins that the frame ORs it in),
 * the hard-delete busy check, STOP and the 2 s watcher.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  closeConnection, initializeDatabase, projectsDb, runLivenessDb, sessionsDb, userDb,
} from '@/modules/database/index.js';

import { findBusySessions } from './session-busy.js';
import { readSessionActivity, setSessionLivenessProbes } from './session-activity.service.js';
import {
  createRunLivenessLedger,
  orphanRunControl,
  startOrphanRunWatcher,
} from './run-liveness-ledger.service.js';

const SESSION = '00000009-0000-4000-8000-000000000009';
const LEDGER_URL = pathToFileURL(path.resolve('server/modules/providers/services/run-liveness-ledger.service.ts')).href;

const FAKE_CLI = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const [transcript, toolMarker] = process.argv.slice(1);
process.stdout.on('error', () => {});
const tool = spawn(process.execPath, ['-e', "process.on('SIGINT', () => { require('fs').writeFileSync(" + JSON.stringify(toolMarker) + ", 'tool got SIGINT'); process.exit(1); }); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
let n = 0;
setInterval(() => { fs.appendFileSync(transcript, JSON.stringify({ n: n++ }) + '\\n'); process.stdout.write('line\\n'); }, 50);
process.on('SIGINT', () => { tool.kill('SIGTERM'); process.exit(130); });
`;

const SERVER_A = `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const [fakeCli, transcript, toolMarker, sessionId, ledgerUrl, starter] = process.argv.slice(2);
const { recordRunStart } = await import(ledgerUrl);
const cli = spawn(process.execPath, ['-e', fs.readFileSync(fakeCli, 'utf8'), transcript, toolMarker], {
  stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, CCUI_PROCESS_TAG: 'b213-rehearsal' },
});
cli.stdout.resume();
while (!fs.existsSync(transcript)) await new Promise((r) => setTimeout(r, 20));
const key = recordRunStart({ sessionId, provider: 'claude', cliPid: cli.pid, runTag: 'b213-rehearsal', starterUserId: Number(starter) });
process.stdout.write(JSON.stringify({ cliPid: cli.pid, key, serverPid: process.pid }) + '\\n');
process.exit(0);
`;

const lines = (file: string): number => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isAlive = (pid: number): boolean => existsSync(`/proc/${pid}`) && !readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z');
const ppidOf = (pid: number): number => Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[1]);

async function runServerA(dir: string, starter: number): Promise<{ cliPid: number; serverPid: number; key: unknown }> {
  const fakeCli = path.join(dir, 'fake-cli.cjs');
  const serverA = path.join(dir, 'server-a.mjs');
  writeFileSync(fakeCli, FAKE_CLI);
  writeFileSync(serverA, SERVER_A);
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', serverA, fakeCli,
    path.join(dir, 'transcript.jsonl'), path.join(dir, 'tool-marker'), SESSION, LEDGER_URL, String(starter)], {
    cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout!.on('data', (chunk) => { out += chunk; });
  const code = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(code, 0, 'identity A exited (forced-exit stand-in)');
  return JSON.parse(out.trim().split('\n').at(-1)!);
}

test('restart rehearsal: shows working, STOP interrupts the pid only, one idle when it ends', async (t) => {
  const prevDb = process.env.DATABASE_PATH;
  const dir = mkdtempSync(path.join(tmpdir(), 'b213-rehearsal-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'db.sqlite');
  let cliPid = 0;
  t.after(() => {
    if (cliPid && isAlive(cliPid)) process.kill(cliPid, 'SIGKILL');
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  });
  await initializeDatabase();
  setSessionLivenessProbes({ claude: () => false });
  const STARTER = (userDb.createUser('b213_starter', 'hash', 'user') as { id: number }).id;
  const projectPath = mkdtempSync(path.join(dir, 'project-'));
  projectsDb.createProjectPath(projectPath, 'Rehearsal', STARTER);
  sessionsDb.createSession(SESSION, 'claude', projectPath);

  const a = await runServerA(dir, STARTER);
  cliPid = a.cliPid;
  assert.ok(a.key, 'identity A recorded the run');
  const transcript = path.join(dir, 'transcript.jsonl');
  const before = lines(transcript);
  await sleep(300);
  assert.equal(isAlive(cliPid), true, 'the CLI outlived its server');
  assert.notEqual(ppidOf(cliPid), a.serverPid, 're-parented');
  assert.ok(lines(transcript) > before, 'it keeps writing its transcript with a broken stdout pipe');

  // Identity B (this process): the successor.
  assert.deepEqual(readSessionActivity(SESSION, STARTER), { isProcessing: true }, 'REST: still working');
  assert.equal(orphanRunControl.isAlive(SESSION), true, 'status-frame port: still working');
  assert.deepEqual(findBusySessions([SESSION]), [], 'no busy source before the watcher starts (boot order)');

  const idles: Array<[string, string]> = [];
  const watcher = startOrphanRunWatcher({ isInMemoryActive: () => false, onIdle: (sessionId, provider) => idles.push([sessionId, provider]) });
  t.after(() => watcher.stop());
  assert.equal(watcher.tracked(), 1);
  assert.deepEqual(findBusySessions([SESSION]), [SESSION], 'L3: hard delete refuses while the orphan runs');

  assert.equal(orphanRunControl.stop(SESSION, STARTER + 1000), 'forbidden', 'M1: a non-starter member without rights is refused');
  assert.equal(isAlive(cliPid), true, 'nothing was signalled');
  assert.equal(orphanRunControl.stop(SESSION, STARTER), 'signalled', 'D1: the starter stops it');
  for (let i = 0; i < 50 && isAlive(cliPid); i += 1) await sleep(100);
  assert.equal(isAlive(cliPid), false, 'the fake CLI ended on SIGINT');
  assert.equal(existsSync(path.join(dir, 'tool-marker')), false, 'L5: SIGINT went to the pid only, not its process group');

  for (let i = 0; i < 40 && idles.length === 0; i += 1) await sleep(100);
  await sleep(2200);
  assert.deepEqual(idles, [[SESSION, 'claude']], 'exactly one idle frame for the ended orphan');
  assert.deepEqual(runLivenessDb.listBySession(SESSION), [], 'the row is gone');
  assert.deepEqual(readSessionActivity(SESSION, STARTER), { isProcessing: false }, 'REST: idle again');
  assert.deepEqual(findBusySessions([SESSION]), [], 'hard delete allowed again');
});

test('negative cases on the real table: reused pid, unreadable /proc', async (t) => {
  const prevDb = process.env.DATABASE_PATH;
  const dir = mkdtempSync(path.join(tmpdir(), 'b213-negative-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'db.sqlite');
  const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => {
    live.kill('SIGKILL');
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  });
  await initializeDatabase();
  const STARTER = 1;
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  runLivenessDb.insert({
    sessionId: 'reused', provider: 'claude', bootId, cliPid: live.pid!, cliStartTicks: '1', runTag: null,
    starterUserId: STARTER, serverPid: 999_999_002, serverStartTicks: '1', recordedAt: 1,
  });
  assert.equal(orphanRunControl.isAlive('reused'), false, 'a live pid with other start ticks is not the run');
  assert.equal(orphanRunControl.stop('reused', STARTER), 'not_found', 'and is never signalled');
  const blind = createRunLivenessLedger({
    store: runLivenessDb,
    serverIdentity: () => ({ pid: process.pid, bootId, startTicks: 'x' }),
    authorizeStop: () => true,
    processes: {
      identity: () => null, isZombie: () => false, children: () => [], executable: () => '', environ: () => null,
      signal: () => { throw new Error('must not signal'); },
    },
  });
  assert.equal(blind.isOrphanRunAlive('reused'), false, 'unreadable /proc answers idle');
  assert.equal(blind.stopOrphanRun('reused', STARTER), 'not_found');
});
