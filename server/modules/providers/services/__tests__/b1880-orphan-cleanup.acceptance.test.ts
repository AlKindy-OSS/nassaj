/**
 * B-1880 / ADR-241 D13 acceptance test 14: "The cleanup dry run only counts."
 *
 * The database is built by the real startup path, then orphaned rows (no `sessions`
 * row) are planted: old ones, young ones, a stub leftover sharing a turn with a live
 * session, NULL-session ingress rows and ledgers. `--dry-run` (the default) must leave
 * the DB and WAL bytes identical while a writer keeps the WAL open; `--apply` on a copy
 * removes old orphans, keeps ledgers, skips stub leftovers and young rows.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { closeConnection, getConnection, sessionsDb, userDb } from '@/modules/database/index.js';

import { bootDatabase, insertRow, sha256 } from './b1880-fixture.js';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const SCRIPT = path.join(root, 'scripts/purge-orphan-session-content.mjs');
const OLD_ISO = new Date(Date.now() - 40 * 86_400_000).toISOString();
const OLD_SQL = OLD_ISO.slice(0, 19).replace('T', ' ');

let dir = '';
let dbPath = '';
const ids = { old: `orph-old-${randomUUID()}`, young: `orph-young-${randomUUID()}`, stub: `orph-stub-${randomUUID()}`, live: '' };

function runScript(args: string[]): { status: number | null; json: any; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args, '--json'], { encoding: 'utf8', timeout: 120_000 });
  let json: any = null;
  try { json = JSON.parse(result.stdout); } catch { /* reported below */ }
  return { status: result.status, json, stderr: result.stderr + result.stdout };
}

const fileHash = (file: string) => (fs.existsSync(file) ? sha256(fs.readFileSync(file).toString('base64')) : 'absent');

function plantOrphans(): void {
  const db = getConnection();
  const user = userDb.createUser('b1880_cleanup', 'hash', 'user') as { id: number };
  ids.live = randomUUID();
  sessionsDb.createSession(ids.live, 'claude', '/b1880/live', 'live');
  const ingress = (sessionId: string | null, createdAt: string, extra: Record<string, unknown> = {}) => insertRow(db, 'message_coordination_ingress', {
    session_id: sessionId, client_msg_id: `c-${randomUUID()}`, user_id: user.id, provider: 'claude',
    canonical_content: `orphan text ${sessionId}`, content_hash: 'h', request_fingerprint: 'f', coordination_level: 'direct',
    lifecycle_status: 'terminal', claude_user_uuid: null, claude_payload_sha256: null, created_at: createdAt, ...extra,
  });
  ingress(ids.old, OLD_ISO);
  ingress(ids.young, new Date().toISOString());
  db.prepare('INSERT INTO closed_sessions (session_id, closed_at) VALUES (?, ?)').run(ids.old, OLD_SQL);
  db.prepare('INSERT INTO closed_sessions (session_id, closed_at) VALUES (?, CURRENT_TIMESTAMP)').run(ids.young);
  insertRow(db, 'usage_request_events', { session_id: ids.old, occurred_at: OLD_ISO });
  // A stub leftover: its row shares a turn with the live session's rows.
  const turnId = `turn-${randomUUID()}`;
  insertRow(db, 'turn_supervisor_turns', { turn_id: turnId, user_id: user.id, client_msg_id: `c-${randomUUID()}`, session_id: ids.live,
    state: 'terminal', terminal_outcome: 'succeeded', created_at: OLD_ISO, updated_at: OLD_ISO });
  ingress(ids.stub, OLD_ISO, { turn_id: turnId });
  ingress(null, OLD_ISO, { turn_id: `turn-gone-${randomUUID()}` });
}

before(async () => {
  ({ dir, dbPath } = await bootDatabase('cleanup'));
  plantOrphans();
});

