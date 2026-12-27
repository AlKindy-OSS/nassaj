/**
 * B-1880 / ADR-241 acceptance test 11 (qa condition R2-H1): "A deleted OpenCode chat
 * does not come back."
 *
 * The session lives in a project directory DIFFERENT from the delete command's cwd
 * (the CLI scopes `session list` by cwd, so a cwd-relative check would lie). Children
 * (`parent_id`) go with the parent. Success is proven by a read-only look at the
 * opencode.db that holds the session, never by the CLI's own message; a CLI failure,
 * or a "not found" while the row is still there, is 409 OPENCODE_DELETE_RETRY with
 * nothing changed in our DB.
 *
 * The real-binary part is opt-in (as opencode-local-tier.real-binary.test.ts):
 *   NASSAJ_TEST_REAL_OPENCODE_BINARY=$HOME/.opencode/bin/opencode TMPDIR=/var/tmp \
 *     bash scripts/run-without-core.sh node scripts/run-isolated-node-tests.mjs server <this file>
 * The fake-binary cases always run.
 */
// FIRST import — HOME becomes a /var/tmp sandbox.
// eslint-disable-next-line import-x/order -- must evaluate before every other import
import { SANDBOX_HOME } from '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import Database from 'better-sqlite3';

import {
  closeConnection, evaluateHardDeleteReadiness, getConnection, participantsDb, sessionsDb, userDb,
} from '@/modules/database/index.js';
import { operatorOpenCodeDataHome } from '@/modules/providers/list/opencode/opencode-home.js';
import { OpenCodeSessionSynchronizer } from '@/modules/providers/list/opencode/opencode-session-synchronizer.provider.js';

import providerRouter from '../../provider.routes.js';

import { openCodeDeletePrelude } from './adr259-fixture.js';
import { bootDatabase, callJson, insertRow, startApp, type TestUser } from './b1880-fixture.js';

const REAL_BINARY = process.env.NASSAJ_TEST_REAL_OPENCODE_BINARY?.trim() || '';
const realSkip = !REAL_BINARY || !fs.existsSync(REAL_BINARY) ? 'set NASSAJ_TEST_REAL_OPENCODE_BINARY to run' : false;

let dbDir = '';
let dbPath = '';
let work = '';
let projectDir = '';
let alice: TestUser;
let app: ReturnType<typeof startApp>;

const dataHome = () => operatorOpenCodeDataHome();
const openCodeDb = () => path.join(dataHome(), 'opencode.db');

/** A minimal opencode.db with the real `session_v2`/`project` shape the synchronizer reads. */
function ensureOpenCodeDb(): void {
  fs.mkdirSync(dataHome(), { recursive: true });
  const db = new Database(openCodeDb());
  db.exec(`CREATE TABLE IF NOT EXISTS project (id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text,
    icon_url text, icon_url_override text, icon_color text, time_created integer NOT NULL, time_updated integer NOT NULL,
    time_initialized integer, sandboxes text NOT NULL, commands text)`);
  db.exec(`CREATE TABLE IF NOT EXISTS session_v2 (id text PRIMARY KEY, project_id text NOT NULL, workspace_id text,
    parent_id text, slug text NOT NULL, directory text NOT NULL, path text, title text NOT NULL, version text NOT NULL,
    share_url text, summary_additions integer, summary_deletions integer, summary_files integer, summary_diffs text,
    metadata text, cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL, tokens_output integer DEFAULT 0 NOT NULL,
    tokens_reasoning integer DEFAULT 0 NOT NULL, tokens_cache_read integer DEFAULT 0 NOT NULL,
    tokens_cache_write integer DEFAULT 0 NOT NULL, revert text, permission text, agent text, model text,
    time_created integer NOT NULL, time_updated integer NOT NULL, time_compacting integer, time_archived integer,
    FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS session_message(id,session_id,time_created,time_updated,type,data);
    CREATE TABLE IF NOT EXISTS session_part(ordinal,message_id,session_id,time_created,time_updated,data)`);
  db.close();
}

/** Plants a parent with two children in opencode.db and indexes the parent in our DB. */
async function seedOpenCodeSession(parentId: string, title: string): Promise<void> {
  const db = new Database(openCodeDb());
  db.prepare('INSERT OR IGNORE INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES (?,?,1,1,?)')
    .run('prj_b1880', projectDir, '[]');
  const insert = db.prepare(`INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated)
    VALUES (?, 'prj_b1880', ?, 's', ?, ?, '1', ?, ?)`);
  const now = Date.now();
  insert.run(parentId, null, projectDir, title, now, now);
  insert.run(`${parentId}c1`, parentId, projectDir, `${title} child`, now + 1, now + 1);
  insert.run(`${parentId}c2`, parentId, projectDir, `${title} child`, now + 2, now + 2);
  db.close();
  await new OpenCodeSessionSynchronizer().synchronize();
  assert.notEqual(sessionsDb.getSessionById(parentId), null, 'parent indexed');
  participantsDb.recordSpawn(parentId, alice.id);
}

