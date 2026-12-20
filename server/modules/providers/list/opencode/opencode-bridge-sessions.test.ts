/**
 * Free-model bridge runs (`free-model.mjs delegate --role <role>` → `opencode run --agent
 * <role>`) write a top-level session into the owner's opencode.db. They are machine
 * runs, not conversations: the synchronizer must not list them in the sidebar, while a
 * turn the user started from the Nassaj UI (or in the OpenCode TUI) stays visible.
 * Fixture rows match the real opencode.db fields (see the fixture's `_source`).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  closeConnection,
  initializeDatabase,
  participantsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';

import { isDetachedAgentRun } from './adapter/bridge-run.js';
import { STORE_FIXTURE, writeMigratedStore } from './adapter/gen2/__tests__/store-fixture.js';
import { OpenCodeSessionSynchronizer } from './opencode-session-synchronizer.provider.js';

type RealRow = {
  id: string;
  parent_id: string | null;
  title: string;
  version: string;
  agent: string | null;
  permission: string | null;
  time_created: number;
  time_updated: number;
};

const FIXTURE = JSON.parse(fs.readFileSync(
  path.join(import.meta.dirname, '__fixtures__', 'opencode-bridge-sessions.real.json'), 'utf8')) as {
  bridge: RealRow[];
  ui: RealRow[];
  noRoleBridge: RealRow;
};
const [BRIDGE, BRIDGE_2] = FIXTURE.bridge;
const NO_ROLE_BRIDGE = FIXTURE.noRoleBridge;
const [UI] = FIXTURE.ui;

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as any).homedir = () => nextHomeDir;
  return () => {
    (os as any).homedir = original;
  };
};

/** Real opencode 1.19 `session` columns the synchronizer reads, `agent` and `permission` included. */
function createOpenCodeDatabase(homeDir: string, workspacePath: string, rows: RealRow[]): void {
  const dataDir = path.join(homeDir, '.local', 'share', 'opencode');
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'opencode.db'));
  try {
    db.exec(`
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL, time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL, sandboxes TEXT NOT NULL);
      CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL,
        directory TEXT NOT NULL, title TEXT NOT NULL, version TEXT NOT NULL, permission TEXT, agent TEXT,
        model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `);
    db.prepare('INSERT INTO project VALUES (?, ?, ?, ?, ?)').run('project-1', workspacePath, 1, 1, '[]');
    const insert = db.prepare(`INSERT INTO session (id, project_id, parent_id, slug, directory, title, version,
      permission, agent, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const row of rows) {
      insert.run(row.id, 'project-1', row.parent_id, row.id, workspacePath, row.title, row.version,
        row.permission, row.agent, row.time_created, row.time_updated);
    }
  } finally {
    db.close();
  }
}

async function withScenario(rows: RealRow[], run: (workspacePath: string) => Promise<void>): Promise<void> {
  const tempRoot = await mkdtemp('/var/tmp/opencode-bridge-');
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);
  const previousDatabasePath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempRoot, 'auth.db');
  await initializeDatabase();
  try {
    createOpenCodeDatabase(tempRoot, workspacePath, rows);
    userDb.createUser(`u_owner_${Date.now()}`, 'hash', 'owner');
    await run(workspacePath);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
}

test('bridge runs (opencode run --agent <role>) never become sidebar rows; the UI turn does', { concurrency: false }, async () => {
  await withScenario([BRIDGE, BRIDGE_2, UI], async (workspacePath) => {
    const sync = new OpenCodeSessionSynchronizer();
    assert.equal(await sync.synchronize(), 1);
    assert.equal(await sync.synchronize(), 1, 'a rescan does not resurrect the bridge runs');

    assert.equal(sessionsDb.getSessionById(BRIDGE.id), null, 'bridge run must not be inserted');
    assert.equal(sessionsDb.getSessionById(BRIDGE_2.id), null, 'bridge run must not be inserted');
    assert.equal(participantsDb.hasParticipant(BRIDGE.id), false, 'no provenance owner for a bridge run');
    assert.ok(sessionsDb.getSessionById(UI.id), 'the Nassaj UI turn stays visible');
    assert.equal(sessionsDb.countSessionsByProjectPath(workspacePath), 1);
  });
});

test('B-2013: a no-role bridge run (default agent, bridge --title marker) is not listed either', { concurrency: false }, async () => {
  await withScenario([NO_ROLE_BRIDGE, UI], async (workspacePath) => {
    assert.equal(await new OpenCodeSessionSynchronizer().synchronize(), 1);
    assert.equal(sessionsDb.getSessionById(NO_ROLE_BRIDGE.id), null, 'no-role bridge run must not be inserted');
    assert.ok(sessionsDb.getSessionById(UI.id), 'the Nassaj UI turn stays visible');
    assert.equal(sessionsDb.countSessionsByProjectPath(workspacePath), 1);
  });
});

test('a session Nassaj itself spawned stays visible even under a non-default agent', { concurrency: false }, async () => {
  await withScenario([BRIDGE], async (workspacePath) => {
    const owner = userDb.getFirstUser() as { id: number };
    // The web run path records its spawner (stub row first when it beats the synchronizer).
    participantsDb.recordSpawn(BRIDGE.id, owner.id, { provider: 'opencode', projectPath: workspacePath });

    assert.equal(await new OpenCodeSessionSynchronizer().synchronize(), 1);
    assert.equal(sessionsDb.getSessionById(BRIDGE.id)?.custom_name !== null, true);
    assert.equal(sessionsDb.countSessionsByProjectPath(workspacePath), 1);
  });
});

test('isDetachedAgentRun: role agent + `opencode run` permission signature only', () => {
  const hidden = (row: RealRow) => isDetachedAgentRun(row, 1);
  assert.equal(hidden(BRIDGE), true);
  assert.equal(hidden(BRIDGE_2), true);
  assert.equal(hidden(UI), false, 'default agent (Nassaj UI turn)');
  assert.equal(hidden({ ...UI, agent: 'plan' }), false, 'Nassaj plan mode runs --agent plan');
  assert.equal(hidden({ ...BRIDGE, permission: null }), false, 'no run signature (TUI) stays visible');
  assert.equal(hidden({ ...BRIDGE, agent: null }), false, 'older opencode without the agent column');
  assert.equal(hidden({ ...BRIDGE, permission: 'not json' }), false);
  assert.equal(hidden(NO_ROLE_BRIDGE), true, 'B-2013 bridge title marker');
  assert.equal(hidden({ ...NO_ROLE_BRIDGE, permission: null }), false, 'marker title without the run signature');
  assert.equal(hidden({ ...UI, title: 'nassaj-free-model-bridge please' }), false, 'exact title only');
});

test('B-2013: gen 2 uses the bridge title when the CLI writes no permission rules', async () => {
  await withScenario([], async () => {
    const file = path.join(os.homedir(), '.local/share/opencode/opencode.db');
    writeMigratedStore(file);
    const db = new Database(file);
    try {
      db.prepare('UPDATE session_v2 SET title = ? WHERE id = ?').run(NO_ROLE_BRIDGE.title, STORE_FIXTURE.fresh);
    } finally {
      db.close();
    }
    const sync = new OpenCodeSessionSynchronizer();
    assert.equal(await sync.synchronize(), 1);
    assert.equal(sessionsDb.getSessionById(STORE_FIXTURE.fresh), null);
    assert.ok(sessionsDb.getSessionById(STORE_FIXTURE.migrated));
    const owner = userDb.getFirstUser() as { id: number };
    participantsDb.recordSpawn(STORE_FIXTURE.fresh, owner.id, { provider: 'opencode', projectPath: STORE_FIXTURE.directory });
    assert.equal(await sync.synchronize(), 2, 'a Nassaj conversation using that title is kept');
  });
});