after(() => {
  closeConnection();
  delete process.env.DATABASE_PATH;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('AT14a: --dry-run (the default) only counts; DB and WAL bytes are identical', () => {
  const before = [fileHash(dbPath), fileHash(`${dbPath}-wal`)];
  assert.notEqual(before[1], 'absent', 'the server connection keeps a WAL');
  const dry = runScript(['--db', dbPath]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.json.mode, 'dry-run');
  assert.equal(dry.json.tables.message_coordination_ingress.eligible, 1, JSON.stringify(dry.json.tables.message_coordination_ingress));
  assert.equal(dry.json.tables.message_coordination_ingress.young, 1);
  assert.equal(dry.json.tables.closed_sessions.eligible, 1);
  assert.ok(dry.json.stubLeftovers.includes(ids.stub));
  assert.equal(dry.json.nullSessionIngress.eligible, 1);
  assert.equal(dry.json.tables.usage_request_events, undefined, 'ledgers are not cleanup targets');
  assert.deepEqual([fileHash(dbPath), fileHash(`${dbPath}-wal`)], before);
});

test('AT14b: --apply on a copy removes old orphans, keeps ledgers, skips stubs and young rows', () => {
  const copy = path.join(dir, 'copy.sqlite');
  getConnection().prepare('VACUUM INTO ?').run(copy);
  const refused = runScript(['--db', copy, '--apply']);
  assert.notEqual(refused.status, 0, '--apply needs --backup-verified');
  const backup = path.join(dir, 'backup.sqlite');
  fs.copyFileSync(copy, backup);
  const applied = runScript(['--db', copy, '--apply', '--backup-verified', backup]);
  assert.equal(applied.status, 0, applied.stderr);
  const db = new Database(copy, { readonly: true });
  try {
    const count = (sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as { n: number }).n;
    assert.equal(count('SELECT COUNT(*) AS n FROM message_coordination_ingress WHERE session_id = ?', ids.old), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM closed_sessions WHERE session_id = ?', ids.old), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM message_coordination_ingress WHERE session_id = ?', ids.young), 1, 'young kept');
    assert.equal(count('SELECT COUNT(*) AS n FROM message_coordination_ingress WHERE session_id = ?', ids.stub), 1, 'stub leftover kept');
    assert.equal(count('SELECT COUNT(*) AS n FROM usage_request_events WHERE session_id = ?', ids.old), 1, 'ledger kept');
    assert.equal(count("SELECT COUNT(*) AS n FROM message_coordination_ingress WHERE session_id IS NULL AND turn_id LIKE 'turn-gone-%'"), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session_orphans_purged'"), 1);
  } finally {
    db.close();
  }
});

test('each timestamp parser accepts its own format only', async () => {
  const { PARSERS } = await import(SCRIPT) as { PARSERS: Record<string, (v: unknown) => number> };
  assert.equal(PARSERS.iso('2026-10-01T10:00:00.000Z'), Date.parse('2026-10-01T10:00:00.000Z'));
  assert.ok(Number.isNaN(PARSERS.iso('2026-10-01 10:00:00')));
  assert.equal(PARSERS.sqlite('2026-10-01 10:00:00'), Date.parse('2026-10-01T10:00:00Z'));
  assert.ok(Number.isNaN(PARSERS.sqlite('2026-10-01T10:00:00Z')));
  assert.equal(PARSERS.epoch_ms(1_790_000_000_000), 1_790_000_000_000);
  assert.ok(Number.isNaN(PARSERS.epoch_ms(1_790_000_000)), 'seconds are not milliseconds');
});

test('the script knows every session column the manifest classifies, and cleans every purge table', async () => {
  const script = await import(SCRIPT) as { ORPHAN_TABLES: ReadonlyArray<readonly string[]>; KNOWN_UNTOUCHED: readonly string[] };
  // eslint-disable-next-line boundaries/dependencies -- parity with the manifest itself, not its barrel view.
  const { DELETION_DEPENDENCIES } = await import('@/modules/database/deletion-dependency-manifest.js');
  // eslint-disable-next-line boundaries/dependencies -- parity with the purge statement list.
  const { PURGE_DELETE_TARGETS } = await import('@/modules/database/session-content-purge.js');
  const known = new Set([...script.ORPHAN_TABLES.map(([table]) => table), ...script.KNOWN_UNTOUCHED]);
  for (const dep of DELETION_DEPENDENCIES) {
    if (dep.column.endsWith('session_id') || dep.column === 'queued_session_ref') assert.ok(known.has(dep.table), dep.table);
  }
  const cleaned = new Set(script.ORPHAN_TABLES.map(([table]) => table));
  for (const [table] of PURGE_DELETE_TARGETS) assert.ok(cleaned.has(table), `script cleans ${table}`);
});

test('AT14c: --apply honours the grace queue, re-checks at execution, skips busy turns, blanks like the live path (qa 4)', async () => {
  const script = await import(SCRIPT) as {
    planCleanup: (db: Database.Database, o: object) => any; applyPlan: (db: Database.Database, plan: any, operator: string) => unknown;
  };
  const db = getConnection();
  const user = userDb.createUser(`b1880_qa4_${Date.now()}`, 'hash', 'user') as { id: number };
  const id = (name: string) => `qa4-${name}-${randomUUID()}`;
  const [queuedId, recheckId, busyId, relayId, auditId] = ['queued', 'recheck', 'busy', 'relay', 'audit'].map(id);
  for (const sid of [queuedId, recheckId, busyId, relayId, auditId]) {
    db.prepare('INSERT INTO closed_sessions (session_id, closed_at) VALUES (?, ?)').run(sid, OLD_SQL);
  }
  db.prepare("INSERT INTO session_purge_queue (queued_session_ref, reason, queued_at_ms) VALUES (?, 'transcript_unlinked', ?)").run(queuedId, Date.now());
  insertRow(db, 'turn_supervisor_turns', { turn_id: `turn-${busyId}`, user_id: user.id, client_msg_id: `c-${busyId}`, session_id: busyId,
    state: 'running', terminal_outcome: null, created_at: OLD_ISO, updated_at: OLD_ISO });
  const peer = randomUUID();
  sessionsDb.createSession(peer, 'claude', '/b1880/peer', 'peer');
  const oldMs = Date.parse(OLD_ISO);
  insertRow(db, 'peer_messages', { id: `pm-${relayId}`, ref_token: `r-${relayId}`, chain_id: 'c', from_user_id: user.id, from_session_id: relayId,
    from_mode: 'default', to_user_id: user.id, to_session_id: peer, body: 'relay text', body_sha256: sha256('relay text'), body_bytes: 10,
    hop: 1, state: 'queued', approval_text_hash: 'x', created_at: oldMs, updated_at: oldMs });
  insertRow(db, 'peer_holds', { id: `ph-${relayId}`, chain_id: 'c', from_user_id: user.id, from_session_id: relayId, from_mode: 'default',
    to_user_id: user.id, to_session_id: peer, body: 'hold text', body_sha256: sha256('hold text'), body_bytes: 9, hop: 1,
    hold_causes: 'cross_member', state: 'held', expires_at: oldMs + 1, created_at: oldMs, updated_at: oldMs });
  db.prepare("INSERT INTO audit_log (user_id, action, metadata) VALUES (NULL, 'session_steer_injection', ?)")
    .run(JSON.stringify({ sessionId: auditId, textSha256: sha256('typed') }));
  db.prepare("INSERT INTO audit_log (user_id, action, metadata) VALUES (NULL, 'peer_relay_hold_approved', ?)")
    .run(JSON.stringify({ holdId: `ph-${relayId}`, messageId: null, bodySha256: sha256('hold text') }));

  const plan = script.planCleanup(db, { nowMs: Date.now(), graceDays: 7, includeUntimed: new Set() });
  sessionsDb.createSession(recheckId, 'claude', '/b1880/back', 'came back'); // between plan and apply
  script.applyPlan(db, plan, 'test');

  const closed = (sid: string) => Boolean(db.prepare('SELECT 1 FROM closed_sessions WHERE session_id = ?').get(sid));
  assert.equal(closed(queuedId), true, 'a queued id waits for its 24 h grace');
  assert.equal(closed(recheckId), true, 'a session that came back between plan and apply is kept');
  assert.equal(closed(busyId), true, 'an id with an unfinished turn is skipped');
  assert.equal(closed(relayId), false);
  const message = db.prepare('SELECT * FROM peer_messages WHERE id = ?').get(`pm-${relayId}`) as any;
  assert.deepEqual([message.body, message.summary, message.approval_text_hash, message.state, message.cause],
    ['', null, null, 'failed', 'session_deleted']);
  const hold = db.prepare('SELECT * FROM peer_holds WHERE id = ?').get(`ph-${relayId}`) as any;
  assert.deepEqual([hold.body, hold.state, hold.cause], ['', 'cancelled', 'session_deleted']);
  const leftover = db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE instr(metadata, ?) > 0 OR instr(metadata, ?) > 0")
    .get(sha256('typed'), sha256('hold text')) as { n: number };
  assert.equal(leftover.n, 0, 'text hashes leave the audit metadata');
});
