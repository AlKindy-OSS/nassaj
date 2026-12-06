/** ADR-242 S4: usage v3 all/none/partial (D4) and the username index duplicate branch (D5). */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import test, { mock } from 'node:test';

import BetterSqlite3, { type Database } from 'better-sqlite3';

import { materializeForwardSnapshot } from './__tests__/admitted-boot-fixture.js';
import { catchUpUsageStatisticsV3, catchUpUsernameLower, runCatchupGroup } from './admitted-schema-catchup.js';
import {
  usageStatisticsV3Db, usageStatisticsV3ReaderMode, usageStatisticsV3WriterMode,
} from './repositories/usage-statistics-v3.db.js';
import {
  resetSchemaCatchupRegistryForTests, schemaCatchupStatus, SchemaGroupUnavailableError,
} from './schema-catchup-registry.js';
import { USAGE_STATISTICS_V3_OWNED_OBJECTS } from './usage-statistics-v3.migration.js';

async function withSnapshot(run: (db: Database) => void): Promise<void> {
  const directory = await mkdtemp('/var/tmp/nassaj-admitted-groups-');
  const databasePath = `${directory}/auth.db`;
  const db = new BetterSqlite3(databasePath);
  resetSchemaCatchupRegistryForTests();
  try {
    materializeForwardSnapshot(db, databasePath);
    run(db);
  } finally {
    db.close();
    resetSchemaCatchupRegistryForTests();
    await rm(directory, { recursive: true, force: true });
  }
}
const presentV3 = (db: Database): number => USAGE_STATISTICS_V3_OWNED_OBJECTS
  .filter(name => db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(name)).length;
const schemaText = (db: Database): unknown => db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY name').all();

test('usage v3: none present creates all 30 objects; all present is a no-op', async () => {
  await withSnapshot((db) => {
    assert.equal(presentV3(db), 0);
    assert.equal(runCatchupGroup(db, 'usage_v3', catchUpUsageStatisticsV3), true);
    assert.equal(presentV3(db), USAGE_STATISTICS_V3_OWNED_OBJECTS.length);
    const before = schemaText(db);
    assert.equal(runCatchupGroup(db, 'usage_v3', catchUpUsageStatisticsV3), true);
    assert.deepEqual(schemaText(db), before);
  });
});

test('usage v3: a partial set fails the group, switches v3 off and refuses its repository (ADR-184 default)', async () => {
  const errors = mock.method(console, 'error', () => undefined);
  const previous = { writer: process.env.USAGE_STATISTICS_V3_WRITER, reader: process.env.USAGE_STATISTICS_V3_READER };
  process.env.USAGE_STATISTICS_V3_WRITER = 'on';
  process.env.USAGE_STATISTICS_V3_READER = 'on';
  try {
    await withSnapshot((db) => {
      runCatchupGroup(db, 'usage_v3', catchUpUsageStatisticsV3);
      db.exec('DROP TABLE usage_retention_v3');
      const before = schemaText(db);
      assert.equal(runCatchupGroup(db, 'usage_v3', catchUpUsageStatisticsV3), false);
      assert.deepEqual(schemaText(db), before, 'never completed by guesswork');
      assert.deepEqual(schemaCatchupStatus().failed, ['usage_v3']);
      assert.equal(usageStatisticsV3WriterMode(), 'off');
      assert.equal(usageStatisticsV3ReaderMode(), 'off');
      assert.throws(() => usageStatisticsV3Db.getAttemptIoBudget('r'), SchemaGroupUnavailableError);
      assert.match(String(errors.mock.calls.at(-1)?.arguments[0]),
        /^ADMITTED_SCHEMA_CATCHUP_FAILED group=usage_v3 code=USAGE_V3_PARTIAL_SCHEMA$/);
    });
  } finally {
    errors.mock.restore();
    for (const [key, value] of [['USAGE_STATISTICS_V3_WRITER', previous.writer], ['USAGE_STATISTICS_V3_READER', previous.reader]]) {
      if (value === undefined) delete process.env[key as string];
      else process.env[key as string] = value;
    }
  }
});

test('username index: case-only duplicates skip it with one audit row; the group is not failed', async () => {
  await withSnapshot((db) => {
    db.prepare("INSERT INTO users (username, password_hash) VALUES ('Sara', 'x'), ('sara', 'x')").run();
    assert.equal(runCatchupGroup(db, 'username_lower', catchUpUsernameLower), true);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'idx_users_username_lower'").get(), undefined);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'username_lower_unique_index_skipped'")
      .get() as { n: number }).n, 1);
    assert.deepEqual(schemaCatchupStatus(), { ready: true, failed: [] });
  });
});