function openCodeIds(): string[] {
  const db = new Database(openCodeDb(), { readonly: true });
  try {
    return (db.prepare('SELECT id FROM session_v2 ORDER BY id').all() as Array<{ id: string }>).map((row) => row.id);
  } finally {
    db.close();
  }
}

/** A fake CLI: `mode` = fail | notfound. Never touches the DB. */
function fakeBinary(mode: 'fail' | 'notfound'): string {
  const file = path.join(work, `fake-opencode-${mode}`);
  const body = mode === 'fail' ? "console.error('boom'); process.exit(3);"
    : "console.error('Error: Session not found: ' + args[3]); process.exit(1);";
  fs.writeFileSync(file, openCodeDeletePrelude
    + "require('node:fs').writeFileSync(__filename + '.called', args[3]);\n"
    + body, { mode: 0o755 });
  return file;
}

const call = (url: string, body?: unknown) => {
  app.setUser(alice);
  return callJson(app.baseUrl(), 'DELETE', url, body);
};

before(async () => {
  ({ dir: dbDir, dbPath } = await bootDatabase('opencode'));
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'b1880-oc-'));
  projectDir = path.join(work, 'project-elsewhere');
  fs.mkdirSync(projectDir);
  alice = userDb.createUser('b1880_oc_alice', 'hash', 'owner') as TestUser;
  const { mockFixtureProbe } = await import('../../list/opencode/adapter/gen2/__tests__/credential-cli.js');
  await mockFixtureProbe(file => path.dirname(file) === work && path.basename(file).startsWith('fake-opencode-'));
  ensureOpenCodeDb();
  app = startApp([['/api/providers', providerRouter]]);
});

after(() => {
  app?.server.close();
  closeConnection();
  delete process.env.OPENCODE_PATH;
  delete process.env.XDG_DATA_HOME;
  fs.rmSync(dbDir, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
  void SANDBOX_HOME;
});

test('AT11a: a CLI failure is 409 OPENCODE_DELETE_RETRY and nothing changes', async () => {
  await seedOpenCodeSession('ses_fixturefailcase', 'Fail case');
  process.env.OPENCODE_PATH = fakeBinary('fail');
  const response = await call('/api/providers/sessions/ses_fixturefailcase?force=true', { confirm: 'Fail case' });
  assert.equal(fs.readFileSync(process.env.OPENCODE_PATH + '.called', 'utf8'), 'ses_fixturefailcase');
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.error.code, 'OPENCODE_DELETE_RETRY');
  assert.notEqual(sessionsDb.getSessionById('ses_fixturefailcase'), null);
  assert.ok(openCodeIds().includes('ses_fixturefailcase'));
});

test('AT11b: "not found" while the session is still in opencode.db is not success', async () => {
  await seedOpenCodeSession('ses_fixtureliarcase', 'Liar case');
  process.env.OPENCODE_PATH = fakeBinary('notfound');
  const response = await call('/api/providers/sessions/ses_fixtureliarcase?force=true', { confirm: 'Liar case' });
  assert.equal(fs.readFileSync(process.env.OPENCODE_PATH + '.called', 'utf8'), 'ses_fixtureliarcase');
  assert.equal(response.status, 409);
  assert.equal(response.json.error.code, 'OPENCODE_DELETE_RETRY');
  assert.notEqual(sessionsDb.getSessionById('ses_fixtureliarcase'), null);
});

test('AT11c: a legacy id outside ^ses_[A-Za-z0-9]+$ is never passed to the CLI', async () => {
  process.env.OPENCODE_PATH = fakeBinary('fail');
  await seedOpenCodeSession('ses_bad-id', 'Bad id');
  const present = await call('/api/providers/sessions/ses_bad-id?force=true', { confirm: 'Bad id' });
  assert.equal(present.status, 409, 'present in opencode.db: a clear refusal, nothing changed');
  assert.equal(present.json.error.code, 'OPENCODE_DELETE_RETRY');
  assert.match(present.json.error.message, /unexpected session id/);
  assert.notEqual(sessionsDb.getSessionById('ses_bad-id'), null);
  sessionsDb.createSession('legacy-oc-1', 'opencode', projectDir, 'Legacy gone');
  participantsDb.recordSpawn('legacy-oc-1', alice.id);
  const absent = await call('/api/providers/sessions/legacy-oc-1?force=true', { confirm: 'Legacy gone' });
  assert.equal(absent.status, 200, 'absent from every opencode.db: nothing to remove, the row goes');
});

