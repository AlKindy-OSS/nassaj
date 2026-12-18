/**
 * B-1880 / ADR-241 acceptance fixture: a database built by the REAL startup path,
 * canary content planted in every content column the ADR lists, and a "nowhere"
 * scan over every text column, the main DB file bytes and the `-wal` bytes as the
 * server left them (no checkpoint by the test).
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import type Database from 'better-sqlite3';
import express from 'express';

import { closeConnection, getConnection, initializeDatabase, stopReconcileScheduler } from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/dependencies -- the fixture plants hosted results in the real table shape.
import { HOSTED_RESULT_SCHEMA_SQL } from '@/modules/turn-supervisor/hosted-result-store.js';
import { AppError } from '@/shared/utils.js';

export type TestUser = { id: number; role: string; username?: string };

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Boots a fresh DB through initializeDatabase in a /var/tmp-backed temp dir. */
export async function bootDatabase(label: string): Promise<{ dir: string; dbPath: string }> {
  closeConnection();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `b1880-${label}-`));
  const dbPath = path.join(dir, 'db.sqlite');
  process.env.DATABASE_PATH = dbPath;
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  await initializeDatabase();
  stopReconcileScheduler();
  getConnection().exec(HOSTED_RESULT_SCHEMA_SQL);
  return { dir, dbPath };
}

/** Minimal express app with an injectable caller and the AppError envelope. */
export function startApp(mounts: Array<[string, express.Router]>): {
  setUser: (user: TestUser | null) => void; baseUrl: () => string; server: Server;
} {
  let currentUser: TestUser | null = null;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { user: TestUser | null }).user = currentUser;
    (req as unknown as { assertCurrentIdentity: () => boolean }).assertCurrentIdentity = () => true;
    next();
  });
  for (const [mount, router] of mounts) app.use(mount, router);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const appError = err instanceof AppError ? err : null;
    // Same envelope as server/index.js: details are spread and also kept under `details`.
    const details = appError?.details && typeof appError.details === 'object' ? appError.details : {};
    res.status(appError?.statusCode ?? 500).json({
      success: false,
      error: { ...details, code: appError?.code ?? 'INTERNAL', message: appError?.message ?? String(err), details: appError?.details },
    });
  });
  const server = app.listen(0);
  return {
    setUser: (user) => { currentUser = user; },
    baseUrl: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    server,
  };
}

type ColumnInfo = { name: string; type: string; notnull: number; dflt_value: unknown; pk: number };

/** Inserts one row, filling every NOT NULL column without a default with a typed dummy. */
export function insertRow(db: Database.Database, table: string, values: Record<string, unknown>): void {
  const columns = db.prepare('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)').all(table) as ColumnInfo[];
  if (columns.length === 0) throw new Error(`fixture: no table ${table}`);
  const row: Record<string, unknown> = {};
  for (const column of columns) {
    if (column.name in values) row[column.name] = values[column.name];
    else if (column.notnull && column.dflt_value === null && !(column.pk && /INT/i.test(column.type))) {
      row[column.name] = /INT/i.test(column.type) ? 1 : /REAL|NUM/i.test(column.type) ? 0 : `x-${randomUUID()}`;
    }
  }
  const names = Object.keys(row);
  try {
    db.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(',')}) VALUES (${names.map(() => '?').join(',')})`)
      .run(...names.map((n) => row[n] as never));
  } catch (error) {
    throw new Error(`fixture insert into ${table} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export type PlantOptions = { userId: number; peerSessionId?: string; peerUserId?: number };

/**
 * Plants `canary` (and its sha256) in every content column ADR-241 names for one
 * session, plus a NULL-session ingress row linked by turn_id. Returns the turn id.
 */
export function plantCanary(db: Database.Database, sessionId: string, canary: string, options: PlantOptions): string {
  const now = new Date().toISOString();
  const turnId = `turn-${randomUUID()}`;
  const hash = sha256(canary);
  insertRow(db, 'turn_supervisor_turns', { turn_id: turnId, user_id: options.userId, client_msg_id: `c-${randomUUID()}`,
    session_id: sessionId, state: 'terminal', terminal_outcome: 'succeeded', created_at: now, updated_at: now });
  const runId = `run-${randomUUID()}`;
  insertRow(db, 'turn_supervisor_runs', { run_id: runId, turn_id: turnId, attempt: 1, state: 'terminal',
    terminal_outcome: 'succeeded', created_at: now, updated_at: now });
  insertRow(db, 'turn_supervisor_hosted_results', { turn_id: turnId, run_id: runId, session_id: sessionId,
    is_new_session: 0, text: `hosted ${canary}`, transcript_state: 'written', created_at: now });
  insertRow(db, 'message_coordination_ingress', { session_id: sessionId, client_msg_id: `c-${randomUUID()}`,
    user_id: options.userId, provider: 'claude', canonical_content: `typed ${canary}`, content_hash: hash,
    request_fingerprint: hash, coordination_level: 'direct', lifecycle_status: 'terminal', claude_user_uuid: null,
    claude_payload_sha256: null, created_at: now });
  insertRow(db, 'message_coordination_ingress', { session_id: null, turn_id: turnId, client_msg_id: `c-${randomUUID()}`,
    user_id: options.userId, provider: 'claude', canonical_content: `null-session ${canary}`, content_hash: hash,
    request_fingerprint: hash, coordination_level: 'direct', lifecycle_status: 'terminal', claude_user_uuid: null,
    claude_payload_sha256: null, created_at: now });
  insertRow(db, 'message_authors', { session_id: sessionId, user_id: options.userId, content_hash: hash, created_at: now });
  insertRow(db, 'scheduled_messages', { id: `sm-${randomUUID()}`, user_id: options.userId, session_id: sessionId,
    content: `later ${canary}`, scheduled_for: now, available_at: now, status: 'pending' });
  insertRow(db, 'provider_run_failures', { session_id: sessionId, provider: 'claude', reason: `failed ${canary}`, failed_at: now });
  plantUsageAndAudit(db, sessionId, canary, options.userId);
  if (options.peerSessionId) plantPeerRows(db, sessionId, options.peerSessionId, canary, options);
  return turnId;
}

