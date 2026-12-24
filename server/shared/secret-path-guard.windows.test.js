/** T-2255: a secret file, a service folder or a `.git` folder has no unguarded name on Windows. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { classifySecretPath, containsServiceRoot, findForbiddenProjectRootReason, isSecretPath, resetSecretPathGuardCache } from '@/shared/secret-path-guard.js';
import { resolveWorkspaceProjectAdmission } from '@/modules/database/repositories/project-access.js';
import { validateWorkspacePath } from '@/shared/utils.js';

import { isResolvedPathInsideRootReal, resolveReadPathInProject } from '../utils/path-guard.js';

import { simulateWindows } from './tests/windows-paths.fixture.js';

const PROJECT = 'C:\\Users\\me\\My Project';
const FILES = ['C:\\Users\\me\\.ssh\\id_rsa', 'C:\\Users\\me\\.claude\\projects\\p\\s.jsonl', 'C:\\Users\\me\\AppData\\Nassaj Data\\auth.db',
  'C:\\Service Root\\.env', `${PROJECT}\\.env`, `${PROJECT}\\.git\\config`, `${PROJECT}\\notes.txt`, 'C:\\WINDOWS\\System32'];
const SHORT_NAMES = { 'SSH~1': '.ssh', 'CLAUDE~1': '.claude', 'NASSAJ~1': 'Nassaj Data', 'SERVIC~1': 'Service Root', 'MYPROJ~1': 'My Project', 'ENV~1': '.env', 'GIT~1': '.git' };

function windows(t, env = {}) {
  const saved = { ...process.env };
  Object.assign(process.env, { DATABASE_PATH: 'C:\\Users\\me\\AppData\\Nassaj Data\\auth.db', NASSAJ_SERVICE_SECRET_ROOTS: 'C:\\Service Root', WORKSPACES_ROOT: 'C:\\Users\\me' });
  for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'APPDATA', 'NASSAJ_DESKTOP']) delete process.env[name];
  Object.assign(process.env, env);
  simulateWindows(t, { files: FILES, shortNames: SHORT_NAMES, mapped: { 'Z:': '\\\\localhost\\C$' } });
  resetSecretPathGuardCache();
  t.after(() => { process.env = saved; resetSecretPathGuardCache(); });
}

test('a service secret is recognised by short name, letter case and other spellings', (t) => {
  windows(t);
  for (const target of ['C:\\Users\\me\\SSH~1\\id_rsa', 'c:\\users\\ME\\.SSH\\id_rsa', 'C:\\Users\\me\\.ssh\\new key', 'C:\\Users\\me\\CLAUDE~1\\projects',
    'C:\\Users\\me\\.claude\\Projects\\not yet', 'C:\\Users\\me\\AppData\\NASSAJ~1\\auth.db', 'C:\\Users\\me\\AppData\\NASSAJ~1\\auth.db-wal', 'c:\\users\\me\\appdata\\nassaj data\\AUTH.DB-WAL',
    'C:\\SERVIC~1\\ENV~1', 'c:\\service root\\.ENV', `${PROJECT}\\notes.txt::$DATA`, `${PROJECT}\\.env.`, '\\\\?\\C:\\Users\\me\\.ssh\\id_rsa', '\\\\localhost\\C$\\Users\\me\\.ssh\\id_rsa']) {
    assert.equal(classifySecretPath(target), 'service', target);
  }
  assert.equal(isSecretPath(`${PROJECT}\\ENV~1`), true);
  assert.equal(classifySecretPath(`${PROJECT}\\ENV~1`), 'project');
  assert.equal(classifySecretPath(`${PROJECT}\\notes.txt`), null);
  assert.equal(containsServiceRoot('c:\\SERVIC~1'), true);
});

test('a project root cannot be the home or a secret folder under another name', (t) => {
  windows(t);
  assert.equal(findForbiddenProjectRootReason('c:\\USERS\\ME'), 'home');
  for (const root of ['C:\\Users\\me\\SSH~1', 'c:\\users\\me\\.SSH', 'C:\\Users\\me\\.ssh.', '\\\\?\\C:\\Users\\me\\.ssh']) assert.equal(findForbiddenProjectRootReason(root), 'secret', root);
  assert.equal(findForbiddenProjectRootReason(PROJECT), null);
});

test('a mapped network drive hides nothing: its real path is refused as a root and as a file', async (t) => {
  windows(t);
  assert.equal(findForbiddenProjectRootReason('Z:\\Users\\me\\.ssh'), 'secret');
  assert.equal(classifySecretPath('Z:\\Users\\me\\.ssh\\id_rsa'), 'service');
  assert.equal(isSecretPath('Z:\\Users\\me\\notes.txt'), true);
  process.env.WORKSPACES_ROOT = 'Z:\\work';
  assert.equal((await validateWorkspacePath('Z:\\work\\a')).valid, false);
  assert.equal(resolveWorkspaceProjectAdmission('Z:\\work\\a', 1).resolvedPath, null);
});

test('reads and writes below a project refuse the other names of a secret and of `.git`', async (t) => {
  windows(t);
  const read = async (name) => { const verdict = await resolveReadPathInProject(PROJECT, name); return verdict.valid || verdict.code; };
  const write = (name) => isResolvedPathInsideRootReal(PROJECT, `${PROJECT}\\${name}`, { allowProjectSecretFiles: true, refuseGitDir: true });
  assert.equal(await read('notes.txt'), true);
  for (const name of ['ENV~1', '.ENV']) assert.equal(await read(name), 'SECRET_CONFIRMATION_REQUIRED', name);
  for (const name of ['GIT~1\\config', '.GIT\\config']) assert.equal(await read(name), 'GIT_DIR', name);
  assert.equal(await read('notes.txt::$DATA'), 'ENOENT');
  assert.equal(write('new.txt'), true);
  for (const name of ['GIT~1\\hooks\\new', '.GIT\\hooks\\new', '.git::$INDEX_ALLOCATION\\hooks\\new', '.git.\\hooks\\new', 'notes.txt::$DATA', 'notes.txt ']) assert.equal(write(name), false, name);
  assert.equal(isResolvedPathInsideRootReal('C:\\Users\\me\\MYPROJ~1', 'c:\\users\\me\\my project\\new.txt'), true);
});

test('a workspace is inside the allowed root in any case, never in a system folder or on another name', async (t) => {
  windows(t);
  const verdict = async (target) => (await validateWorkspacePath(target)).valid;
  assert.equal(await verdict(PROJECT), true);
  assert.equal(await verdict('c:\\users\\me\\MYPROJ~1'), true);
  for (const target of [`${PROJECT}.\\x`, `${PROJECT}\\.git::$INDEX_ALLOCATION`]) assert.equal(await verdict(target), false, target);
  process.env.WORKSPACES_ROOT = 'C:\\';
  assert.equal(await verdict(PROJECT), true, 'a drive is a usable workspace root');
  for (const target of ['c:\\windows\\System32', 'C:\\WINDOWS', `${PROJECT}\\GIT~1`, `${PROJECT}\\.git::$INDEX_ALLOCATION`, `${PROJECT}.\\x`, '\\\\localhost\\C$\\Users\\me', '\\\\.\\C:\\Users']) {
    assert.equal(await verdict(target), false, target);
  }
});

test('the data folder of the app and every folder above it cannot be a project, and its logs stay closed', (t) => {
  windows(t, { NASSAJ_DESKTOP: '1', DATABASE_PATH: 'D:\\Profiles\\one\\data\\auth.db', APPDATA: 'E:\\Roaming' });
  for (const folder of ['D:\\Profiles\\one', 'd:\\profiles\\ONE\\logs', 'D:\\Profiles', 'D:\\', 'E:\\Roaming\\Nassaj', 'e:\\roaming',
    'C:\\Users\\me\\AppData\\Roaming\\nassaj', 'C:\\Users\\me\\AppData']) {
    assert.equal(findForbiddenProjectRootReason(folder), 'secret', folder);
  }
  assert.equal(classifySecretPath('D:\\Profiles\\one\\logs\\server.log'), 'service');
  for (const folder of ['D:\\Profiles\\two', 'E:\\Roaming\\Nassaj2', PROJECT]) assert.equal(findForbiddenProjectRootReason(folder), null, folder);
});

test('a server that is not the desktop edition keeps the folder of its database as it was', (t) => {
  windows(t, { DATABASE_PATH: 'D:\\Profiles\\one\\data\\auth.db' });
  assert.equal(findForbiddenProjectRootReason('D:\\Profiles\\one'), null);
});