test('AT11e: without the CLI an absent OpenCode session still deletes; a present one is refused', async () => {
  process.env.OPENCODE_PATH = path.join(work, 'no-such-opencode');
  sessionsDb.createSession('ses_fixturenocliabsent', 'opencode', projectDir, 'No CLI absent');
  participantsDb.recordSpawn('ses_fixturenocliabsent', alice.id);
  const absent = await call('/api/providers/sessions/ses_fixturenocliabsent?force=true', { confirm: 'No CLI absent' });
  assert.equal(absent.status, 200, JSON.stringify(absent.json));
  await seedOpenCodeSession('ses_fixturenoclipresent', 'No CLI present');
  const present = await call('/api/providers/sessions/ses_fixturenoclipresent?force=true', { confirm: 'No CLI present' });
  assert.equal(present.status, 409);
  assert.equal(present.json.error.code, 'OPENCODE_DELETE_RETRY');
  assert.notEqual(sessionsDb.getSessionById('ses_fixturenoclipresent'), null);
});

test('AT11g: an unreadable opencode.db is unknown, not absent: 409 and nothing changes (qa round 2)', async () => {
  process.env.OPENCODE_PATH = path.join(work, 'no-such-opencode');
  sessionsDb.createSession('ses_fixtureunreadable', 'opencode', projectDir, 'Unreadable');
  participantsDb.recordSpawn('ses_fixtureunreadable', alice.id);
  fs.chmodSync(openCodeDb(), 0o000);
  try {
    const response = await call('/api/providers/sessions/ses_fixtureunreadable?force=true', { confirm: 'Unreadable' });
    assert.equal(response.status, 409, JSON.stringify(response.json));
    assert.equal(response.json.error.code, 'OPENCODE_DELETE_RETRY');
    assert.notEqual(sessionsDb.getSessionById('ses_fixtureunreadable'), null, 'the row stays; nothing is tombstoned');
  } finally {
    fs.chmodSync(openCodeDb(), 0o644);
  }
  const corrupt = path.join(work, 'corrupt-xdg');
  fs.mkdirSync(path.join(corrupt, 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(corrupt, 'opencode', 'opencode.db'), 'this is not a sqlite database at all'.repeat(200));
  process.env.XDG_DATA_HOME = corrupt;
  try {
    const response = await call('/api/providers/sessions/ses_fixtureunreadable?force=true', { confirm: 'Unreadable' });
    assert.equal(response.status, 409, 'a corrupt opencode.db is unknown too');
    assert.notEqual(sessionsDb.getSessionById('ses_fixtureunreadable'), null);
  } finally {
    delete process.env.XDG_DATA_HOME;
  }
});

test('AT11h: an empty, unmigrated opencode.db counts as absent (the item-3 availability fix stays)', async () => {
  const empty = path.join(work, 'empty-xdg');
  fs.mkdirSync(path.join(empty, 'opencode'), { recursive: true });
  new Database(path.join(empty, 'opencode', 'opencode.db')).close();
  process.env.XDG_DATA_HOME = empty;
  process.env.OPENCODE_PATH = path.join(work, 'no-such-opencode');
  try {
    sessionsDb.createSession('ses_fixtureunmigrated', 'opencode', projectDir, 'Unmigrated');
    participantsDb.recordSpawn('ses_fixtureunmigrated', alice.id);
    const response = await call('/api/providers/sessions/ses_fixtureunmigrated?force=true', { confirm: 'Unmigrated' });
    assert.equal(response.status, 200, JSON.stringify(response.json));
  } finally {
    delete process.env.XDG_DATA_HOME;
  }
});

/**
 * A fake CLI that really removes the session from opencode.db and then runs `sql` on our DB.
 * A Node script on better-sqlite3, not a sqlite3 CLI at a fixed path that a host may lack.
 * A failed delete exits non-zero. The injected `sql` is best effort, as before: OPENCODE_PATH
 * outlives its test, so a later delete replays it against a row or table that already exists.
 */
function sideEffectBinary(name: string, sessionId: string, sql: string): string {
  const file = path.join(work, `fake-opencode-${name}`);
  const driver = createRequire(import.meta.url).resolve('better-sqlite3');
  const run = (database: string, statement: string, ...params: string[]) => `const db = new Database(`
    + `${JSON.stringify(database)}, { fileMustExist: true }); try { db.prepare(${JSON.stringify(statement)})`
    + `.run(...${JSON.stringify(params)}); } finally { db.close(); }`;
  fs.writeFileSync(file, openCodeDeletePrelude
    + `if (args[3] !== ${JSON.stringify(sessionId)}) process.exit(64);\n`
    + `const Database = require(${JSON.stringify(driver)});\n`
    + `{ ${run(openCodeDb(), 'DELETE FROM session_v2 WHERE id LIKE ?', `${sessionId}%`)} }\n`
    + `try { ${run(dbPath, sql)} } catch { /* replayed by a later test */ }\n`, { mode: 0o755 });
  return file;
}

test('AT11d: a lease that appears during the irreversible step is 409 SESSION_BUSY, row kept (qa 1)', async () => {
  await seedOpenCodeSession('ses_fixtureracelease', 'Race lease');
  const now = new Date().toISOString();
  insertRow(getConnection(), 'turn_supervisor_turns', { turn_id: 'turn-race', user_id: alice.id, client_msg_id: 'c-race',
    session_id: 'ses_fixtureracelease', state: 'terminal', terminal_outcome: 'succeeded', created_at: now, updated_at: now });
  process.env.OPENCODE_PATH = sideEffectBinary('lease', 'ses_fixtureracelease', "INSERT INTO turn_resource_leases "
    + "(lease_id, turn_id, user_id, owner_id, owner_pid, cpu_reserved, memory_reserved, status, created_at_ms, heartbeat_at_ms) "
    + `VALUES ('lease-race', 'turn-race', ${alice.id}, 'other-process', 4242, 0, 0, 'active', 1, 1)`);
  const response = await call('/api/providers/sessions/ses_fixtureracelease?force=true', { confirm: 'Race lease' });
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.error.code, 'SESSION_BUSY');
  assert.notEqual(sessionsDb.getSessionById('ses_fixtureracelease'), null, 'the row stays for a retry');
});

