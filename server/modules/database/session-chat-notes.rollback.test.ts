/**
 * ADR-243 qa r1 H1: a rollback to the released v2.3.3.7 keeps session deletion
 * working. That release's deletion manifest scans every column ending in
 * `session_id` (fail-closed), so the notes table names its session column
 * `note_session`. This runs the ACTUAL v2.3.3.7 manifest (from the tag, not a
 * copy of its condition) against the new schema.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';

import { assertDeletionDependencies, DELETION_DEPENDENCIES } from '@/modules/database/deletion-dependency-manifest.js';
import { DELETION_PREPARATION_SQL } from '@/modules/database/deletion-schema.js';
import * as schema from '@/modules/database/schema.js';

const RELEASED = 'v2.3.3.7';
const MANIFEST = 'server/modules/database/deletion-dependency-manifest.ts';
type ReleasedManifest = {
  assertDeletionDependencies: (db: Database.Database) => void;
  findUnclassifiedDependencies: (db: Database.Database) => string[];
  isScannedDependencyColumn: (column: string) => boolean;
};

/** Every table of the exported schema constants (same construction as the manifest tests). */
function schemaOnly(): Database.Database {
  const db = new Database(':memory:');
  for (const value of [...Object.values(schema), DELETION_PREPARATION_SQL]) {
    if (typeof value !== 'string') continue;
    for (const match of value.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+\w+\s*\([\s\S]*?\);/gi)) db.exec(match[0]);
  }
  return db;
}

test(`the ${RELEASED} deletion manifest accepts the session_chat_notes schema`, async () => {
  const directory = await mkdtemp('/var/tmp/session-chat-notes-rollback-');
  const db = schemaOnly();
  try {
    const source = execFileSync('git', ['show', `${RELEASED}:${MANIFEST}`], { encoding: 'utf8' });
    const file = path.join(directory, 'released-deletion-dependency-manifest.ts');
    await writeFile(file, source);
    const released = await import(pathToFileURL(file).href) as ReleasedManifest;

    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_chat_notes'").get(), 'fixture has the table');
    const columns = (db.prepare("SELECT name FROM pragma_table_info('session_chat_notes')").all() as Array<{ name: string }>)
      .map(row => row.name);
    assert.deepEqual(columns.filter(released.isScannedDependencyColumn), [], 'no notes column is scanned by the release');
    assert.deepEqual(released.findUnclassifiedDependencies(db).filter(key => key.startsWith('session_chat_notes.')), []);
    assert.doesNotThrow(() => released.assertDeletionDependencies(db), 'a rolled-back release can still delete sessions');
    assert.doesNotThrow(() => assertDeletionDependencies(db));
    assert.equal(DELETION_DEPENDENCIES.find(row => row.table === 'session_chat_notes')?.column, 'note_session');

    // Control: the earlier unreleased name is exactly what the release refuses.
    db.exec('ALTER TABLE session_chat_notes RENAME COLUMN note_session TO note_session_id');
    assert.throws(() => released.assertDeletionDependencies(db), /DELETION_DEPENDENCY_UNCLASSIFIED/);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
