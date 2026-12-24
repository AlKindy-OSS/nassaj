/**
 * ADR-275 S5 on REAL programs: agy and Codex never change version from a member's launch, and the
 * button brings the newest one, puts the old one back when the new one fails its check, and leaves
 * an open terminal working.
 *
 * Opt-in and online (the vendors' own updaters download the newest release). Nothing touches a real
 * install or a real home: each test runs in its own /var/tmp world. Give it OLD official builds:
 *   NASSAJ_TEST_AGY_OLD_BINARY=<an older agy, from the vendor's release archive>
 *   NASSAJ_TEST_CODEX_OLD_RELEASE=<releases/<v> of a scratch install.sh run with CODEX_RELEASE=<v>>
 *   TMPDIR=/var/tmp node scripts/run-isolated-node-tests.mjs server <this file>
 */

// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import pty from 'node-pty';

import { initializeDatabase } from '@/modules/database/index.js';
import { codexShellCommand } from '@/shared/codex-executable.js';
import { HARNESS_UPDATER_OFF_ENV } from '@/shared/harness-updater-switches.js';

import { isVersionAdvance, parseVersionOutput } from './descriptors.js';
import { defaultRunVersion, runHarnessUpdateCommand } from './run-command.js';
import { removeFixture } from './snapshot/__tests__/fixtures.js';
import { hashFile } from './snapshot/durable-fs.js';
import { _setSnapshotRuntimeOverrides } from './snapshot-runtime.js';
import { _setSharedSpawnLedger } from './spawn-ledger.js';
import { _awaitHarnessJob, getHarnessUpdateJob, startHarnessUpdate } from './update.service.js';
import { makeWorld, type World } from './__tests__/harness-world.js';

const AGY = process.env.NASSAJ_TEST_AGY_OLD_BINARY?.trim() || '';
const CODEX = process.env.NASSAJ_TEST_CODEX_OLD_RELEASE?.trim() || '';
const AGY_OFF = HARNESS_UPDATER_OFF_ENV.antigravity;
/** Longer than the vendor's updater needs to replace the binary (measured: under 30 s). */
const UPDATER_WINDOW_MS = 90_000;
let w: World;
const terminals: pty.IPty[] = [];

before(async () => {
  await initializeDatabase();
});

beforeEach(() => {
  w = makeWorld();
  _setSnapshotRuntimeOverrides({ ...w.rt, runVersion: defaultRunVersion, runCommand: runHarnessUpdateCommand });
  _setSharedSpawnLedger(w.ledger);
});

afterEach(async () => {
  for (const terminal of terminals.splice(0)) terminal.kill('SIGKILL');
  await sleep(500);
  removeFixture(w.root);
});

after(() => {
  _setSnapshotRuntimeOverrides(null);
  _setSharedSpawnLedger(null);
});

const childEnv = (extra: Record<string, string> = {}) => (
  { PATH: '/usr/bin:/bin', HOME: w.home, TERM: 'xterm-256color', LANG: 'C.UTF-8', ...extra });

/** An interactive program in a terminal; `alive` presses a key and waits for the screen to answer. */
function openTerminal(line: string, extra?: Record<string, string>) {
  const terminal = pty.spawn('bash', ['--noprofile', '--norc', '-c', `exec ${line}`], {
    cwd: w.home, env: childEnv(extra), cols: 120, rows: 40,
  });
  terminals.push(terminal);
  let output = '';
  let exited = false;
  terminal.onData((data) => {
    output += data;
    if (data.includes('\u001b[6n')) terminal.write('\u001b[1;1R');
    if (data.includes('\u001b[c')) terminal.write('\u001b[?62;c');
  });
  terminal.onExit(() => { exited = true; });
  const alive = async () => {
    const seen = output.length;
    terminal.write('\u001b[B');
    for (let i = 0; i < 50 && output.length === seen; i += 1) await sleep(100);
    return !exited && output.length > seen;
  };
  return { alive, text: () => output };
}

interface Tool {
  id: 'antigravity' | 'codex';
  /** Installs the old build at the measured path and returns the launcher. */
  install(): string;
  /** The interactive screen exactly as a Nassaj terminal starts it. */
  terminal(binary: string): ReturnType<typeof openTerminal>;
}

