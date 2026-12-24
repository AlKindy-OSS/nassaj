import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';

import Database from 'better-sqlite3';

import { hasErrorCode } from './errors.js';
import { backupStoresWithSqliteApi } from './sqlite-store-backup.js';
import { enumerateStoreCoverage, OPENCODE_STORE } from './store-backup.js';
import { makeFixtureRoot, removeFixture, writeFixtureFile } from './__tests__/fixtures.js';

const root = makeFixtureRoot();
after(() => removeFixture(root));

let seq = 0;
function world(): { home: string; file: string; dest: string } {
  const home = path.join(root, `h${(seq += 1)}`);
  const file = path.join(home, OPENCODE_STORE.relDir, 'opencode.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return { home, file, dest: path.join(home, 'snap') };
}

async function backup(w: { home: string; dest: string }) {
  const record = await backupStoresWithSqliteApi(enumerateStoreCoverage([OPENCODE_STORE], w.home), w.dest, () => undefined);
  return path.join(w.dest, record.sets[0].members[0].backupRel!);
}

test('a store of thousands of pages is copied in one step while another connection keeps writing', async () => {
  const w = world();
  const live = new Database(w.file);
  live.pragma('journal_mode = WAL');
  live.exec('CREATE TABLE m (body BLOB)');
  const add = live.prepare('INSERT INTO m VALUES (zeroblob(4096))');
  live.transaction(() => { for (let i = 0; i < 3000; i += 1) add.run(); })();
  let turns = 0;
  const writer = setInterval(() => { turns += 1; add.run(); }, 0);
  try {
    const copy = new Database(await backup(w), { readonly: true });
    assert.equal(copy.pragma('integrity_check', { simple: true }), 'ok');
    assert.ok((copy.prepare('SELECT count(*) n FROM m').get() as { n: number }).n >= 3000);
    copy.close();
    assert.ok(turns < 10, `never restarted by the writer (${turns} writes meanwhile)`);
  } finally {
    clearInterval(writer);
    live.close();
  }
});

test('a store locked by its writer is refused, never recorded as an empty copy', async () => {
  const w = world();
  const live = new Database(w.file);
  live.exec("CREATE TABLE m (t TEXT); INSERT INTO m VALUES ('x'); BEGIN EXCLUSIVE");
  try {
    await assert.rejects(backup(w), (e: unknown) => hasErrorCode(e, 'STORE_IN_USE'));
  } finally {
    live.close();
  }
});

test('an empty database file (created, never written) is copied as it is', async () => {
  const w = world();
  writeFixtureFile(w.file, '', 0o600);
  assert.equal(fs.statSync(await backup(w)).size, 0);
});
