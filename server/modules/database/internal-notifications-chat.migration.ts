/**
 * ADR-239 §5 (M4, M5, I7): makes session_internal_notifications able to
 * reference a main-chat turn. Two nullable ingress columns are added in place;
 * the notification table is rebuilt in its own savepoint, keeping ids, read
 * state and the AUTOINCREMENT sequence, and dropping only orphan rows. Any
 * failure leaves the ADR-238 shape (room mentions keep working) and main-chat
 * mentions report not ready. Readiness is read from the actual shape.
 */
import type { Database } from 'better-sqlite3';

import { getConnection } from './connection.js';
import { setInternalSessionChatSchemaBlocked } from './internal-session-chat-flag.js';
import {
  INTERNAL_NOTIFICATIONS_CHAT_SHAPE_SQL, INTERNAL_NOTIFICATIONS_INDEXES_SQL, SESSION_CHAT_NOTES_SQL,
} from './schema.js';

const TABLE = 'session_internal_notifications';
const NEW_TABLE = `${TABLE}__new`;
const INGRESS = 'message_coordination_ingress';
const NOTES = 'session_chat_notes';
export const CHAT_MENTION_INGRESS_COLUMNS = Object.freeze(['mention_origin', 'mention_resolved_at'] as const);
/** The rebuild's steps in order; tests inject a failure at each one. */
export const CHAT_MENTION_REBUILD_STEPS = Object.freeze(
  ['snapshot', 'create', 'copy', 'sequence', 'swap', 'indexes', 'integrity'] as const,
);
export type ChatMentionRebuildStep = typeof CHAT_MENTION_REBUILD_STEPS[number];

/** The migrations.ts foreign-key integrity pair (assertRebuildPreservedIntegrity), injected to avoid a cycle. */
export type RebuildIntegrity = {
  snapshot(): Record<string, number>;
  assert(label: string, before: Record<string, number>): void;
};
export type ChatMentionMigrationOptions = {
  onRebuildStep?: (step: ChatMentionRebuildStep) => void;
  /** Replaces the caller's default integrity pair (the admitted boot scopes it to the table). */
  integrity?: RebuildIntegrity;
};

/**
 * Splits a reviewed DDL constant on `;`. Refuses text the naive split could cut
 * wrongly: a comment (`--`, `/*`), a trigger body (BEGIN) or a `;` inside a literal.
 */
export function splitStatements(sql: string): string[] {
  const literals = sql.match(/'(?:''|[^'])*'/g) ?? [];
  const code = sql.replace(/'(?:''|[^'])*'/g, 'L');
  if (code.includes("'") || /--|\/\*|\bBEGIN\b/i.test(code) || literals.some(literal => literal.includes(';'))) {
    throw new Error('execStatements: SQL is not a plain statement list');
  }
  return sql.split(';').map(part => part.trim()).filter(Boolean);
}

/** Runs a reviewed DDL constant one statement per exec (startup SQL trace contract). */
export function execStatements(db: Database, sql: string): void {
  for (const statement of splitStatements(sql)) db.exec(statement);
}

type ForeignKeyViolation = { table: string; parent: string };

/**
 * The admitted-boot integrity pair, scoped to the rebuilt table: nothing references
 * session_internal_notifications, so only its own rows can gain a dangling reference.
 * Cheaper than the whole-database check, which a large node would pay inside boot.
 */
export function notificationTableIntegrity(db: Database): RebuildIntegrity {
  const snapshot = (): Record<string, number> => {
    const summary: Record<string, number> = {};
    for (const row of db.pragma(`foreign_key_check(${TABLE})`) as ForeignKeyViolation[]) {
      summary[row.parent] = (summary[row.parent] ?? 0) + 1;
    }
    return summary;
  };
  return {
    snapshot,
    assert(label, before) {
      const introduced = Object.entries(snapshot()).filter(([parent, n]) => n > (before[parent] ?? 0));
      if (introduced.length > 0) throw new Error(`Migration "${label}" introduced foreign key violations`);
    },
  };
}

const columnsOf = (db: Database, table: string): string[] =>
  (db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{ name: string }>).map(row => row.name);