test('AT11f: a schema change during the irreversible step is 503 DELETION_UNAVAILABLE, not 500 (qa 1)', async () => {
  await seedOpenCodeSession('ses_fixtureraceschema', 'Race schema');
  process.env.OPENCODE_PATH = sideEffectBinary('schema', 'ses_fixtureraceschema', 'CREATE TABLE zz_race_unclassified (session_id TEXT)');
  try {
    const response = await call('/api/providers/sessions/ses_fixtureraceschema?force=true', { confirm: 'Race schema' });
    assert.equal(response.status, 503, JSON.stringify(response.json));
    assert.equal(response.json.error.code, 'DELETION_UNAVAILABLE');
    assert.notEqual(sessionsDb.getSessionById('ses_fixtureraceschema'), null);
  } finally {
    getConnection().exec('DROP TABLE IF EXISTS zz_race_unclassified');
    evaluateHardDeleteReadiness(getConnection());
  }
});

test('AT11: a deleted OpenCode chat (children included) does not come back', { skip: realSkip }, async () => {
  process.env.OPENCODE_PATH = REAL_BINARY;
  // A data home the real binary migrates itself, so the schema is the binary's own.
  process.env.XDG_DATA_HOME = path.join(work, 'real-xdg');
  const init = spawnSync(REAL_BINARY, ['session', 'list', '--standalone'], {
    cwd: work, encoding: 'utf8', timeout: 90_000,
    env: { HOME: SANDBOX_HOME, PATH: '/usr/bin:/bin', XDG_DATA_HOME: process.env.XDG_DATA_HOME, LANG: 'C.UTF-8' },
  });
  assert.equal(init.status, 0, init.stderr);
  await seedOpenCodeSession('ses_fixturerealcase', 'Real case');
  const response = await call('/api/providers/sessions/ses_fixturerealcase?force=true', { confirm: 'Real case' });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.deepEqual(openCodeIds().filter((id) => id.startsWith('ses_fixturerealcase')), [], 'parent and children gone');
  const listed = spawnSync(REAL_BINARY, ['session', 'list', '--standalone', '--format', 'json'], {
    cwd: projectDir, encoding: 'utf8', timeout: 60_000,
    env: { HOME: SANDBOX_HOME, PATH: '/usr/bin:/bin', XDG_DATA_HOME: path.dirname(dataHome()), LANG: 'C.UTF-8' },
  });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout.includes('ses_fixturerealcase'), false, 'opencode session list no longer shows it');
  await new OpenCodeSessionSynchronizer().synchronize();
  assert.equal(sessionsDb.getSessionById('ses_fixturerealcase'), null, 'a synchronizer scan does not re-create the row');
  const late = new Database(openCodeDb());
  late.prepare(`INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated)
    VALUES ('ses_fixturerealcase', 'prj_b1880', 's', ?, 'late write', '1', 1, 1)`).run(projectDir);
  late.close();
  await new OpenCodeSessionSynchronizer().synchronize();
  assert.equal(sessionsDb.getSessionById('ses_fixturerealcase'), null, 'the tombstone blocks re-indexing');
});
