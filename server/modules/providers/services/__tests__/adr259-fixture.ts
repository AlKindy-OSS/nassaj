/**
 * ADR-259 acceptance fixture: one real-shape history store per harness, laid out
 * under the sandbox HOME exactly where each harness (or nassaj's vendor tree)
 * writes it, and the matching `sessions` row as the synchronizers index it.
 *
 * Shapes come from the observed transcripts in services/__fixtures__/session-share
 * (claude, codex, antigravity, kimi = the vendor `meta` header, opencode). Cursor's
 * chat file follows its synchronizer's layout; sakana records no store at all.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import { getConnection } from '@/modules/database/index.js';
import { AGY_BRAIN_UNDER_HOME } from '@/modules/providers/list/antigravity/agy-brain-layout.js';
import { operatorOpenCodeDataHome } from '@/modules/providers/list/opencode/opencode-home.js';
import type { LLMProvider } from '@/shared/types.js';

const FIXTURES = path.join(import.meta.dirname, '..', '..', '..', '..', 'services', '__fixtures__', 'session-share');
const CLAUDE_FIXTURE_ID = '00000000-0000-4000-a000-000000000013';
const CODEX_FIXTURE_ID = '00000000-0000-7000-9000-000000000001';
const fixtureText = (name: string) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

export const ALL_PROVIDERS: readonly LLMProvider[] = [
  'claude', 'codex', 'cursor', 'antigravity', 'opencode', 'kimi', 'deepseek', 'glm', 'hermes', 'qwen', 'sakana', 'dsh',
];
export const FILE_PROVIDERS: readonly LLMProvider[] = [
  'claude', 'codex', 'antigravity', 'kimi', 'deepseek', 'glm', 'hermes', 'qwen', 'dsh',
];
export const BLOCKED_PROVIDERS: readonly LLMProvider[] = ['cursor', 'sakana'];
export const DAY = 86_400_000;

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** A fresh id in the shape the harness uses. */
export function newSessionId(provider: LLMProvider): string {
  if (provider === 'opencode') return `ses_${randomUUID().replaceAll('-', '')}`;
  return randomUUID();
}

/** The history store of one conversation, as the harness lays it out. Null: nothing on disk. */
export function writeStore(home: string, provider: LLMProvider, id: string): string | null {
  switch (provider) {
    case 'claude':
      return write(path.join(home, '.claude', 'projects', '-adr259', `${id}.jsonl`),
        fixtureText('claude.jsonl').replaceAll(CLAUDE_FIXTURE_ID, id));
    case 'codex':
      return write(path.join(home, '.codex', 'sessions', '2026', '09', '01', `rollout-2026-09-01T17-24-33-${id}.jsonl`),
        fixtureText('codex.jsonl').replaceAll(CODEX_FIXTURE_ID, id));
    case 'antigravity':
      return write(path.join(home, AGY_BRAIN_UNDER_HOME, id, '.system_generated', 'logs', 'transcript.jsonl'),
        fixtureText('antigravity.jsonl'));
    case 'kimi': case 'deepseek': case 'glm': case 'hermes': case 'qwen': case 'dsh':
      return write(path.join(home, '.nassaj-vendor-sessions', provider, 'ce97e852666bc48e239320856e29f3d2', `${id}.jsonl`),
        fixtureText('kimi.jsonl'));
    case 'cursor':
      return write(path.join(home, '.cursor', 'projects', 'adr259', 'agent-transcripts', id, `${id}.jsonl`),
        `${JSON.stringify({ role: 'user', message: { content: 'hello' } })}\n`);
    case 'opencode':
      plantOpenCodeSession(id);
      return null;
    default:
      return null;
  }
}

const openCodeDbPath = () => path.join(operatorOpenCodeDataHome(), 'opencode.db');

/** The real `session_v2`/`project` tables of opencode.db (shape of b1880-opencode). */
function ensureOpenCodeDb(): Database.Database {
  fs.mkdirSync(operatorOpenCodeDataHome(), { recursive: true });
  const db = new Database(openCodeDbPath());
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
  return db;
}

/** One OpenCode conversation in opencode.db. */
export function plantOpenCodeSession(id: string): void {
  const db = ensureOpenCodeDb();
  try {
    db.prepare('INSERT OR IGNORE INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES (?,?,1,1,?)')
      .run('prj_adr259', os.tmpdir(), '[]');
    db.prepare(`INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated)
      VALUES (?, 'prj_adr259', 's', ?, 'adr259', '1', 1, 1)`).run(id, os.tmpdir());
  } finally {
    db.close();
  }
}

