import assert from 'node:assert/strict';
import fsPromises, { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  readProviderSessionActiveModelChange as readChoice,
  removeProviderSessionActiveModelChange as removeChoice,
  writeProviderSessionActiveModelChange as writeChoice,
} from '@/shared/utils.js';

const STORE = 'provider-session-active-model-changes.json';
const entry = (sessionId: string, model = 'opus') => ({
  provider: 'claude', sessionId, supported: true, changed: true, model,
  updatedAt: '2026-12-23T10:00:00.000Z',
});
const document = (ids: string[]): string => `${JSON.stringify({
  version: 1, entries: Object.fromEntries(ids.map((id) => [`claude:${id}`, entry(id)])),
}, null, 2)}\n`;
const ids = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
const keysOf = async (filePath: string): Promise<string[]> =>
  Object.keys(JSON.parse(await readFile(filePath, 'utf8')).entries).sort();
const keys = (...sessionIds: string[]): string[] => sessionIds.map((id) => `claude:${id}`).sort();

async function storeIn(t: TestContext): Promise<{ dir: string; filePath: string }> {
  const dir = await mkdtemp('/var/tmp/nassaj-model-store-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, filePath: path.join(dir, STORE) };
}

test('parallel saves for different chats all survive', async (t) => {
  const { dir, filePath } = await storeIn(t);
  const chats = ids('chat', 60);
  await Promise.all(chats.map((sessionId) => writeChoice('claude', { sessionId, model: 'opus' }, { filePath })));
  assert.deepEqual(await keysOf(filePath), keys(...chats));
  assert.deepEqual(await readdir(dir), [STORE]);
});

test('parallel saves for the same chat keep the last requested model', async (t) => {
  const { filePath } = await storeIn(t);
  await Promise.all(ids('model', 20).map((model) => writeChoice('claude', { sessionId: 'a', model }, { filePath })));
  assert.equal((await readChoice('claude', 'a', { filePath })).model, 'model-19');
});

test('parallel saves and removals lose nothing', async (t) => {
  const { filePath } = await storeIn(t);
  const old = ids('old', 30); const added = ids('new', 30);
  await writeFile(filePath, document([...old, 'untouched']));
  const results = await Promise.all(old.flatMap((sessionId, index) => [
    removeChoice('claude', sessionId, { filePath }),
    writeChoice('claude', { sessionId: added[index], model: 'opus' }, { filePath }),
  ]));
  assert.ok(results.every((result) => !('cleared' in result) || result.cleared));
  assert.deepEqual(await keysOf(filePath), keys(...added, 'untouched'));
});

test('a reader never sees an empty or partial file while saves run', async (t) => {
  const { filePath } = await storeIn(t);
  const chats = ids('chat', 450);
  await writeFile(filePath, document(chats));
  let saving = true;
  const saves = (async () => {
    for (const model of ids('model', 60)) await writeChoice('claude', { sessionId: 'chat-0', model }, { filePath });
  })().finally(() => { saving = false; });
  let reads = 0;
  while (saving) {
    assert.equal((await readChoice('claude', 'chat-449', { filePath })).model, 'opus');
    assert.equal((await keysOf(filePath)).length, chats.length);
    reads += 1;
  }
  await saves;
  assert.ok(reads > 5);
});

for (const [name, damaged] of [
  ['cut-off', document(['a', 'b']).slice(0, 200)],
  ['empty', ''],
  ['unknown version', JSON.stringify({ version: 2, entries: { x: 1 } })],
  ['partly invalid', JSON.stringify({ version: 1, entries: { 'claude:good': entry('good'), 'claude:bad': 1 } })],
]) {
  test(`a ${name} file is kept aside, never wiped, and the save still works`, async (t) => {
    const { dir, filePath } = await storeIn(t);
    await writeFile(filePath, damaged);
    assert.equal((await readChoice('claude', 'new', { filePath })).changed, false);
    assert.deepEqual(await removeChoice('claude', 'new', { filePath }), { cleared: false });
    assert.deepEqual(await readdir(dir), [STORE]);
    assert.equal(await readFile(filePath, 'utf8'), damaged);

    await writeChoice('claude', { sessionId: 'new', model: 'opus' }, { filePath });
    const aside = (await readdir(dir)).filter((file) => file !== STORE);
    assert.equal(aside.length, 1);
    assert.match(aside[0], /\.damaged-/);
    assert.equal(await readFile(path.join(dir, aside[0]), 'utf8'), damaged);
    assert.deepEqual(await keysOf(filePath), name === 'partly invalid' ? keys('good', 'new') : keys('new'));
  });
}

test('a file that cannot be read fails the save and is left alone', async (t) => {
  const { dir, filePath } = await storeIn(t);
  await mkdir(filePath);
  await assert.rejects(writeChoice('claude', { sessionId: 'a', model: 'opus' }, { filePath }), { code: 'EISDIR' });
  assert.deepEqual(await readdir(dir), [STORE]);
});

test('a failed save leaves no temp file, keeps the old file, and does not block the next', async (t) => {
  const { dir, filePath } = await storeIn(t);
  await writeFile(filePath, document(['old']));
  const realRename = fsPromises.rename;
  let attempts = 0;
  const rename = t.mock.method(fsPromises, 'rename', async (...args: Parameters<typeof realRename>) => {
    attempts += 1;
    if (attempts === 1) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return realRename(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { rename.mock.restore(); syncBuiltinESMExports(); });
  const [failed, next] = await Promise.allSettled([
    writeChoice('claude', { sessionId: 'a', model: 'opus' }, { filePath }),
    writeChoice('claude', { sessionId: 'b', model: 'opus' }, { filePath }),
  ]);
  assert.equal(failed.status, 'rejected');
  assert.equal(next.status, 'fulfilled');
  assert.deepEqual(await keysOf(filePath), keys('old', 'b'));
  assert.deepEqual(await readdir(dir), [STORE]);
});

test('a 775 directory and 644 file work; the directory is not touched and the file becomes private', async (t) => {
  const { dir, filePath } = await storeIn(t);
  await writeFile(filePath, document(['old'])); await chmod(filePath, 0o644); await chmod(dir, 0o775);
  await Promise.all(ids('chat', 10).map((sessionId) => writeChoice('claude', { sessionId, model: 'opus' }, { filePath })));
  assert.deepEqual(await keysOf(filePath), keys('old', ...ids('chat', 10)));
  assert.equal((await stat(dir)).mode & 0o777, 0o775);
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);
});
