/**
 * ADR-248 Decision 13 / AT14 — moving a grantee's legacy Claude state out of a
 * grantor's tree.
 *
 * In the owner's terms:
 *   • M0 (inventory) and the dry run write nothing: the filesystem and the DB are
 *     byte-identical afterwards;
 *   • only grantee sessions Nassaj recorded (credential_grant_used) are moved, and
 *     transcripts only from a grantor tree whose projects/ is a real directory;
 *     history.jsonl lines are never moved while no CLI version pins their shape;
 *   • M1 refuses without this node's own approval flag, while any Claude process
 *     is live on a source or destination tree, and on any name collision —
 *     changing nothing;
 *   • it writes a 0600 journal first; an interruption after any step resumes to
 *     the finished state, or rolls back to byte-identical files and jsonl_path.
 *
 * Runner: node:test. Everything lives in a sandbox; no live tree or DB is read.
 */
import '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import Database from 'better-sqlite3';

const { MIGRATION_LEASE_NAME, assertClaudeTreeNotMigrating } = await import('./claude-migration-lease.js');
const {
  MIGRATION_STEPS, applyClaudeGrantMigration, inventoryClaudeGrantTrees, planClaudeGrantMigration,
  resumeClaudeGrantMigration, rollbackClaudeGrantMigration,
} = await import('./claude-grant-migration.js');

const NODE = 'node-test';
const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_X = '22222222-2222-4222-8222-222222222222';
const OWNER = 10;
const GRANTEE = 20;
const SHARED_OWNER = 11;

let root: string;
let usersRoot: string;
let dbPath: string;
let db: Database.Database;

const claudeDir = (id: number) => path.join(usersRoot, String(id), '.claude');

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function makeDb(): Database.Database {
  const handle = new Database(dbPath);
  handle.exec(`
    CREATE TABLE provider_credential_grants (owner_user_id INTEGER, grantee_user_id INTEGER, provider TEXT,
      created_at TEXT, declined_at TEXT);
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, action TEXT, metadata TEXT);
    CREATE TABLE sessions (session_id TEXT, provider TEXT, jsonl_path TEXT);
    CREATE TABLE session_participants (session_id TEXT, user_id INTEGER, role TEXT);
  `);
  handle.prepare("INSERT INTO session_participants VALUES (?, ?, 'owner')").run(SID_A, GRANTEE);
  handle.prepare('INSERT INTO provider_credential_grants VALUES (?, ?, ?, ?, NULL)').run(OWNER, GRANTEE, 'claude', 't');
  handle.prepare('INSERT INTO provider_credential_grants VALUES (?, ?, ?, ?, NULL)').run(SHARED_OWNER, GRANTEE, 'claude', 't');
  handle.prepare('INSERT INTO audit_log (user_id, action, metadata) VALUES (?, ?, ?)').run(
    GRANTEE, 'credential_grant_used', JSON.stringify({ provider: 'claude', ownerUserId: OWNER, sessionId: SID_A }));
  return handle;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'adr244-migration-'));
  usersRoot = path.join(root, 'users');
  dbPath = path.join(root, 'db.sqlite');
  const owner = claudeDir(OWNER);
  write(path.join(owner, 'projects', '-work-proj', `${SID_A}.jsonl`), '{"a":1}\n{"a":2}\n');
  write(path.join(owner, 'projects', '-work-proj', `${SID_X}.jsonl`), '{"x":1}\n');
  write(path.join(owner, 'history.jsonl'), [SID_A, SID_X, SID_A]
    .map((sessionId) => JSON.stringify({ display: 'secret prompt', project: '/work/proj', sessionId, timestamp: 1 })).join('\n'));
  write(path.join(owner, 'todos', `${SID_A}-agent-${SID_A}.json`), '[]');
  write(path.join(owner, 'file-history', SID_A, 'f1@v1'), 'old');
  write(path.join(owner, 'session-env', SID_A, 'env'), 'E=1');
  write(path.join(owner, 'shell-snapshots', 'snapshot-bash-1.sh'), 'x');
  fs.mkdirSync(path.join(claudeDir(GRANTEE), 'projects'), { recursive: true });
  const shared = path.join(root, 'shared-projects');
  write(path.join(shared, '-work-proj', `${SID_X}.jsonl`), '{}');
  fs.mkdirSync(claudeDir(SHARED_OWNER), { recursive: true });
  fs.symlinkSync(shared, path.join(claudeDir(SHARED_OWNER), 'projects'));
  db = makeDb();
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(SID_A, 'claude', path.join(owner, 'projects', '-work-proj', `${SID_A}.jsonl`));
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Every path under the sandbox with its bytes' hash (symlinks by target), plus the DB file. */
function snapshot(exclude: RegExp | null = null): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (exclude?.test(rel)) continue;
      if (entry.isSymbolicLink()) out[rel] = `->${fs.readlinkSync(full)}`;
      else if (entry.isDirectory()) { out[rel] = 'dir'; walk(full); } else {
        out[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  };
  walk(root);
  return out;
}

