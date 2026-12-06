/**
 * ADR-242 test fixture: builds the measured forward snapshot the way
 * bootstrap-forward-runtime.fixture.mjs does, and reads a database's full
 * schema shape (D7) for parity and extraction-proof comparisons.
 */
import { readFileSync } from 'node:fs';

import type { Database } from 'better-sqlite3';

import { migrateCompatibleForwardPermissionReceipt } from '../compatible-forward-permission-receipt.migration.js';
import { migrateConnectorAuthSchema } from '../connector-auth.migration.js';
import { migrateConnectorPolicyV2Substrate } from '../connector-policy-v2.migration.js';
// eslint-disable-next-line boundaries/dependencies -- the fixture installs the real connector fence.
import { openOrCreateConnectorRuntimeAuthorityRoot } from '../../connectors/connector-runtime-authority-root.js';
// eslint-disable-next-line boundaries/dependencies -- the fixture installs the real connector fence.
import { reinstallConnectorRuntimeFence } from '../../connectors/connector-runtime-fence.js';

type SnapshotObject = { type: string; name: string; tableName: string; sql: string };
export const FORWARD_SNAPSHOT = JSON.parse(readFileSync(new URL('../../../scripts/fixtures/compatible-forward-schema-v1.json',
  import.meta.url), 'utf8')) as { objects: SnapshotObject[]; markers: Array<{ key: string; present: boolean }> };

/** The fence tables are installed by the connector fence itself. */
const FENCE_TABLES = ['connector_runtime_anchor', 'connector_runtime_control', 'connector_runtime_writer_lease'];
export const FORWARD_OWNER_ID = 7;

/**
 * Materializes the forward snapshot plus the root-owned receipt delta into an
 * empty database. `seedBeforeFence` writes bulk rows before the connector fence
 * triggers exist (S5 timing fixture).
 */
export function materializeForwardSnapshot(db: Database, databasePath: string,
  seedBeforeFence: (db: Database) => void = () => undefined): void {
  for (const type of ['table', 'index', 'view']) {
    for (const row of FORWARD_SNAPSHOT.objects.filter(item => item.type === type && !FENCE_TABLES.includes(item.name))) {
      db.exec(row.sql);
    }
  }
  db.prepare(`INSERT INTO users(id,username,password_hash,role,status,is_active)
    VALUES (?, 'forward-owner', 'x', 'owner', 'active', 1)`).run(FORWARD_OWNER_ID);
  db.prepare("INSERT INTO app_config(key,value) VALUES ('jwt_secret', ?)").run('f'.repeat(40));
  for (const marker of FORWARD_SNAPSHOT.markers.filter(item => item.present)) {
    db.prepare('INSERT INTO app_config(key,value) VALUES (?, ?)').run(marker.key, 'fixture');
  }
  db.prepare("INSERT INTO vapid_keys(public_key,private_key) VALUES ('public','private')").run();
  seedBeforeFence(db);
  migrateConnectorAuthSchema(db);
  const installation = migrateConnectorPolicyV2Substrate(db);
  db.prepare('INSERT INTO connector_m5_installation_origin VALUES (?, ?, ?)')
    .run(installation, 'https://existing.example', Date.now());
  const authority = openOrCreateConnectorRuntimeAuthorityRoot(`${databasePath}.connector-runtime-authority.json`);
  reinstallConnectorRuntimeFence(db, authority.authority);
  db.transaction(() => migrateCompatibleForwardPermissionReceipt(db))();
  for (const row of FORWARD_SNAPSHOT.objects.filter(item => item.type === 'trigger')) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name=?").get(row.name)) db.exec(row.sql);
  }
}

export const normalizeSql = (sql: string | null): string | null => sql === null ? null : sql.replace(/\s+/g, ' ').trim();

/** D7 full shape: object key -> comparable description. */
export type FullShape = Record<string, unknown>;

