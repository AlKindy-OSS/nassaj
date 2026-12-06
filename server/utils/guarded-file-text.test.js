/**
 * B-1644: the JSON file-read route must never buffer a file larger than the
 * inspection cap. The route serves only the bytes the guard already inspected
 * and refuses anything else with a clear code, without reading the file.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, rm, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { execFileSync } from 'node:child_process';
import {
  MAX_INSPECTED_FILE_BYTES, NOT_A_REGULAR_FILE_GUARD_CODE, openReadableProjectFile,
} from './path-guard.js';
import { FILE_TOO_LARGE_CODE, guardedFileText } from './guarded-file-text.js';

const INDEX_SOURCE = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js'), 'utf8');

async function withProject(run) {
  const root = await mkdtemp(path.join('/var/tmp', 'b1644-'));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

/** Opens `name` under `root` through the real guard and returns guardedFileText's verdict. */
async function verdictFor(root, name) {
  const guard = await openReadableProjectFile(root, name, {});
  assert.equal(guard.valid, true);
  let readFileCalls = 0;
  const original = guard.handle.readFile.bind(guard.handle);
  guard.handle.readFile = (...args) => { readFileCalls += 1; return original(...args); };
  try {
    return { verdict: await guardedFileText(guard), readFileCalls };
  } finally {
    await guard.handle.close();
  }
}

test('B-1644: a small file is served from the inspected bytes, unchanged', async () => {
  await withProject(async (root) => {
    await writeFile(path.join(root, 'a.txt'), 'مرحبا\nhello');
    await writeFile(path.join(root, 'empty.txt'), '');
    const small = await verdictFor(root, 'a.txt');
    assert.deepEqual(small.verdict, { content: 'مرحبا\nhello' });
    assert.equal(small.readFileCalls, 0);
    assert.deepEqual((await verdictFor(root, 'empty.txt')).verdict, { content: '' });
  });
});

test('B-1644: a file above the cap is refused before any whole-file read', async () => {
  await withProject(async (root) => {
    const big = path.join(root, 'big.log');
    await writeFile(big, '');
    await truncate(big, MAX_INSPECTED_FILE_BYTES + 1); // sparse: no real disk use
    const { verdict, readFileCalls } = await verdictFor(root, 'big.log');
    assert.equal(readFileCalls, 0, 'never handle.readFile on an uninspected file');
    assert.equal(verdict.content, undefined);
    assert.equal(verdict.refusal.status, 413);
    assert.equal(verdict.refusal.body.code, FILE_TOO_LARGE_CODE);
    assert.equal(verdict.refusal.body.maxBytes, MAX_INSPECTED_FILE_BYTES);
  });
});

/** Resolves the guard verdict, or 'blocked' after 2 s (then unblocks a FIFO open by attaching a writer). */
async function openWithin(root, name) {
  let timer;
  const blocked = new Promise((resolve) => { timer = setTimeout(() => resolve('blocked'), 2000); });
  const opening = openReadableProjectFile(root, name, {});
  const verdict = await Promise.race([opening, blocked]);
  clearTimeout(timer);
  if (verdict === 'blocked') {
    const writer = fs.openSync(path.join(root, name), fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    fs.closeSync(writer);
    const late = await opening;
    if (late.handle) await late.handle.close();
  }
  return verdict;
}

test('B-1644 r1: a FIFO with no writer is refused at open, never blocking a pool thread', async () => {
  await withProject(async (root) => {
    execFileSync('mkfifo', [path.join(root, 'pipe')]);
    const verdict = await openWithin(root, 'pipe');
    assert.notEqual(verdict, 'blocked', 'open() must not wait for a FIFO writer');
    assert.equal(verdict.valid, false);
    assert.equal(verdict.code, NOT_A_REGULAR_FILE_GUARD_CODE);
  });
});

test('B-1644: a directory is refused as not a regular file before any read', async () => {
  await withProject(async (root) => {
    await mkdir(path.join(root, 'dir'));
    const verdict = await openWithin(root, 'dir');
    assert.equal(verdict.valid, false);
    assert.equal(verdict.code, NOT_A_REGULAR_FILE_GUARD_CODE);
  });
});

test('B-1644: the /file route uses guardedFileText and never calls handle.readFile', () => {
  const start = INDEX_SOURCE.indexOf("app.get('/api/projects/:projectId/file',");
  assert.ok(start > 0, 'file read route present');
  const end = INDEX_SOURCE.indexOf('\napp.', start + 1);
  const route = INDEX_SOURCE.slice(start, end);
  assert.match(route, /guardedFileText\(guard\)/);
  assert.doesNotMatch(route, /handle\.readFile\(/);
});

test('B-1644 r1: both read routes answer a non-regular file with 400 not_a_regular_file', () => {
  for (const marker of ["app.get('/api/projects/:projectId/file',", "app.get('/api/projects/:projectId/files/content',"]) {
    const start = INDEX_SOURCE.indexOf(marker);
    assert.ok(start > 0, marker);
    const route = INDEX_SOURCE.slice(start, INDEX_SOURCE.indexOf('\napp.', start + 1));
    assert.match(route, /guard\.code === 'NOT_A_REGULAR_FILE'\) \{\s*return sendNotARegularFile\(res\);/);
  }
});
