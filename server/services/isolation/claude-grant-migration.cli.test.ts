/**
 * ADR-248 Decision 13 — the operator tool (scripts/claude-grant-migration.mjs).
 * In the owner's terms: `inventory` and `dry-run` change nothing on disk or in the
 * DB and print no file content; `apply` without this node's approval flag, or
 * with another node's, refuses and changes nothing.
 * Runner: node:test; the CLI runs under tsx against a sandbox DB and tree.
 */
import '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, it } from 'node:test';

import Database from 'better-sqlite3';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adr244-cli-'));
const usersRoot = path.join(root, 'users');
const dbPath = path.join(root, 'db.sqlite');
const SID = '33333333-3333-4333-8333-333333333333';
const SECRET_LINE = 'do-not-print-this-prompt';

{
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE provider_credential_grants (owner_user_id INTEGER, grantee_user_id INTEGER, provider TEXT,
      created_at TEXT, declined_at TEXT);
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, action TEXT, metadata TEXT);
    CREATE TABLE sessions (session_id TEXT, provider TEXT, jsonl_path TEXT);
    CREATE TABLE session_participants (session_id TEXT, user_id INTEGER, role TEXT);`);
  db.prepare("INSERT INTO session_participants VALUES (?, 2, 'owner')").run(SID);
  db.prepare("INSERT INTO provider_credential_grants VALUES (1, 2, 'claude', 't', NULL)").run();
  db.prepare("INSERT INTO audit_log (user_id, action, metadata) VALUES (2, 'credential_grant_used', ?)")
    .run(JSON.stringify({ provider: 'claude', ownerUserId: 1, sessionId: SID }));
  db.close();
  const transcript = path.join(usersRoot, '1', '.claude', 'projects', '-p', `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `{"text":"${SECRET_LINE}"}\n`);
  fs.writeFileSync(path.join(usersRoot, '1', '.claude', 'history.jsonl'), JSON.stringify({ display: SECRET_LINE, sessionId: SID }));
  fs.mkdirSync(path.join(usersRoot, '2', '.claude', 'projects'), { recursive: true });
}

after(() => fs.rmSync(root, { recursive: true, force: true }));

const cli = (...args: string[]) => spawnSync(process.execPath,
  ['--import', 'tsx', path.resolve('scripts/claude-grant-migration.mjs'), ...args, '--db', dbPath, '--users-root', usersRoot],
  { encoding: 'utf8', env: { ...process.env, TSX_TSCONFIG_PATH: path.resolve('server/tsconfig.json') } });

function snapshot(): string {
  const hash = crypto.createHash('sha256');
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      hash.update(full);
      if (fs.lstatSync(full).isDirectory()) walk(full); else hash.update(fs.readFileSync(full));
    }
  };
  walk(root);
  return hash.digest('hex');
}

it('inventory and dry-run change nothing and print no content', () => {
  const before = snapshot();
  for (const command of ['inventory', 'dry-run']) {
    const run = cli(command);
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.readOnly, true);
    assert.equal(report.plannedItems, 1);
    assert.ok(!run.stdout.includes(SECRET_LINE));
  }
  assert.equal(snapshot(), before);
});

it('apply refuses without this node approval flag, or with another node, and changes nothing', () => {
  const before = snapshot();
  for (const extra of [[], ['--approve-node', `not-${os.hostname()}`]]) {
    const run = cli('apply', ...extra);
    assert.equal(run.status, 1);
    assert.equal(JSON.parse(run.stderr.trim().split('\n').pop() as string).refused, 'node_not_authorized');
  }
  assert.equal(snapshot(), before);
});