const jsonlPathOf = (sid: string) => (db.prepare('SELECT jsonl_path FROM sessions WHERE session_id = ?').get(sid) as { jsonl_path: string }).jsonl_path;
const quiet = { isLive: () => false };
const applyDeps = (extra: Record<string, unknown> = {}) => ({ db, usersRoot, node: NODE, approvedNode: NODE, ...quiet, ...extra });

describe('ADR-248 M0 — read-only inventory', () => {
  it('lists only recorded grantee sessions; history stays ambiguous; symlinked projects list nothing', () => {
    const inventory = inventoryClaudeGrantTrees({ db, usersRoot });
    const tree = inventory.trees.find((t: { ownerUserId: number }) => t.ownerUserId === OWNER);
    assert.equal(tree.projectsIsRealDir, true);
    assert.deepEqual(tree.transcripts.map((t: { sessionId: string; granteeUserId: number }) => [t.sessionId, t.granteeUserId]),
      [[SID_A, GRANTEE]]);
    assert.equal(tree.unattributedTranscripts, 1);
    assert.equal(tree.ambiguousSessions, 0);
    assert.deepEqual(tree.history, { lines: 3, attributable: 2, moved: 0, reason: 'record_shape_not_pinned' });
    assert.deepEqual(tree.sessionFiles.map((f: { kind: string }) => f.kind).sort(), ['file-history', 'session-env', 'todos']);
    const shared = inventory.trees.find((t: { ownerUserId: number }) => t.ownerUserId === SHARED_OWNER);
    assert.equal(shared.projectsIsRealDir, false);
    assert.equal(shared.transcripts.length, 0);
  });

  it('inventory and dry run write nothing (filesystem and DB byte-identical)', () => {
    db.close();
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const before = snapshot();
    const plan = planClaudeGrantMigration(inventoryClaudeGrantTrees({ db, usersRoot }), { usersRoot });
    assert.equal(plan.items.length, 4);
    assert.deepEqual(plan.collisions, []);
    assert.deepEqual(snapshot(), before);
  });

  it('refuses when the credential_grants catch-up failed (ADR-242 C-1), never an empty inventory', async () => {
    // eslint-disable-next-line boundaries/dependencies -- marks a catch-up group failed (test-only API).
    const registry = await import('@/modules/database/schema-catchup-registry.js');
    registry.markSchemaGroupFailed('credential_grants');
    try {
      assert.throws(() => inventoryClaudeGrantTrees({ db, usersRoot }), registry.isSchemaGroupUnavailableError);
    } finally {
      registry.resetSchemaCatchupRegistryForTests();
    }
  });
});

describe('ADR-248 M1 — refusals change nothing', () => {
  const planNow = () => planClaudeGrantMigration(inventoryClaudeGrantTrees({ db, usersRoot }), { usersRoot });

  for (const [name, extra, setup, code] of [
    ['no approval for this node', { approvedNode: 'other-node' }, () => {}, 'node_not_authorized'],
    ['approval missing', { approvedNode: undefined }, () => {}, 'node_not_authorized'],
    ['a live Claude process on the destination tree', { isLive: (dir: string) => dir === claudeDir(GRANTEE) }, () => {}, 'live_claude_session'],
    ['a live Claude process on the source tree', { isLive: (dir: string) => dir === claudeDir(OWNER) }, () => {}, 'live_claude_session'],
    ['a destination name collision', {}, () => write(path.join(claudeDir(GRANTEE), 'todos', `${SID_A}-agent-${SID_A}.json`), 'mine'), 'destination_collision'],
  ] as const) {
    it(`refuses: ${name}`, () => {
      (setup as () => void)();
      const before = snapshot();
      assert.throws(() => applyClaudeGrantMigration(planNow(), applyDeps(extra as Record<string, unknown>)),
        (error: { code?: string }) => error.code === code);
      assert.deepEqual(snapshot(), before);
    });
  }
});