/** Adds the two nullable ADR-239 ingress columns that are missing; no backfill. */
export function addChatMentionIngressColumns(db: Database, existing: readonly string[]): void {
  for (const column of CHAT_MENTION_INGRESS_COLUMNS) {
    if (!existing.includes(column)) db.exec(`ALTER TABLE ${INGRESS} ADD COLUMN ${column} TEXT`);
  }
}

/** The reviewed admitted-boot probe (one statement per exec; startup SQL trace contract). */
export const CHAT_MENTION_INGRESS_TABLE_INFO_SQL = 'PRAGMA table_info(message_coordination_ingress)';

/**
 * Admitted (update-button) boot: that path never runs runMigrations, so the two
 * nullable ingress columns are added here — one probe and at most two ALTERs,
 * one per exec. The ADR-187 tables and the notification rebuild follow in
 * init-db's migrateAdmittedInternalSessionChat (B-1891).
 */
export function migrateChatMentionIngressColumns(db: Database): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(INGRESS)) return;
  db.transaction(() => {
    const columns = (db.prepare(CHAT_MENTION_INGRESS_TABLE_INFO_SQL).all() as Array<{ name: string }>).map(row => row.name);
    addChatMentionIngressColumns(db, columns);
  }).immediate();
  probes.delete(db);
}

const ingressReady = (db: Database): boolean => {
  const columns = columnsOf(db, INGRESS);
  return CHAT_MENTION_INGRESS_COLUMNS.every(column => columns.includes(column));
};

let probes = new WeakMap<Database, boolean>();
let noteProbes = new WeakMap<Database, boolean>();

/** True when the notification table has `ingress_id` and the ingress table both mention columns. */
export function isChatMentionsSchemaReady(db: Database = getConnection()): boolean {
  let ready = probes.get(db);
  if (ready === undefined) {
    ready = columnsOf(db, TABLE).includes('ingress_id') && ingressReady(db);
    probes.set(db, ready);
  }
  return ready;
}

/** ADR-243 H1 `noteNotifyReady`: the notification table is in the third shape (has `note_id`). */
export function isNoteNotifySchemaReady(db: Database = getConnection()): boolean {
  let ready = noteProbes.get(db);
  if (ready === undefined) {
    ready = columnsOf(db, TABLE).includes('note_id');
    noteProbes.set(db, ready);
  }
  return ready;
}

/** ADR-243 H1: the notes table exists (read per call; cheap catalogue lookup). */
export function hasSessionChatNotesTable(db: Database = getConnection()): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(NOTES));
}

/**
 * ADR-243 §2 (N3): the notes table and its index, one statement per exec. Runs
 * on both boot paths before the notification rebuild, whose `note_id` refers to it.
 */
export function createSessionChatNotesTable(db: Database): void {
  execStatements(db, SESSION_CHAT_NOTES_SQL);
}

/** Forgets every cached readiness probe (after a migration, or in tests). */
export function resetChatMentionsSchemaProbe(): void {
  probes = new WeakMap();
  noteProbes = new WeakMap();
}

/**
 * Copies room rows whose user, room and message still exist and, from the
 * ADR-239 shape, chat rows whose user and ingress row still exist (ids, actor,
 * read state and time kept); returns how many were dropped.
 */
function copyRows(db: Database): number {
  const total = (db.prepare(`SELECT count(*) n FROM ${TABLE}`).get() as { n: number }).n;
  return total - copyRoomRows(db) - (columnsOf(db, TABLE).includes('ingress_id') ? copyChatRows(db) : 0);
}

function copyChatRows(db: Database): number {
  return db.prepare(`INSERT INTO ${NEW_TABLE}(id,user_id,kind,room_session_id,message_id,ingress_id,
      actor_user_id,created_at,read_at)
    SELECT o.id,o.user_id,o.kind,NULL,NULL,o.ingress_id,
      CASE WHEN EXISTS(SELECT 1 FROM users a WHERE a.id=o.actor_user_id) THEN o.actor_user_id END,
      o.created_at,o.read_at
    FROM ${TABLE} o WHERE o.kind='chat_mention' AND o.ingress_id IS NOT NULL
      AND EXISTS(SELECT 1 FROM users u WHERE u.id=o.user_id)
      AND EXISTS(SELECT 1 FROM ${INGRESS} i WHERE i.id=o.ingress_id)`).run().changes;
}