/** Reads the D7 full shape; `withTableSql` adds each table's normalized CREATE text (S1 proof). */
export function fullShapeOf(db: Database, options: { withTableSql?: boolean } = {}): FullShape {
  const rows = db.prepare(`SELECT type, name, tbl_name AS tableName, sql FROM sqlite_schema
    WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all() as Array<SnapshotObject>;
  const shape: FullShape = {};
  for (const row of rows) {
    if (row.type === 'table') {
      shape[`table:${row.name}`] = {
        columns: db.prepare('SELECT cid, name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?)')
          .all(row.name),
        foreignKeys: db.prepare('SELECT * FROM pragma_foreign_key_list(?)').all(row.name),
        ...(options.withTableSql ? { sql: normalizeSql(row.sql) } : {}),
      };
    } else if (row.type === 'index') {
      shape[`index:${row.name}`] = {
        table: row.tableName,
        list: db.prepare('SELECT "unique", origin, partial FROM pragma_index_list(?) WHERE name = ?')
          .get(row.tableName, row.name),
        columns: db.prepare('SELECT * FROM pragma_index_xinfo(?)').all(row.name),
        sql: normalizeSql(row.sql),
      };
    } else {
      shape[`${row.type}:${row.name}`] = { table: row.tableName, sql: normalizeSql(row.sql) };
    }
  }
  return shape;
}

/** Keys missing on `candidate` or different from `reference` (never the reverse). */
export function shapeGaps(reference: FullShape, candidate: FullShape): string[] {
  const gaps: string[] = [];
  for (const [key, value] of Object.entries(reference)) {
    if (!(key in candidate)) gaps.push(`missing ${key}`);
    else if (JSON.stringify(candidate[key]) !== JSON.stringify(value)) gaps.push(`different ${key}`);
  }
  return gaps.sort();
}

/** The database entry points a snapshot boot needs (imported after the startup-context mock). */
export type SnapshotBootRuntime = Readonly<{
  closeConnection: () => void;
  getConnection: () => Database;
  initializeDatabase: () => Promise<void>;
  stopReconcileScheduler: () => void;
  resetRegistry: () => void;
  setAdmitted: (value: boolean) => void;
}>;

/**
 * Builds a fresh forward-snapshot database in /var/tmp, lets `prepare` seed or
 * fault it, boots it once (admitted or the runMigrations path) and hands it to
 * `run`; the directory is always removed.
 */
export async function withSnapshotBoot(
  runtime: SnapshotBootRuntime,
  mode: 'admitted' | 'migrations',
  run: (database: Database, reboot: () => Promise<void>) => void | Promise<void>,
  prepare: (database: Database) => void = () => undefined,
  seedBeforeFence?: (database: Database) => void,
): Promise<void> {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const { default: BetterSqlite3 } = await import('better-sqlite3');
  const previousPath = process.env.DATABASE_PATH;
  const directory = await mkdtemp('/var/tmp/nassaj-admitted-boot-');
  const databasePath = path.join(directory, 'auth.db');
  process.env.DATABASE_PATH = databasePath;
  runtime.closeConnection();
  runtime.resetRegistry();
  await writeFile(databasePath, '');
  const seed = new BetterSqlite3(databasePath);
  try {
    materializeForwardSnapshot(seed, databasePath, seedBeforeFence);
    prepare(seed);
  } finally {
    seed.close();
  }
  const boot = async () => {
    runtime.setAdmitted(mode === 'admitted');
    try { await runtime.initializeDatabase(); } finally { runtime.setAdmitted(false); }
    runtime.stopReconcileScheduler();
  };
  try {
    // The forward connection opener needs a root-verified context; open it first.
    runtime.getConnection();
    await boot();
    await run(runtime.getConnection(), async () => { runtime.resetRegistry(); await boot(); });
  } finally {
    runtime.setAdmitted(false);
    runtime.closeConnection();
    runtime.resetRegistry();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
}