describe('ADR-248 M1 — apply, journal, resume and rollback', () => {
  const planNow = () => planClaudeGrantMigration(inventoryClaudeGrantTrees({ db, usersRoot }), { usersRoot });
  const destTranscript = () => path.join(claudeDir(GRANTEE), 'projects', '-work-proj', `${SID_A}.jsonl`);

  function assertFinished(journalPath: string): void {
    assert.equal(fs.readFileSync(destTranscript(), 'utf8'), '{"a":1}\n{"a":2}\n');
    assert.ok(!fs.existsSync(path.join(claudeDir(OWNER), 'projects', '-work-proj', `${SID_A}.jsonl`)));
    assert.ok(fs.existsSync(path.join(claudeDir(OWNER), 'projects', '-work-proj', `${SID_X}.jsonl`)), 'unattributed stays');
    assert.equal(fs.readFileSync(path.join(claudeDir(GRANTEE), 'file-history', SID_A, 'f1@v1'), 'utf8'), 'old');
    assert.equal(jsonlPathOf(SID_A), destTranscript());
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    assert.ok(journal.items.every((item: { state: string }) => item.state === 'done'));
    assert.equal(fs.statSync(journalPath).mode & 0o777, 0o600);
  }

  it('moves the recorded items, keeps originals in quarantine, leaves history.jsonl byte-identical', () => {
    const history = fs.readFileSync(path.join(claudeDir(OWNER), 'history.jsonl'));
    const [result] = applyClaudeGrantMigration(planNow(), applyDeps());
    assertFinished(result.journalPath);
    assert.deepEqual(fs.readFileSync(path.join(claudeDir(OWNER), 'history.jsonl')), history);
    assert.ok(fs.readdirSync(path.join(path.dirname(result.journalPath), 'items')).length === 4);
  });

  for (const step of MIGRATION_STEPS) {
    it(`interrupted after "${step}": resume finishes`, () => {
      const plan = planNow();
      let journalPath = '';
      assert.throws(() => applyClaudeGrantMigration(plan, applyDeps({
        failAfter: step, onJournal: (file: string) => { journalPath = file; },
      })), /simulated interruption/);
      resumeClaudeGrantMigration(journalPath, applyDeps());
      assertFinished(journalPath);
    });

    it(`interrupted after "${step}": rollback restores byte-identical files and jsonl_path`, () => {
      // Files byte-identical; the DB is compared by value (its page bytes change on any write).
      const before = snapshot(/\.nassaj-migration-quarantine|^db\.sqlite$/);
      const beforePath = jsonlPathOf(SID_A);
      let journalPath = '';
      assert.throws(() => applyClaudeGrantMigration(planNow(), applyDeps({
        failAfter: step, onJournal: (file: string) => { journalPath = file; },
      })), /simulated interruption/);
      rollbackClaudeGrantMigration(journalPath, applyDeps());
      assert.deepEqual(snapshot(/\.nassaj-migration-quarantine|^db\.sqlite$/), before);
      assert.equal(jsonlPathOf(SID_A), beforePath);
    });
  }
});

describe('ADR-248 qa r1 M4 — ambiguous attribution is never moved', () => {
  it('a session used by two grantees is ambiguous', () => {
    db.prepare('INSERT INTO audit_log (user_id, action, metadata) VALUES (?, ?, ?)').run(
      30, 'credential_grant_used', JSON.stringify({ provider: 'claude', ownerUserId: OWNER, sessionId: SID_A }));
    const tree = inventoryClaudeGrantTrees({ db, usersRoot }).trees.find((t: { ownerUserId: number }) => t.ownerUserId === OWNER);
    assert.equal(tree.transcripts.length, 0);
    assert.equal(tree.sessionFiles.length, 0);
    assert.equal(tree.ambiguousSessions, 1);
  });

  it('a session whose owner is not the grantee, or has no recorded owner, is ambiguous', () => {
    for (const change of ["UPDATE session_participants SET user_id = 99", 'DELETE FROM session_participants']) {
      db.exec(change);
      const tree = inventoryClaudeGrantTrees({ db, usersRoot }).trees.find((t: { ownerUserId: number }) => t.ownerUserId === OWNER);
      assert.equal(tree.transcripts.length, 0, change);
      assert.equal(tree.ambiguousSessions, 1, change);
    }
  });
});

