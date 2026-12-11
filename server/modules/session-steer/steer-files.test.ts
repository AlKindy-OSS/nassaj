/**
 * Steer file attachments: every client file reference is resolved by NAME inside
 * the session's own project inbox and refused unless it is a real regular file
 * there. Paths, climbs, symlink escapes and another project's inbox never resolve.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach, mock } from 'node:test';

import { resolveSteerFiles } from './steer-files.js';

const MAX = 1024;
let base = '';
let projectA = '';
let projectB = '';

async function inboxFile(project: string, name: string, body = 'data'): Promise<string> {
  const inbox = path.join(project, '.nassaj-uploads', 'inbox');
  await mkdir(inbox, { recursive: true });
  await writeFile(path.join(inbox, name), body);
  return realpath(path.join(inbox, name));
}

beforeEach(async () => {
  base = await mkdtemp(path.join(process.env.NASSAJ_TEST_TMP || tmpdir(), 'steer-files-'));
  projectA = path.join(base, 'a');
  projectB = path.join(base, 'b');
  await mkdir(projectA);
  await mkdir(projectB);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

test('a valid inbox name resolves to its real path note and a {name,size} ref', async () => {
  const real = await inboxFile(projectA, 'report.pdf', 'hello');
  const second = await inboxFile(projectA, 'data_1-a3f9.csv', 'x,y');
  const result = resolveSteerFiles(projectA, [{ name: 'report.pdf', path: '/etc/passwd' }, { name: 'data_1-a3f9.csv' }], MAX);
  assert.ok(result);
  assert.equal(result.note, `\n\n[Files provided at the following paths:]\n1. ${real}\n2. ${second}`,
    'the same note a normal prompt gets; a client-sent path is ignored');
  assert.deepEqual(result.files, [{ name: 'report.pdf', size: 5 }, { name: 'data_1-a3f9.csv', size: 3 }]);
});

test('names that are paths, climbs or outside the upload alphabet are refused', async () => {
  await inboxFile(projectA, 'ok.txt');
  await writeFile(path.join(projectA, 'secret.txt'), 'top');
  for (const name of ['../secret.txt', '../../a/secret.txt', '/etc/passwd', '.nassaj-uploads/inbox/ok.txt',
    'inbox/ok.txt', '..', '.', 'a\\b.txt', 'ok.txt\0', '', ' ok.txt', 'x'.repeat(256)]) {
    assert.equal(resolveSteerFiles(projectA, [{ name }], MAX), null, `refused: ${JSON.stringify(name)}`);
  }
  assert.equal(resolveSteerFiles(projectA, ['ok.txt'], MAX), null, 'a bare string is not a ref');
  assert.equal(resolveSteerFiles(projectA, [{ name: 'ok.txt' }, null], MAX), null, 'one bad ref refuses all');
});

test('a symlink inside the inbox that leads out of it is refused', async () => {
  await inboxFile(projectA, 'ok.txt');
  const outside = path.join(base, 'outside.txt');
  await writeFile(outside, 'secret');
  await symlink(outside, path.join(projectA, '.nassaj-uploads', 'inbox', 'link.txt'));
  assert.equal(resolveSteerFiles(projectA, [{ name: 'link.txt' }], MAX), null);
});

test('a symlinked inbox that escapes the project is refused', async () => {
  const elsewhere = path.join(base, 'elsewhere');
  await mkdir(elsewhere);
  await writeFile(path.join(elsewhere, 'x.txt'), 'x');
  await mkdir(path.join(projectA, '.nassaj-uploads'), { recursive: true });
  await symlink(elsewhere, path.join(projectA, '.nassaj-uploads', 'inbox'));
  assert.equal(resolveSteerFiles(projectA, [{ name: 'x.txt' }], MAX), null);
});

test("another project's inbox file never resolves for this session's project", async () => {
  await inboxFile(projectB, 'theirs.txt');
  await mkdir(path.join(projectA, '.nassaj-uploads', 'inbox'), { recursive: true });
  assert.equal(resolveSteerFiles(projectA, [{ name: 'theirs.txt' }], MAX), null);
  assert.ok(resolveSteerFiles(projectB, [{ name: 'theirs.txt' }], MAX), 'it does resolve for its own project');
});

test('missing files, directories, oversize files, bad counts and no project are refused', async () => {
  await inboxFile(projectA, 'ok.txt', 'four');
  await mkdir(path.join(projectA, '.nassaj-uploads', 'inbox', 'dir.d'));
  assert.equal(resolveSteerFiles(projectA, [{ name: 'gone.txt' }], MAX), null, 'nonexistent');
  assert.equal(resolveSteerFiles(projectA, [{ name: 'dir.d' }], MAX), null, 'directory');
  assert.equal(resolveSteerFiles(projectA, [{ name: 'ok.txt' }], 3), null, 'larger than the attachment limit');
  assert.equal(resolveSteerFiles(projectA, [], MAX), null, 'empty list');
  assert.equal(resolveSteerFiles(projectA, Array.from({ length: 21 }, () => ({ name: 'ok.txt' })), MAX), null,
    'more than the upload endpoint accepts');
  assert.equal(resolveSteerFiles(null, [{ name: 'ok.txt' }], MAX), null, 'session without a project');
  assert.equal(resolveSteerFiles('', [{ name: 'ok.txt' }], MAX), null);
});

test('a repeated name is attached once', async () => {
  await inboxFile(projectA, 'ok.txt');
  const result = resolveSteerFiles(projectA, [{ name: 'ok.txt' }, { name: 'ok.txt' }], MAX);
  assert.deepEqual(result?.files, [{ name: 'ok.txt', size: 4 }]);
});

test('B-1931: the project root and the inbox are realpath-resolved once per call, not once per file', async () => {
  for (const name of ['a.txt', 'b.txt', 'c.txt']) await inboxFile(projectA, name);
  const spy = mock.method(fs, 'realpathSync');
  try {
    const result = resolveSteerFiles(projectA, [{ name: 'a.txt' }, { name: 'b.txt' }, { name: 'c.txt' }], MAX);
    assert.equal(result?.files.length, 3);
    assert.equal(spy.mock.callCount(), 2 + 3, 'root + inbox once, then one per file');
  } finally {
    spy.mock.restore();
  }
});
