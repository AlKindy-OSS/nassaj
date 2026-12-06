/**
 * ADR-238 release veto M2: a rollback to the previous release keeps
 * session_internal_notifications. That release's deletion manifest throws on any
 * unclassified `session_id` column, so the table names its column
 * `room_session_id`. This runs the PREVIOUS release's manifest (git e2d0f1cdb)
 * against the new schema, and checks the cascade on a fully migrated database.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { assertDeletionDependencies, DELETION_DEPENDENCIES } from '@/modules/database/deletion-dependency-manifest.js';
import { DELETION_PREPARATION_SQL } from '@/modules/database/deletion-schema.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { stopReconcileScheduler } from '@/modules/database/project-reconcile.service.js';
import * as schema from '@/modules/database/schema.js';

const PREVIOUS_RELEASE = 'e2d0f1cdb';
const MANIFEST = 'server/modules/database/deletion-dependency-manifest.ts';

test('the previous release manifest accepts the new schema and a session delete cascades notifications', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'internal-notifications-rollback-'));
  const previousPath = process.env.DATABASE_PATH;
  const previousFlag = process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED;
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED = '1';
  try {
    const oldSource = execFileSync('git', ['show', `${PREVIOUS_RELEASE}:${MANIFEST}`], { encoding: 'utf8' });
    assert.match(oldSource, /p\.name IN \('session_id','project_id','project_path'\)/, 'fixture is the old scan');
    const oldFile = path.join(directory, 'previous-deletion-dependency-manifest.ts');
    await writeFile(oldFile, oldSource);
    const previous = await import(pathToFileURL(oldFile).href) as { assertDeletionDependencies: typeof assertDeletionDependencies };

    await initializeDatabase();
    stopReconcileScheduler();
    const db = getConnection();
    db.pragma('foreign_keys = ON');
    db.exec(`INSERT INTO users(id,username,password_hash) VALUES (1,'owner','h'),(2,'member','h');
      INSERT INTO sessions(session_id,provider) VALUES ('s','claude');
      INSERT INTO session_internal_rooms(session_id,created_by) VALUES ('s',1);
      INSERT INTO session_internal_messages(id,session_id,sequence,author_user_id,body,client_message_id,request_fingerprint)
        VALUES ('m','s',1,1,'@member hi','c','f');
      INSERT INTO session_internal_notifications(user_id,kind,room_session_id,message_id,actor_user_id)
        VALUES (2,'internal_mention','s','m',1);`);

    // A fully migrated database also holds older tables neither manifest classifies (reported
    // separately); the claim here is that the old scan flags no team-chat table.
    const flaggedByOldScan = (db.prepare(`SELECT m.name AS t FROM sqlite_master m JOIN pragma_table_info(m.name) p
      WHERE m.type='table' AND p.name IN ('session_id','project_id','project_path')`).all() as Array<{ t: string }>)
      .map(row => row.t).filter(table => table.startsWith('session_internal_'));
    assert.deepEqual([...new Set(flaggedByOldScan)].sort(),
      ['session_internal_messages', 'session_internal_room_members', 'session_internal_rooms'],
      'the old scan never sees session_internal_notifications');

    // Same construction as deletion-dependency-manifest.test.ts: every exported schema table.
    const schemaOnly = new Database(':memory:');
    try {
      for (const value of [...Object.values(schema), DELETION_PREPARATION_SQL]) {
        if (typeof value !== 'string') continue;
        for (const match of value.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+\w+\s*\([\s\S]*?\);/gi)) schemaOnly.exec(match[0]);
      }
      assert.ok(schemaOnly.prepare("SELECT 1 FROM sqlite_master WHERE name='session_internal_notifications'").get());
      assert.doesNotThrow(() => previous.assertDeletionDependencies(schemaOnly), 'a rolled-back release can still delete sessions');
      assert.doesNotThrow(() => assertDeletionDependencies(schemaOnly));
      // Control: the pre-rename shape is exactly what broke the rollback.
      schemaOnly.exec('ALTER TABLE session_internal_notifications RENAME COLUMN room_session_id TO session_id');
      assert.throws(() => previous.assertDeletionDependencies(schemaOnly), /UNCLASSIFIED/);
      schemaOnly.exec('ALTER TABLE session_internal_notifications RENAME COLUMN session_id TO room_session_id');
      schemaOnly.exec('CREATE TABLE unexpected_room_sidecar (room_session_id TEXT)');
      assert.throws(() => assertDeletionDependencies(schemaOnly), /UNCLASSIFIED/, 'the new manifest still guards the renamed column name');
    } finally { schemaOnly.close(); }
    assert.equal(DELETION_DEPENDENCIES.find(row => row.table === 'session_internal_notifications')?.column, 'room_session_id');

    db.prepare("DELETE FROM sessions WHERE session_id='s'").run();
    assert.equal((db.prepare('SELECT count(*) n FROM session_internal_notifications').get() as { n: number }).n, 0,
      'deleting the session cascades through the room to the notification rows');
  } finally {
    closeConnection();
    if (previousPath === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousPath;
    if (previousFlag === undefined) delete process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED;
    else process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED = previousFlag;
    await rm(directory, { recursive: true, force: true });
  }
});
