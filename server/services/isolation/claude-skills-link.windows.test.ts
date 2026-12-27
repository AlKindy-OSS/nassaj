/**
 * B-2243: switching between shared and private skills on Windows, which has no /proc to look for running sessions
 * and may refuse a rename over a junction. Windows is simulated; the database, the folders and the processes are real.
 */
// FIRST import: HOME becomes a sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, mock, test, type TestContext } from 'node:test';

import { closeConnection, harnessFilesModeDb, initializeDatabase, userDb } from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/no-unknown -- shared Windows simulation of the platform tests.
import { onSimulatedWindows } from '@/platform/__tests__/simulated-windows.js';
import { activateDesktopProfile } from '@/platform/desktop-profile.js';
// eslint-disable-next-line boundaries/no-unknown -- how the server starts Claude on Windows.
import { windowsClaudeRun } from '@/platform/windows-claude-process.js';

import { holdClaudeHome } from './claude-homes-in-use.js';
import { reconcileClaudeSkillsLink } from './claude-skills-link.js';
import { prepareEnginePinConfigDir } from './engine-pin-config-dir.js';
import { PRIVATE_SKILLS_FLAG } from './harness-files-mode.js';
import { hasLiveClaudeSession } from './live-claude-sessions.js';
import { privateSkillsStoreRoot } from './private-skills-store.js';

const shared = path.join(os.homedir(), '.claude', 'skills');
let userId = 0;
let claudeHome = '';
let link = '';

/** Windows may refuse to rename over a junction, which Linux replaces. */
function refuseRenameOverLink() {
  const renameSync = fs.renameSync.bind(fs);
  return mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (fs.lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink()) throw Object.assign(new Error('EPERM: rename'), { code: 'EPERM' });
    renameSync(from, to);
  });
}

async function onWindows<T>(work: () => T | Promise<T>): Promise<T> {
  const refusing = refuseRenameOverLink();
  try {
    return await onSimulatedWindows(work) as T;
  } finally {
    refusing.mock.restore();
  }
}
const reconcile = () => onWindows(() => reconcileClaudeSkillsLink(userId));
const choose = (mode: 'shared' | 'private') => harnessFilesModeDb.setStoredMode(userId, mode);

before(async () => {
  process.env.DATABASE_PATH = path.join(os.homedir(), 'data', 'auth.db');
  process.env[PRIVATE_SKILLS_FLAG] = '1';
  await initializeDatabase();
  const created = userDb.createUser('windows_owner', 'hash', 'user') as { id: number };
  userDb.setRole(created.id, 'owner');
  userId = created.id;
  claudeHome = path.join(os.homedir(), '.nassaj-users', String(userId), '.claude');
  link = path.join(claudeHome, 'skills');
  for (const folder of [path.join(shared, 'alpha'), claudeHome]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(shared, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: test\n---\n');
});
after(() => {
  closeConnection();
  delete process.env[PRIVATE_SKILLS_FLAG];
});
beforeEach(() => {
  fs.rmSync(link, { force: true });
  fs.symlinkSync(shared, link, 'junction');
  choose('private');
});

// First: the profile cannot be switched off again.
test('a process that is not the one server of this computer cannot know, so the switch waits', async () => {
  assert.equal(await reconcile(), 'deferred-live-session');
  assert.equal(fs.readlinkSync(link), shared);
  activateDesktopProfile({ dataLock: null });
});

test('with nothing running the switch takes effect at once, there and back', async () => {
  assert.equal(await reconcile(), 'repointed');
  assert.equal(fs.readlinkSync(link), privateSkillsStoreRoot(userId, 'claude'));
  assert.ok(fs.existsSync(path.join(link, 'alpha', 'SKILL.md')));
  choose('shared');
  assert.equal(await reconcile(), 'repointed');
  assert.equal(fs.readlinkSync(link), shared);
  assert.deepEqual(fs.readdirSync(claudeHome), ['skills'], 'nothing is left beside the link');
  assert.ok(fs.existsSync(path.join(privateSkillsStoreRoot(userId, 'claude'), 'alpha', 'SKILL.md')), 'the private skills stay');
});

/** Starts an idle process the way Claude is started on Windows, and ends it with the test at the latest. */
const startClaude = (t: TestContext, home: string, signal = new AbortController().signal) => onSimulatedWindows(async () => {
  const child = windowsClaudeRun().spawn({
    command: process.execPath, args: ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000);"],
    env: { ...process.env, CLAUDE_CONFIG_DIR: home }, signal,
  });
  t.after(() => { child.kill('SIGKILL'); });
  await once(child.stdout, 'data');
  return child;
});
const end = async (child: Awaited<ReturnType<typeof startClaude>>) => {
  child.kill('SIGKILL');
  await once(child, 'exit');
};

test('a running Claude of this member holds the switch back until it ended; one of another member does not', async (t) => {
  const own = await startClaude(t, claudeHome);
  assert.equal(await reconcile(), 'deferred-live-session');
  assert.equal(fs.readlinkSync(link), shared);
  const other = await startClaude(t, path.join(os.homedir(), '.nassaj-users', '999', '.claude'));
  await end(own);
  assert.equal(await reconcile(), 'repointed');
  await end(other);
});

test('a Claude in a folder derived from this member\'s (engine pin) holds the switch back too', async (t) => {
  const derived = await onWindows(() => prepareEnginePinConfigDir({ CLAUDE_CONFIG_DIR: claudeHome, HOME: os.homedir() }));
  assert.notEqual(derived, claudeHome);
  const child = await startClaude(t, derived);
  assert.equal(await reconcile(), 'deferred-live-session');
  assert.equal(fs.readlinkSync(link), shared);
  await end(child);
  assert.equal(await reconcile(), 'repointed');
});

test('a stop reports an error while Claude still runs, and that alone releases nothing', async (t) => {
  const stop = new AbortController();
  const child = await startClaude(t, claudeHome, stop.signal);
  await onSimulatedWindows(async () => {
    let heldAtError: boolean | undefined;
    child.once('error', () => { heldAtError = hasLiveClaudeSession(claudeHome); });
    const exited = new Promise((resolve) => { child.once('exit', resolve); });
    stop.abort();
    await exited;
    assert.equal(heldAtError, true);
    assert.equal(hasLiveClaudeSession(claudeHome), false);
  });
});

test('a Claude that could not start holds nothing back', async () => {
  await onSimulatedWindows(async () => {
    const child = windowsClaudeRun().spawn({
      command: path.join(os.homedir(), 'missing.exe'), args: [], env: { CLAUDE_CONFIG_DIR: claudeHome }, signal: new AbortController().signal,
    });
    await once(child, 'error');
  });
  assert.equal(await reconcile(), 'repointed');
});

test('every holder counts once, also when it lets go twice or spells the folder differently', () => onSimulatedWindows(() => {
  const first = holdClaudeHome(claudeHome);
  const second = holdClaudeHome(`${claudeHome.toUpperCase()}${path.sep}`);
  first();
  first();
  assert.equal(hasLiveClaudeSession(claudeHome), true);
  second();
  assert.equal(hasLiveClaudeSession(claudeHome), false);
  holdClaudeHome(undefined)();
}));

test('Linux keeps asking the process table', () => {
  const release = holdClaudeHome(claudeHome);
  assert.equal(hasLiveClaudeSession(claudeHome), false, 'no process of this home runs, whatever was noted');
  release();
});
