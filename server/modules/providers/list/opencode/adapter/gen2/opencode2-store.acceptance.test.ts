/**
 * ADR-268 S4 acceptance, in the owner's terms, on the store captured from real binaries
 * (gen 1 wrote a conversation with a subagent; gen 2 migrated the database, resumed that
 * conversation and wrote a new one):
 *  - old and new conversations list and open after the migration;
 *  - cost is not counted twice;
 *  - delete removes the conversation (gen-2 CLI: `--standalone`, no `--pure`, no plugins);
 *  - a store migrated by gen 2 under an installed gen 1 is refused with a typed code, never
 *    read from its frozen legacy tables.
 */
import { removeSandbox, sandboxRoot } from '@/modules/providers/tests/helpers/hermetic-sandbox.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';

import { STORE_FIXTURE, writeLegacyStore, writeMigratedStore } from './__tests__/store-fixture.js';

const { initializeDatabase, closeConnection, sessionsDb } = await import('@/modules/database/index.js');
const { installedVersionCache } = await import('../installed-version.js');
const { OPENCODE_GEN1_ADAPTER } = await import('../gen1/index.js');
const { OPENCODE_GEN2_ADAPTER } = await import('./index.js');
const { OPENCODE_STORE_AHEAD_CODE } = await import('../store-generation.js');
const { operatorOpenCodeDatabasePath } = await import('../../opencode-home.js');
const { OpenCodeSessionSynchronizer } = await import('../../opencode-session-synchronizer.provider.js');
const { OpenCodeSessionsProvider } = await import('../../opencode-sessions.provider.js');
const { extractOpenCodeSessionUsage } = await import('@/modules/providers/services/cost/db-usage-extractors.js');
const { removeOpenCodeSession } = await import('@/modules/providers/services/opencode-session-delete.js');

await initializeDatabase();
after(() => {
  closeConnection();
  removeSandbox();
});

const dbPath = operatorOpenCodeDatabasePath();
const legacyPath = path.join(sandboxRoot, 'legacy', 'opencode.db');
const ROOTS = [STORE_FIXTURE.migrated, STORE_FIXTURE.fresh];

/** The installed version this process last read (what the store readers go by). */
function installed(version: string | null): void {
  installedVersionCache.clear();
  if (version) installedVersionCache.set('/opt/opencode|test', version);
}

beforeEach(() => {
  writeMigratedStore(dbPath);
  installed('2.6.4');
});

const texts = (history: { messages: Array<{ kind: string; content?: unknown }> }) =>
  history.messages.filter((message) => message.kind === 'text').map((message) => String(message.content ?? ''));

