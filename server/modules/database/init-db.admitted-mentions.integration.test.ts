/**
 * B-1891 acceptance: the admitted (forward-profile, update-button) boot never runs
 * runMigrations, yet after it team-room mentions (ADR-238) and main-chat mentions
 * (ADR-239) are ready, with the same final schema the runMigrations path builds.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { mock } from 'node:test';

import BetterSqlite3, { type Database } from 'better-sqlite3';

// eslint-disable-next-line boundaries/no-unknown -- Preserve the real builtins-only bootstrap exports in admission tests.
import * as startupContext from '../../bootstrap-startup-context.js';

let admitted = false;
mock.module(new URL('../../bootstrap-startup-context.js', import.meta.url).href, {
  exports: { ...startupContext, requireStartupAdmission: () => admitted },
});

const {
  closeConnection, createStartedTurnAcceptor, getConnection, initializeDatabase, messageCoordinationDb,
  resetChatMentionsSchemaProbe, sessionsDb, stopReconcileScheduler,
} = await import('@/modules/database/index.js');
const { runConnectorPolicyV2GuardedBootstrap } = // eslint-disable-next-line boundaries/dependencies -- real admitted boot.
  await import('@/modules/connectors/connector-substrate-only.production.js');
// eslint-disable-next-line boundaries/dependencies -- the acceptance reads the feature's own readiness and writers.
const access = await import('@/modules/internal-session-chat/access.js');
// eslint-disable-next-line boundaries/dependencies -- the started-turn hook is the real main-chat mention writer.
const chatMentions = await import('@/modules/internal-session-chat/chat-mentions.js');
// eslint-disable-next-line boundaries/dependencies -- the room repository is the real room mention writer.
const { internalSessionChatDb } = await import('@/modules/internal-session-chat/repository.js');
// eslint-disable-next-line boundaries/dependencies -- the username index probe is cached per process.
const { resetUsernameIndexProbe } = await import('@/modules/internal-session-chat/mentions.js');

/** ADR-187 tables, parents first (dropped in reverse). */
const CHAT_TABLES = ['session_internal_rooms', 'session_internal_room_members', 'session_internal_messages',
  'session_internal_message_mentions', 'session_internal_notifications'];
const INGRESS = 'message_coordination_ingress';
const OWNER_NAME = 'admitted-owner';

type SchemaRow = { type: string; name: string; tbl_name: string; sql: string | null };
const chatSchemaOf = (database: Database): SchemaRow[] => database.prepare(`SELECT type, name, tbl_name, sql
  FROM sqlite_schema WHERE tbl_name IN (${CHAT_TABLES.map(() => '?').join(',')}) ORDER BY type, name`)
  .all(...CHAT_TABLES) as SchemaRow[];
const columnsOf = (database: Database, table: string): string[] =>
  (database.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{ name: string }>).map(row => row.name);
const count = (database: Database, sql: string, ...args: unknown[]): number =>
  (database.prepare(sql).get(...args) as { n: number }).n;

async function forwardSnapshot(): Promise<{ objects: Array<{ type: string; name: string; sql: string }> }> {
  return JSON.parse(await readFile(new URL('../../scripts/fixtures/compatible-forward-schema-v1.json', import.meta.url),
    'utf8'));
}

/**
 * Rewinds a migrated database to a pre-ADR-238 shape with no mention column: either
 * the forward snapshot (no chat table) or the live fleet shape, which keeps the four
 * ADR-187 room tables and their rows but has no notification table.
 */
async function rewindToForwardSnapshot(database: Database, keepRoomTables: boolean): Promise<void> {
  const snapshot = await forwardSnapshot();
  assert.deepEqual(snapshot.objects.filter(row => CHAT_TABLES.includes(row.name)), [],
    'the forward snapshot carries none of the ADR-187 tables');
  const dropped = keepRoomTables ? ['session_internal_notifications'] : [...CHAT_TABLES].reverse();
  for (const table of dropped) database.exec(`DROP TABLE ${table}`);
  database.exec(`ALTER TABLE ${INGRESS} DROP COLUMN mention_origin`);
  database.exec(`ALTER TABLE ${INGRESS} DROP COLUMN mention_resolved_at`);
  const reference = new BetterSqlite3(':memory:');
  try {
    reference.exec(snapshot.objects.find(row => row.type === 'table' && row.name === INGRESS)!.sql);
    for (const shape of [columnsOf(reference, INGRESS), columnsOf(database, INGRESS)]) {
      assert.equal(shape.some(column => column.startsWith('mention_')), false, 'no mention column in the forward shape');
    }
  } finally {
    reference.close();
  }
}

/**
 * Boots the ordinary path once (the reference schema), rewinds to the forward
 * snapshot and hands the database to `run` with the reference chat schema.
 */