function copyRoomRows(db: Database): number {
  return db.prepare(`INSERT INTO ${NEW_TABLE}(id,user_id,kind,room_session_id,message_id,ingress_id,
      actor_user_id,created_at,read_at)
    SELECT o.id,o.user_id,o.kind,o.room_session_id,o.message_id,NULL,
      CASE WHEN EXISTS(SELECT 1 FROM users a WHERE a.id=o.actor_user_id) THEN o.actor_user_id END,
      o.created_at,o.read_at
    FROM ${TABLE} o WHERE o.kind='internal_mention'
      AND EXISTS(SELECT 1 FROM users u WHERE u.id=o.user_id)
      AND EXISTS(SELECT 1 FROM session_internal_rooms r WHERE r.session_id=o.room_session_id)
      AND EXISTS(SELECT 1 FROM session_internal_messages m WHERE m.id=o.message_id)`).run().changes;
}

/** Carries the old AUTOINCREMENT value over so ids are never reused (I7). */
function copySequence(db: Database): void {
  const old = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(TABLE) as { seq: number } | undefined;
  if (!old) return;
  const updated = db.prepare('UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name=?').run(old.seq, NEW_TABLE).changes;
  if (updated === 0) db.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)').run(NEW_TABLE, old.seq);
}

function runRebuild(db: Database, integrity: RebuildIntegrity, step: (at: ChatMentionRebuildStep) => void): void {
  step('snapshot');
  const before = integrity.snapshot();
  step('create');
  db.exec(`DROP TABLE IF EXISTS ${NEW_TABLE}`);
  execStatements(db, INTERNAL_NOTIFICATIONS_CHAT_SHAPE_SQL);
  step('copy');
  const dropped = copyRows(db);
  if (dropped > 0) console.log('CHAT_MENTIONS_REBUILD_ORPHANS: orphan notification rows dropped', { dropped });
  step('sequence');
  copySequence(db);
  step('swap');
  db.exec(`DROP TABLE ${TABLE}`);
  db.exec(`ALTER TABLE ${NEW_TABLE} RENAME TO ${TABLE}`);
  step('indexes');
  execStatements(db, INTERNAL_NOTIFICATIONS_INDEXES_SQL);
  step('integrity');
  integrity.assert('rebuild-internal-notifications', before);
}

/** True when the table is in the ADR-238 shape or the ADR-239 shape. */
const inKnownShape = (db: Database): boolean => {
  const columns = columnsOf(db, TABLE);
  return columns.includes('room_session_id') && columns.includes('message_id');
};

/**
 * Rebuilds the notification table into the ADR-243 third shape when it lacks
 * `note_id` (from the ADR-238 or the ADR-239 shape), the ingress columns exist
 * and the notes table exists (N3); a no-op otherwise. Never throws, except when
 * the error also ended the caller's transaction (M5 step 5).
 */
export function rebuildNotificationsForChatMentions(
  db: Database, integrity: RebuildIntegrity, options: ChatMentionMigrationOptions = {},
): 'rebuilt' | 'skipped' | 'failed' {
  const columns = columnsOf(db, TABLE);
  if (columns.length === 0 || columns.includes('note_id') || !ingressReady(db) || !hasSessionChatNotesTable(db)) {
    return 'skipped';
  }
  const outer = db.inTransaction;
  try {
    console.log('Running migration: Rebuilding session_internal_notifications for mentions and notes (ADR-239/243)');
    db.transaction(() => runRebuild(db, integrity, options.onRebuildStep ?? (() => undefined)))();
    return 'rebuilt';
  } catch (error) {
    if (outer && !db.inTransaction) throw error;
    console.error('CHAT_MENTIONS_REBUILD_FAILED: main-chat mentions stay off; room mentions keep the ADR-238 shape', {
      error: error instanceof Error ? error.message : String(error),
    });
    if (!inKnownShape(db)) setInternalSessionChatSchemaBlocked(true);
    return 'failed';
  } finally {
    probes.delete(db);
    noteProbes.delete(db);
  }
}