describe('after the migration', () => {
  it('old and new conversations are listed; subagent threads fold under them', async () => {
    await new OpenCodeSessionSynchronizer().synchronize();
    for (const id of ROOTS) assert.ok(sessionsDb.getSessionById(id), `${id} is listed`);
    for (const id of [STORE_FIXTURE.migratedChild, STORE_FIXTURE.freshChild]) {
      assert.ok(!sessionsDb.getSessionById(id), `${id} folds under its parent`);
    }
  });

  it('the old conversation opens with its gen-1 history and its gen-2 turn', async () => {
    const history = await new OpenCodeSessionsProvider().fetchHistory(STORE_FIXTURE.migrated);
    assert.equal(history.readFailed, undefined);
    const lines = texts(history);
    for (const expected of ['gen1 first', 'gen1 first done', 'gen1 second done', 'gen1 resumed on gen2', 'resumed on gen2']) {
      assert.ok(lines.includes(expected), `"${expected}" in ${JSON.stringify(lines)}`);
    }
    assert.ok(history.messages.some((message) => message.kind === 'tool_use'), 'the gen-1 bash call shows as a tool');
  });

  it('the new conversation opens with its prompts, tool call and replies', async () => {
    const history = await new OpenCodeSessionsProvider().fetchHistory(STORE_FIXTURE.fresh);
    const lines = texts(history);
    for (const expected of ['gen2 new', 'gen2 new done', 'gen2 again', 'gen2 again done']) {
      assert.ok(lines.includes(expected), `"${expected}" in ${JSON.stringify(lines)}`);
    }
    assert.ok(history.messages.some((message) => message.kind === 'tool_use'), 'the gen-2 shell call shows as a tool');
  });

  it('cost is not counted twice: the migrated history counts once, plus the gen-2 turn', () => {
    writeLegacyStore(legacyPath);
    const before = extractOpenCodeSessionUsage(legacyPath, STORE_FIXTURE.migrated);
    const afterMigration = extractOpenCodeSessionUsage(dbPath, STORE_FIXTURE.migrated);
    assert.ok(before.available && afterMigration.available);
    const totals = (usage: typeof before) => (usage.available ? usage.usage.perModel : [])
      .reduce((sum, model) => ({ input: sum.input + model.totals.input, requests: sum.requests + model.requests }), { input: 0, requests: 0 });
    // Measured: each assistant message reports 10 input tokens; the gen-2 turn adds one message.
    assert.deepEqual(totals(before), { input: 50, requests: 5 });
    assert.deepEqual(totals(afterMigration), { input: 60, requests: 6 });
  });

  it('delete removes the conversation through the gen-2 CLI', async () => {
    const argvLog = path.join(sandboxRoot, 'delete-argv.log');
    const binary = fakeGen2Binary(argvLog);
    process.env.OPENCODE_PATH = binary;
    try {
      // Gen 2 is not selectable yet (supported set {1}), so the installed adapter is injected.
      const outcome = await removeOpenCodeSession(STORE_FIXTURE.fresh, async () => OPENCODE_GEN2_ADAPTER);
      assert.equal(outcome.state, 'deleted');
      const calls = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const deletes = calls.filter((call) => call.argv[0] === 'session');
      assert.deepEqual(deletes.map((call) => call.argv), [
        ['session', 'delete', '--standalone', STORE_FIXTURE.freshChild],
        ['session', 'delete', '--standalone', STORE_FIXTURE.fresh],
      ]);
      for (const call of deletes) {
        assert.deepEqual(JSON.parse(call.config), { plugins: [] });
        assert.equal(call.projectConfigOff, '1');
      }
    } finally {
      delete process.env.OPENCODE_PATH;
    }
  });
});

describe('a migrated store under an installed gen 1 (binary rolled back without the DB)', () => {
  beforeEach(() => installed('1.19.6'));

  it('the list skips it and the history read fails, nothing is read from the frozen tables', async () => {
    const synced = await new OpenCodeSessionSynchronizer().synchronizeFile(dbPath);
    assert.equal(synced, null);
    const history = await new OpenCodeSessionsProvider().fetchHistory(STORE_FIXTURE.migrated);
    assert.equal(history.readFailed, true);
  });

  it('a turn is refused with the typed code', () => {
    assert.throws(() => OPENCODE_GEN1_ADAPTER.store.assertTurnStore(dbPath), { code: OPENCODE_STORE_AHEAD_CODE });
  });

  it('cost names the refusal instead of a number', () => {
    const outcome = extractOpenCodeSessionUsage(dbPath, STORE_FIXTURE.migrated);
    assert.equal(outcome.available, false);
    assert.match(outcome.available ? '' : outcome.reason, /newer OpenCode/u);
  });
});

/**
 * A stand-in for the gen-2 CLI: records each call's argv and the
 * config env, and for `session delete --standalone <id>` removes the session (and children)
 * from `session_v2` as 2.6.4 was measured to do.
 */
function fakeGen2Binary(argvLog: string): string {
  const file = path.join(sandboxRoot, 'fake-opencode2');
  const driver = JSON.stringify(path.resolve('node_modules/better-sqlite3'));
  fs.writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ argv, config: process.env.OPENCODE_CONFIG_CONTENT,
  projectConfigOff: process.env.OPENCODE_DISABLE_PROJECT_CONFIG }) + '\\n');
const Database = require(${driver});
const db = new Database(process.env.XDG_DATA_HOME + '/opencode/opencode.db');
const id = argv[3];
db.prepare('DELETE FROM session_v2 WHERE id = ? OR parent_id = ?').run(id, id);
db.close();
`, { mode: 0o755 });
  return file;
}