async function withForwardDatabase(
  run: (input: { database: Database; reference: SchemaRow[] }) => Promise<void>,
  options: { seed?: (database: Database) => void; keepRoomTables?: boolean } = {},
) {
  admitted = false;
  const previousPath = process.env.DATABASE_PATH;
  const directory = await mkdtemp('/var/tmp/nassaj-admitted-mentions-');
  const databasePath = path.join(directory, 'auth.db');
  process.env.DATABASE_PATH = databasePath;
  closeConnection();
  await writeFile(databasePath, '');
  await initializeDatabase();
  stopReconcileScheduler();
  const database = getConnection();
  database.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, 'x', 'owner')").run(OWNER_NAME);
  database.prepare("INSERT INTO app_config (key, value) VALUES ('jwt_secret', ?)").run('a'.repeat(32));
  database.prepare('INSERT INTO vapid_keys (public_key, private_key) VALUES (?, ?)').run('public', 'private');
  runConnectorPolicyV2GuardedBootstrap(database, `${databasePath}.connector-runtime-authority.json`, () => {
    database.prepare(`INSERT INTO connector_m5_installation_origin
      (installation_id, canonical_origin, updated_at_ms)
      SELECT installation_id, 'https://existing.example', 0 FROM connector_installations WHERE singleton = 1`).run();
  });
  options.seed?.(database);
  const reference = chatSchemaOf(database);
  await rewindToForwardSnapshot(database, options.keepRoomTables === true);
  resetChatMentionsSchemaProbe();
  try {
    await run({ database, reference });
  } finally {
    admitted = false;
    chatMentions.cancelChatMentionRetries();
    access.configureInternalChatSessionAccess(null);
    for (const key of ['NASSAJ_INTERNAL_SESSION_CHAT_ENABLED']) delete process.env[key];
    closeConnection();
    resetChatMentionsSchemaProbe();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
}

async function admittedBoot(): Promise<void> {
  admitted = true;
  try { await initializeDatabase(); } finally { admitted = false; }
}

const tick = () => new Promise(resolve => setImmediate(resolve));

/** One session with the owner and `member`; the owner mentions the member in the main chat and in the room. */
async function mentionInBothChats(database: Database): Promise<void> {
  const owner = (database.prepare('SELECT id FROM users WHERE username = ?').get(OWNER_NAME) as { id: number }).id;
  const member = Number(database.prepare("INSERT INTO users (username, password_hash) VALUES ('member', 'x')")
    .run().lastInsertRowid);
  access.configureInternalChatSessionAccess(() => true);
  resetUsernameIndexProbe();
  chatMentions.installChatMentionHooks();
  sessionsDb.createSession('admitted-x', 'claude', '/var/tmp/admitted-project');
  database.prepare(`INSERT INTO session_participants(session_id,user_id,role,attribution)
    VALUES('admitted-x',?,'owner','spawn')`).run(owner);
  const claimed = messageCoordinationDb.claim({ sessionId: 'admitted-x', clientMsgId: 'turn-1', userId: owner,
    provider: 'claude', canonicalContent: 'please review @member', coordinationLevel: 'direct',
    mentionOrigin: 'interactive' });
  assert.equal(claimed.action, 'dispatch');
  createStartedTurnAcceptor().accept({ clientMsgId: 'turn-1', userId: owner, provider: 'claude', sessionId: 'admitted-x' });
  await tick(); await tick();
  assert.ok(internalSessionChatDb.createRoom('admitted-x', owner));
  assert.equal(internalSessionChatDb.addMember('admitted-x', owner, member, 'member'), true);
  assert.equal(internalSessionChatDb.send('admitted-x', owner, 'room ping @member', 'room-1').kind, 'created');
  const kinds = database.prepare(`SELECT kind FROM session_internal_notifications WHERE user_id = ? ORDER BY kind`)
    .all(member) as Array<{ kind: string }>;
  assert.deepEqual(kinds.map(row => row.kind), ['chat_mention', 'internal_mention']);
}

test('B-1891: an admitted boot on the forward snapshot makes both mention features ready', async () => {
  await withForwardDatabase(async ({ database, reference }) => {
    assert.equal(access.isMentionNotificationsReady(), false, 'precondition: the forward snapshot is not ready');
    await admittedBoot();
    assert.deepEqual(chatSchemaOf(database), reference, 'same final schema as the runMigrations path');
    assert.ok(columnsOf(database, 'session_internal_notifications').includes('ingress_id'));
    // ADR-243 N3: the notes table and the third shape on the admitted path too.
    assert.ok(columnsOf(database, 'session_internal_notifications').includes('note_id'));
    assert.ok(columnsOf(database, 'session_chat_notes').includes('note_session'));
    assert.equal(access.isMentionNotificationsReady(), true);
    assert.equal(chatMentions.isMainChatMentionsReady(), true);
    await mentionInBothChats(database);
  });
});