const agy: Tool = {
  id: 'antigravity',
  install: () => {
    const binary = path.join(w.home, '.local', 'bin', 'agy');
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.copyFileSync(AGY, binary, fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(binary, 0o755);
    return binary;
  },
  terminal: (binary) => openTerminal(`'${binary}'`, AGY_OFF),
};

const codexHome = () => path.join(w.home, '.codex');
const memberCodexHome = () => path.join(w.home, 'member');

const codex: Tool = {
  id: 'codex',
  install: () => {
    const standalone = path.join(codexHome(), 'packages', 'standalone');
    const release = path.join(standalone, 'releases', path.basename(CODEX));
    fs.cpSync(CODEX, release, { recursive: true });
    fs.symlinkSync(release, path.join(standalone, 'current'));
    const binary = path.join(w.home, '.local', 'bin', 'codex');
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.mkdirSync(memberCodexHome());
    fs.symlinkSync(path.join(standalone, 'current', 'bin', 'codex'), binary);
    return binary;
  },
  terminal: (binary) => openTerminal(
    codexShellCommand({ executablePath: fs.realpathSync(binary) }), { CODEX_HOME: memberCodexHome() }),
};

const digest = (binary: string) => hashFile(fs.realpathSync(binary)).sha256;
const versionOf = async (binary: string) => parseVersionOutput(await defaultRunVersion(binary, ['--version']))!;

async function pressUpdate(id: string) {
  const job = await startHarnessUpdate(id, { userId: 1 });
  await _awaitHarnessJob(job.jobId);
  return getHarnessUpdateJob(job.jobId)!;
}

/** Polls until the installed bytes differ from `before`, or the window ends. */
async function changedWithin(binary: string, before: string): Promise<boolean> {
  for (const end = Date.now() + UPDATER_WINDOW_MS; Date.now() < end; await sleep(3_000)) {
    if (fs.existsSync(binary) && digest(binary) !== before) return true;
  }
  return false;
}

for (const [tool, given] of [[agy, AGY], [codex, CODEX]] as const) {
  const skip = given && fs.existsSync(given) ? false : `give an old official ${tool.id} build to run`;

  test(`${tool.id}: the button brings the newest version and an open terminal keeps working`, { skip }, async () => {
    const binary = tool.install();
    const from = await versionOf(binary);
    const open = tool.terminal(binary);
    await sleep(8_000);
    assert.ok(await open.alive(), `the old version runs: ${open.text().slice(-300)}`);
    const job = await pressUpdate(tool.id);
    assert.equal(job.status, 'succeeded', JSON.stringify({ error: job.error, log: job.log }));
    assert.ok(isVersionAdvance(from, await versionOf(binary)), 'a newer version is installed');
    assert.ok(await open.alive(), `the open terminal still answers: ${open.text().slice(-300)}`);
    const next = tool.terminal(binary);
    await sleep(8_000);
    assert.ok(await next.alive(), 'a new terminal opens on the new version');
  });

  test(`${tool.id}: a new version that fails its check is taken out and the old one works`, { skip }, async () => {
    const binary = tool.install();
    const old = digest(binary);
    const from = await versionOf(binary);
    let refused = 0;
    _setSnapshotRuntimeOverrides({
      ...w.rt, runCommand: runHarnessUpdateCommand,
      runVersion: async (cmd, args) => {
        if (digest(cmd) === old) return defaultRunVersion(cmd, args);
        refused += 1;
        return null;
      },
    });
    const open = tool.terminal(binary);
    await sleep(8_000);
    const job = await pressUpdate(tool.id);
    assert.equal(job.status, 'rolled_back', JSON.stringify({ error: job.error, log: job.log }));
    assert.ok(refused > 0, 'the new version was really installed and checked');
    assert.equal(digest(binary), old);
    assert.equal(await versionOf(binary), from);
    assert.ok(await open.alive(), 'the open terminal still answers');
  });
}

const noAgy = AGY ? false : 'give an old official agy build to run';

test('agy: without the switch one model list replaces the program; with it nothing does', { skip: noAgy }, async () => {
  const binary = agy.install();
  const old = digest(binary);
  openTerminal(`'${binary}' models`, AGY_OFF);
  agy.terminal(binary);
  assert.equal(await changedWithin(binary, old), false, 'the switch holds for the model list and the screen');
  openTerminal(`'${binary}' models`);
  assert.equal(await changedWithin(binary, old), true, 'the check above can fail: the updater is real');
});

const noCodex = CODEX ? false : 'give an old official Codex release to run';

test('codex: a Nassaj terminal neither looks for updates nor starts the server that updates itself', { skip: noCodex }, async () => {
  const binary = codex.install();
  // Signed in, or Codex would not start its background server. The key is a placeholder; no message is sent.
  fs.writeFileSync(path.join(memberCodexHome(), 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'placeholder-not-a-key' }), { mode: 0o600 });
  codex.terminal(binary);
  await sleep(25_000);
  const left = fs.readdirSync(memberCodexHome());
  assert.ok(left.includes('state_5.sqlite'), `the screen really ran: ${left.join(' ')}`);
  assert.deepEqual(left.filter((name) => ['version.json', 'packages', 'app-server-daemon'].includes(name)), []);
});

test('codex: the same screen without the switch does look for updates', { skip: noCodex }, async () => {
  const binary = codex.install();
  openTerminal(`'${binary}'`, { CODEX_HOME: memberCodexHome() }); // not signed in: no background server
  await sleep(25_000);
  assert.ok(fs.existsSync(path.join(memberCodexHome(), 'version.json')));
});
