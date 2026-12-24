/** Verify both destructive file actions against identically named files in isolated worktrees. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import express from 'express';

import { bindSessionWorkspace, createSessionWorkspace } from '@/modules/session-workspaces/index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-mutation-test-'));
const project = 'sample';
const sessionId = 'session-files';
let principalId = 7;
let current = true;
let role = 'user';

// ADR-282: the write gate looks for projects around and inside the files; this database has none.
const { initializeDatabase } = await import('@/modules/database/init-db.js');
await initializeDatabase();

mock.module('@/modules/database/index.js', { namedExports: {
  projectsDb: {
    getProjectPathById: () => root,
    isProjectWritableByUser: (id: string, user: number) => id === project && [7, 8].includes(user),
  },
  githubTokensDb: {}, userDb: {},
} });
mock.module('@/claude-sdk.js', { namedExports: { queryClaudeSDK: async () => undefined } });
mock.module('@/services/isolation/credential-gate.js', {
  namedExports: { admitCredentialTurn: () => null, credentialNotLinkedPayload: () => null },
});
const router = (await import('./git.js')).default;
const app = express().use(express.json()).use((req, _res, next) => {
  Object.assign(req, { user: { id: principalId, role }, assertCurrentIdentity: () => current });
  next();
}).use('/api/git', router);
const server = app.listen(0, '127.0.0.1');
await new Promise<void>(resolve => server.once('listening', resolve));
after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});
const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
git('init', '-b', 'main');
fs.writeFileSync(path.join(root, 'same.txt'), 'base');
git('add', 'same.txt');
git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.test', 'commit', '-m', 'test: fixture');
const launch = { projectPath: root, launchKey: 'launch-files', principalId };
createSessionWorkspace(launch);
const { cwd, generation } = bindSessionWorkspace({ ...launch, sessionId });
const scope = { sessionId, generation };

async function post(route: string, extra: Record<string, unknown>) {
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/api/git/${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project, ...extra }),
  });
  await res.text();
  return res.status;
}

for (const [route, file] of [['discard', 'same.txt'], ['delete-untracked', 'new.txt']]) {
  test(`${route}: a scoped request never changes the project copy`, async () => {
    const other = path.join(root, file);
    const shown = path.join(cwd, file);
    fs.writeFileSync(other, 'root edit');
    fs.writeFileSync(shown, 'overlay edit');
    const scopedRoute = route + '-session-overlay';
    const body = { ...scope, file };
    const legacyStatus = await post(route, body);
    assert.equal(fs.readFileSync(other, 'utf8'), 'root edit');
    assert.equal(legacyStatus, 400);
    assert.equal(await post(scopedRoute, { file }), 400);
    assert.equal(await post(scopedRoute, { sessionId, file }), 400);
    assert.equal(await post(scopedRoute, { ...body, generation: 'old' }), 409);
    principalId = 8;
    assert.equal(await post(scopedRoute, body), 404);
    principalId = 9;
    assert.equal(await post(scopedRoute, body), 404);
    principalId = 7;
    current = false;
    assert.equal(await post(scopedRoute, body), 409);
    current = true;
    assert.equal(fs.readFileSync(shown, 'utf8'), 'overlay edit');
    assert.equal(await post(scopedRoute, body), 200);
    assert.equal(fs.readFileSync(other, 'utf8'), 'root edit');
    if (route === 'discard') assert.equal(fs.readFileSync(shown, 'utf8'), 'base');
    else assert.equal(fs.existsSync(shown), false);
    assert.equal(await post(route, { file }), 200);
  });
}

test('noncanonical paths and missing sessions are refused', async () => {
  fs.writeFileSync(path.join(cwd, 'same.txt'), 'keep');
  const status = await post('discard-session-overlay', { ...scope, file: 'same.txt/../same.txt' });
  assert.equal(status, 400);
  assert.equal(fs.readFileSync(path.join(cwd, 'same.txt'), 'utf8'), 'keep');
  const missing = await post('discard-session-overlay', { ...scope, sessionId: 'missing', file: 'same.txt' });
  assert.equal(missing, 404);
});

test('the route inventory classifies both actions as project writes', () => {
  const catalog = new URL('../modules/projects/tests/project-route-classification.json', import.meta.url);
  const classification = JSON.parse(fs.readFileSync(catalog, 'utf8'));
  for (const action of ['discard', 'delete-untracked']) {
    assert.equal(classification[`POST /api/git/${action}-session-overlay`]?.class, 'project');
  }
});

test('discard of a directory never restores unrelated tracked edits beneath it', async () => {
  const dir = path.join(cwd, 'stuff');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'nested.txt');
  fs.writeFileSync(file, 'first');
  execFileSync('git', ['-C', cwd, 'add', 'stuff/nested.txt']);
  fs.writeFileSync(file, 'later');
  const result = await post('discard-session-overlay', { ...scope, file: 'stuff' });
  assert.equal(result, 409);
  assert.equal(fs.readFileSync(file, 'utf8'), 'later');
});

for (const route of ['discard', 'delete-untracked']) {
  test(`${route}: vanished project path cannot fall back to a nested namesake`, async () => {
    const file = route + '-missing.txt';
    const nested = path.join(root, 'nested', file);
    fs.mkdirSync(path.dirname(nested), { recursive: true });
    fs.writeFileSync(nested, 'first');
    if (route === 'discard') git('add', 'nested/' + file);
    fs.writeFileSync(nested, 'later');
    const result = await post(route, { file });
    assert.equal(result, 400);
    assert.equal(fs.readFileSync(nested, 'utf8'), 'later');
  });
}

test('discard refuses a path which became untracked', async () => {
  const file = 'once-tracked.txt';
  fs.writeFileSync(path.join(root, file), 'preserve');
  assert.equal(await post('discard', { file }), 409);
  assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'preserve');
});

test('deletion rejects an untracked file replaced by a directory or the reverse', async () => {
  const file = 'replacement';
  const dir = path.join(root, file);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'preserve');
  assert.equal(await post('delete-untracked', { file }), 409);
  assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'preserve');
  assert.equal(await post('delete-untracked', { file: file + '/' }), 200);
  fs.writeFileSync(dir, 'preserve');
  assert.equal(await post('delete-untracked', { file: file + '/' }), 409);
  assert.equal(fs.readFileSync(dir, 'utf8'), 'preserve');
});

async function postBody(route: string, extra: Record<string, unknown>) {
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/api/git/${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project, ...extra }),
  });
  return { status: res.status, body: await res.json() as { code?: string } };
}

test('deleting an untracked folder refuses when it holds git-ignored files (B-2030)', async () => {
  const dir = path.join(root, 'holds-ignored');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\n');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=keep');
  fs.writeFileSync(path.join(dir, 'visible.txt'), 'shown');
  const result = await postBody('delete-untracked', { file: 'holds-ignored/' });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'UNTRACKED_FOLDER_HAS_IGNORED_FILES');
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'SECRET=keep');
  assert.equal(fs.existsSync(path.join(dir, 'visible.txt')), true);
});

test('a plain untracked folder without ignored files is still deleted (B-2030)', async () => {
  const dir = path.join(root, 'plain-folder');
  fs.mkdirSync(path.join(dir, 'inner'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'inner', 'a.txt'), 'gone');
  assert.equal(await post('delete-untracked', { file: 'plain-folder/' }), 200);
  assert.equal(fs.existsSync(dir), false);
});

test('discard restores a staged deletion in the working tree and the index (B-2030)', async () => {
  const file = 'staged-gone.txt';
  fs.writeFileSync(path.join(root, file), 'committed');
  git('add', file);
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.test', 'commit', '-m', 'test: staged');
  git('rm', '-q', file);
  assert.equal(await post('discard', { file }), 200);
  assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'committed');
  assert.equal(git('status', '--porcelain', '--', file).toString(), '');
});

test('a member cannot delete an untracked secrets file or its folder; an admin can (B-2125)', async () => {
  for (const [base, route, extra] of [[root, 'delete-untracked', {}],
    [cwd, 'delete-untracked-session-overlay', scope]] as const) {
    fs.mkdirSync(path.join(base, 'conf', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(base, 'conf', 'deep', '.env'), 'KEY=plain');
    fs.writeFileSync(path.join(base, '.env.local'), 'KEY=plain');
    fs.writeFileSync(path.join(base, 'copy.txt'), 'SQLite format 3\0 a renamed database');
    role = 'user';
    // Secret by name: the path guard already refuses it for every role.
    assert.notEqual(await post(route, { ...extra, file: '.env.local' }), 200);
    assert.equal(fs.existsSync(path.join(base, '.env.local')), true);
    for (const file of ['conf/', 'copy.txt']) {
      role = 'user';
      assert.equal(await post(route, { ...extra, file }), 403, `${route} ${file}`);
      assert.equal(fs.existsSync(path.join(base, file)), true);
      role = 'admin';
      assert.equal(await post(route, { ...extra, file }), 200, `${route} ${file} as admin`);
    }
  }
  role = 'user';
});