test('B-1891: a second admitted boot is a no-op that keeps every notification row', async () => {
  await withForwardDatabase(async ({ database, reference }) => {
    await admittedBoot();
    await mentionInBothChats(database);
    const before = database.prepare('SELECT * FROM session_internal_notifications ORDER BY id').all();
    await admittedBoot();
    assert.deepEqual(chatSchemaOf(database), reference);
    assert.deepEqual(database.prepare('SELECT * FROM session_internal_notifications ORDER BY id').all(), before);
    assert.equal(chatMentions.isMainChatMentionsReady(), true);
  });
});

test('B-1891: the team-chat kill switch keeps the admitted boot from creating the tables', async () => {
  await withForwardDatabase(async ({ database }) => {
    process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED = '0';
    await admittedBoot();
    assert.equal(count(database, `SELECT count(*) n FROM sqlite_schema WHERE type='table'
      AND name LIKE 'session_internal_%'`), 0);
    delete process.env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED;
    await admittedBoot();
    assert.equal(chatMentions.isMainChatMentionsReady(), true, 'turning the switch back on readies both at the next boot');
  });
});

test('B-1891: a failed rebuild keeps room mentions, turns main-chat mentions off and boot continues', async () => {
  await withForwardDatabase(async ({ database }) => {
    // A view under the rebuild's scratch name makes its DROP TABLE IF EXISTS fail.
    database.exec('CREATE VIEW session_internal_notifications__new AS SELECT 1 AS id');
    await assert.doesNotReject(admittedBoot());
    assert.equal(columnsOf(database, 'session_internal_notifications').includes('ingress_id'), false);
    assert.equal(access.isMentionNotificationsReady(), true, 'the ADR-238 shape keeps room mentions');
    assert.equal(chatMentions.isMainChatMentionsReady(), false);
  });
});

test('B-1891: a failed table creation leaves the team chat not ready and boot continues', async () => {
  await withForwardDatabase(async ({ database }) => {
    // A view under a chat table name cannot be indexed, so the creation step fails.
    database.exec('CREATE VIEW session_internal_messages AS SELECT 1 AS id WHERE 0');
    await assert.doesNotReject(admittedBoot());
    assert.equal(count(database, `SELECT count(*) n FROM sqlite_schema WHERE type='table'
      AND name LIKE 'session_internal_%'`), 0, 'the failed step rolled back');
    assert.equal(access.isMentionNotificationsReady(), false);
    assert.equal(chatMentions.isMainChatMentionsReady(), false);
  });
});

const ROOM_TABLES = CHAT_TABLES.slice(0, 4);
const roomRowsOf = (database: Database) => Object.fromEntries(ROOM_TABLES.map(table =>
  [table, database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));

/** Live fleet rows: one room with two members, one message and its mention (no notification table yet). */
function seedRoomRows(database: Database): void {
  const owner = (database.prepare('SELECT id FROM users WHERE username = ?').get(OWNER_NAME) as { id: number }).id;
  const member = Number(database.prepare("INSERT INTO users (username, password_hash) VALUES ('seed-member', 'x')")
    .run().lastInsertRowid);
  sessionsDb.createSession('seed-x', 'claude', '/var/tmp/admitted-project');
  database.prepare('INSERT INTO session_internal_rooms(session_id,created_by,next_sequence) VALUES(?,?,2)')
    .run('seed-x', owner);
  database.prepare(`INSERT INTO session_internal_room_members(session_id,user_id,role,added_by)
    VALUES('seed-x',?,'owner',?),('seed-x',?,'member',?)`).run(owner, owner, member, owner);
  database.prepare(`INSERT INTO session_internal_messages(id,session_id,sequence,author_user_id,body,
    client_message_id,request_fingerprint) VALUES('seed-m1','seed-x',1,?,'hello @seed-member','c1','f')`).run(owner);
  database.prepare(`INSERT INTO session_internal_message_mentions(message_id,mentioned_user_id)
    VALUES('seed-m1',?)`).run(member);
}

test('B-1891 (fleet shape): the four room tables keep their rows; the notification table is added and rebuilt', async () => {
  await withForwardDatabase(async ({ database, reference }) => {
    const before = roomRowsOf(database);
    assert.ok(ROOM_TABLES.every(table => (before[table] as unknown[]).length > 0), 'each room table holds rows');
    await admittedBoot();
    assert.deepEqual(roomRowsOf(database), before, 'room rows preserved');
    assert.deepEqual(chatSchemaOf(database), reference, 'same final schema as the runMigrations path');
    assert.equal(access.isMentionNotificationsReady(), true);
    assert.equal(chatMentions.isMainChatMentionsReady(), true);
    assert.deepEqual(database.pragma('foreign_key_check'), []);
    await mentionInBothChats(database);
  }, { seed: seedRoomRows, keepRoomTables: true });
});