/** True while opencode.db still holds `id`. */
export function openCodeHas(id: string): boolean {
  if (!fs.existsSync(openCodeDbPath())) return false;
  const db = new Database(openCodeDbPath(), { readonly: true });
  try {
    return Boolean(db.prepare('SELECT 1 FROM session_v2 WHERE id = ?').get(id));
  } finally {
    db.close();
  }
}

/** The version probe must never open the database or run a delete hook. */
export const openCodeDeletePrelude = `#!${process.execPath}
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  console.log('2.6.4');
  process.exit(0);
}
if (args.length !== 4 || args.slice(0, 3).join(' ') !== 'session delete --standalone'
    || !/^ses_[A-Za-z0-9]+$/.test(args[3])) process.exit(64);
`;

/**
 * A fake OpenCode CLI that really removes the session from opencode.db
 * (`session delete --standalone <id>`). It is a Node script on better-sqlite3, not a sqlite3
 * CLI at a fixed path, and exits non-zero when the delete fails.
 */
export function installFakeOpenCode(work: string): string {
  const file = path.join(work, 'fake-opencode');
  const driver = createRequire(import.meta.url).resolve('better-sqlite3');
  fs.writeFileSync(file, openCodeDeletePrelude + `const Database = require(${JSON.stringify(driver)});\n`
    + `const db = new Database(${JSON.stringify(openCodeDbPath())}, { fileMustExist: true });\n`
    + "try { db.prepare('DELETE FROM session_v2 WHERE id = ?').run(process.argv[5]); } finally { db.close(); }\n",
  { mode: 0o755 });
  process.env.OPENCODE_PATH = file;
  return file;
}

export type SeedOptions = { updatedAt: string; createdAt?: string; projectPath?: string | null; jsonlPath?: string | null };

/** The `sessions` row as a synchronizer indexes it (direct SQL keeps the stored dates exact). */
export function insertSessionRow(id: string, provider: LLMProvider, options: SeedOptions & { jsonlPath: string | null }): void {
  getConnection().prepare(`INSERT INTO sessions (session_id, provider, custom_name, project_path, jsonl_path, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, provider, `adr259 ${provider}`, options.projectPath ?? null, options.jsonlPath,
    options.createdAt ?? options.updatedAt, options.updatedAt);
}

export type Seeded = { id: string; provider: LLMProvider; store: string | null };

/** Store + row for one conversation of `provider`. */
export function seedConversation(home: string, provider: LLMProvider, options: SeedOptions): Seeded {
  const id = newSessionId(provider);
  const store = writeStore(home, provider, id);
  const jsonlPath = options.jsonlPath !== undefined ? options.jsonlPath : store;
  insertSessionRow(id, provider, { ...options, jsonlPath });
  return { id, provider, store };
}

/** True when the conversation had a history store and it is gone (disk or opencode.db). */
export function storeGone(seeded: Seeded): boolean {
  if (seeded.provider === 'opencode') return !openCodeHas(seeded.id);
  return seeded.store !== null && !fs.existsSync(seeded.store);
}

/** Empties every table the sweep reads, between tests (fixture only, never a product path). */
export function resetWorld(): void {
  const db = getConnection();
  // ADR-241-EXEMPT: test fixture reset, not a product delete path.
  db.exec(`DELETE FROM scheduled_messages; DELETE FROM starred_sessions; DELETE FROM turn_supervisor_turns;
    DELETE FROM sessions; DELETE FROM session_tombstones; DELETE FROM audit_log;
    DELETE FROM closed_sessions;
    DELETE FROM app_config WHERE key IN ('retention_sweep_state', 'session_retention_days', 'closed_session_retention_days')`);
}

/** Audit rows of `action`, metadata parsed. */
export function auditOf(action: string): Array<{ user_id: number | null; metadata: Record<string, any> }> {
  return (getConnection().prepare('SELECT user_id, metadata FROM audit_log WHERE action = ? ORDER BY id').all(action) as
    Array<{ user_id: number | null; metadata: string | null }>)
    .map((row) => ({ user_id: row.user_id, metadata: JSON.parse(row.metadata ?? '{}') }));
}

/** ISO string `days` before `nowMs`. */
export const daysBefore = (nowMs: number, days: number): string => new Date(nowMs - days * DAY).toISOString();