describe('ADR-248 qa r1 H3 — a destination that changed is never deleted or overwritten', () => {
  const planNow = () => planClaudeGrantMigration(inventoryClaudeGrantTrees({ db, usersRoot }), { usersRoot });
  const destTranscript = () => path.join(claudeDir(GRANTEE), 'projects', '-work-proj', `${SID_A}.jsonl`);

  it('rollback after the grantee wrote new turns refuses and keeps them', () => {
    const [result] = applyClaudeGrantMigration(planNow(), applyDeps());
    fs.appendFileSync(destTranscript(), '{"new":"turn"}\n');
    const before = snapshot();
    assert.throws(() => rollbackClaudeGrantMigration(result.journalPath, applyDeps()),
      (error: { code?: string }) => error.code === 'rollback_destination_changed');
    assert.deepEqual(snapshot(), before);
  });

  it('resume moves a partial destination aside (never deletes it) and copies again', () => {
    let journalPath = '';
    assert.throws(() => applyClaudeGrantMigration(planNow(), applyDeps({
      failAfter: 'copied', onJournal: (file: string) => { journalPath = file; },
    })), /simulated interruption/);
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    for (const item of journal.items) item.state = 'planned';
    fs.writeFileSync(journalPath, JSON.stringify(journal));
    fs.writeFileSync(destTranscript(), 'partial');
    resumeClaudeGrantMigration(journalPath, applyDeps());
    assert.equal(fs.readFileSync(destTranscript(), 'utf8'), '{"a":1}\n{"a":2}\n');
    const aside = fs.readdirSync(path.join(path.dirname(journalPath), 'items')).filter((name) => name.includes('.destination-'));
    assert.equal(aside.length, 1);
    assert.equal(fs.readFileSync(path.join(path.dirname(journalPath), 'items', aside[0]), 'utf8'), 'partial');
  });
});

describe('ADR-248 qa r1 M5 — no race with a live run', () => {
  const planNow = () => planClaudeGrantMigration(inventoryClaudeGrantTrees({ db, usersRoot }), { usersRoot });

  it('a source written after the copy is not quarantined: the run refuses and leaves it', () => {
    let journalPath = '';
    assert.throws(() => applyClaudeGrantMigration(planNow(), applyDeps({
      failAfter: 'db_updated', onJournal: (file: string) => { journalPath = file; },
    })), /simulated interruption/);
    const source = path.join(claudeDir(OWNER), 'projects', '-work-proj', `${SID_A}.jsonl`);
    fs.appendFileSync(source, '{"late":1}\n');
    assert.throws(() => resumeClaudeGrantMigration(journalPath, applyDeps()),
      (error: { code?: string }) => error.code === 'source_changed');
    assert.ok(fs.readFileSync(source, 'utf8').includes('late'));
  });

  it('every touched tree holds the migration lease for the whole apply; spawns there are refused', () => {
    const seen: string[] = [];
    applyClaudeGrantMigration(planNow(), applyDeps({
      onJournal: () => {
        for (const id of [OWNER, GRANTEE]) {
          assert.ok(fs.existsSync(path.join(claudeDir(id), MIGRATION_LEASE_NAME)));
          assert.throws(() => assertClaudeTreeNotMigrating(claudeDir(id)),
            (error: { code?: string }) => { seen.push(String(error.code)); return error.code === 'CLAUDE_TREE_MIGRATING'; });
        }
      },
    }));
    assert.deepEqual(seen, ['CLAUDE_TREE_MIGRATING', 'CLAUDE_TREE_MIGRATING']);
    for (const id of [OWNER, GRANTEE]) assert.doesNotThrow(() => assertClaudeTreeNotMigrating(claudeDir(id)));
  });

  it('an interrupted run keeps its leases until resume or rollback releases them', () => {
    let journalPath = '';
    assert.throws(() => applyClaudeGrantMigration(planNow(), applyDeps({
      failAfter: 'copied', onJournal: (file: string) => { journalPath = file; },
    })), /simulated interruption/);
    assert.throws(() => assertClaudeTreeNotMigrating(claudeDir(GRANTEE)));
    rollbackClaudeGrantMigration(journalPath, applyDeps());
    assert.doesNotThrow(() => assertClaudeTreeNotMigrating(claudeDir(GRANTEE)));
  });
});