function plantUsageAndAudit(db: Database.Database, sessionId: string, canary: string, userId: number): void {
  const snapshotColumns = db.prepare("SELECT name FROM pragma_table_info('conversation_usage_snapshots')").all() as Array<{ name: string }>;
  if (snapshotColumns.some((c) => c.name === 'error_message')) {
    insertRow(db, 'conversation_usage_snapshots', { session_id: sessionId, error_message: `quota ${canary}`,
      snapshot_status: 'error' });
  }
  const metadata = (extra: Record<string, unknown>) => JSON.stringify({ sessionId, ...extra });
  db.prepare("INSERT INTO audit_log (user_id, action, metadata) VALUES (?, 'session_steer_injection', ?)")
    .run(userId, metadata({ textSha256: sha256(canary), textLength: canary.length }));
}

function plantPeerRows(db: Database.Database, sessionId: string, peerSessionId: string, canary: string, options: PlantOptions): void {
  const now = Date.now();
  const peerUser = options.peerUserId ?? options.userId;
  for (const [id, from, to, state] of [
    [`pm_${randomUUID()}`, sessionId, peerSessionId, 'queued'],
    [`pm_${randomUUID()}`, peerSessionId, sessionId, 'delivered'],
  ] as const) {
    insertRow(db, 'peer_messages', { id, ref_token: `ref-${randomUUID()}`, chain_id: 'chain-1', from_user_id: options.userId,
      from_session_id: from, from_mode: 'default', to_user_id: peerUser, to_session_id: to, body: `relay ${canary}`,
      body_sha256: sha256(`relay ${canary}`), body_bytes: 20, summary: `sum ${canary}`, hop: 1, state,
      approval_text_hash: sha256(`relay ${canary}`), created_at: now, updated_at: now });
  }
  const holdId = `ph_${randomUUID()}`;
  insertRow(db, 'peer_holds', { id: holdId, chain_id: 'chain-1', from_user_id: options.userId, from_session_id: sessionId,
    from_mode: 'default', to_user_id: peerUser, to_session_id: peerSessionId, body: `hold ${canary}`,
    body_sha256: sha256(`hold ${canary}`), body_bytes: 20, summary: `hsum ${canary}`, hop: 1, hold_causes: 'cross_member',
    state: 'held', reject_reason: `why ${canary}`, expires_at: now + 3_600_000, created_at: now, updated_at: now });
  db.prepare("INSERT INTO audit_log (user_id, action, metadata) VALUES (?, 'peer_relay_hold_approved', ?)")
    .run(peerUser, JSON.stringify({ holdId, messageId: null, bodySha256: sha256(`hold ${canary}`) }));
}

/** Every place `needles` still appear: `table.column`, `db-file`, `wal-file`. */
export function findNeedles(db: Database.Database, dbPath: string, needles: string[]): string[] {
  const hits: string[] = [];
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  for (const { name } of tables) {
    const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all(name) as Array<{ name: string }>;
    for (const column of columns) {
      for (const needle of needles) {
        const row = db.prepare(`SELECT 1 FROM "${name}" WHERE instr(CAST("${column.name}" AS TEXT), ?) > 0 LIMIT 1`).get(needle);
        if (row) hits.push(`${name}.${column.name}`);
      }
    }
  }
  for (const [label, file] of [['db-file', dbPath], ['wal-file', `${dbPath}-wal`]] as const) {
    if (!fs.existsSync(file)) continue;
    const bytes = fs.readFileSync(file);
    if (needles.some((needle) => bytes.includes(Buffer.from(needle, 'utf8')))) hits.push(label);
  }
  return hits;
}

/** sha256 of every regular file under `root` (relative path → hash). */
export function hashTree(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) result[path.relative(root, full)] = sha256(fs.readFileSync(full).toString('base64'));
    }
  };
  walk(root);
  return result;
}

/** A Claude transcript under the sandbox HOME's projects tree, as the synchronizer would index it. */
export function writeClaudeTranscript(home: string, sessionId: string, canary: string): string {
  const file = path.join(home, '.claude', 'projects', '-b1880', `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', sessionId, message: { content: canary } })}\n`, 'utf8');
  return file;
}

export async function callJson(baseUrl: string, method: string, urlPath: string, body?: unknown,
  headers: Record<string, string> = {}): Promise<{ status: number; json: Record<string, any> }> {
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() as Record<string, any> };
}
