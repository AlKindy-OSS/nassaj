/**
 * ADR-273 §6.3 (review C1): a node upgraded from 2.4.0.6 whose members share a credential must
 * start. The database is built from the schema that tag's own `initializeDatabase` wrote
 * (`__fixtures__/schema-v2.4.0.6.json`), with the connector tables that put every migration of an
 * installed node inside the connector fence's transaction, one grant and one choice.
 * Runner: node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { afterEach, mock } from 'node:test';

import Database from 'better-sqlite3';

// eslint-disable-next-line boundaries/no-unknown -- the real builtins-only bootstrap exports.
import * as startupContext from '../../bootstrap-startup-context.js';

let admitted = false;
mock.module(new URL('../../bootstrap-startup-context.js', import.meta.url).href, {
  exports: { ...startupContext, requireStartupAdmission: () => admitted },
});

const { closeConnection, getConnection } = await import('@/modules/database/connection.js');
const { initializeDatabase } = await import('@/modules/database/init-db.js');
const { stopReconcileScheduler } = await import('@/modules/database/project-reconcile.service.js');
const { migrateConnectorAuthSchema } = await import('@/modules/database/connector-auth.migration.js');
const { migrateConnectorPolicyV2Substrate } = await import('@/modules/database/connector-policy-v2.migration.js');
/* eslint-disable boundaries/dependencies -- the test installs the real connector fence. */
const { openOrCreateConnectorRuntimeAuthorityRoot } = await import('@/modules/connectors/connector-runtime-authority-root.js');
const { reinstallConnectorRuntimeFence } = await import('@/modules/connectors/connector-runtime-fence.js');
/* eslint-enable boundaries/dependencies */
const { credentialRegistryParityHolds } = await import('@/modules/database/credential-registry.migration.js');

type SchemaObject = { type: string; name: string; sql: string };
const V2406 = JSON.parse(fs.readFileSync(new URL('./__fixtures__/schema-v2.4.0.6.json', import.meta.url), 'utf8')) as { objects: SchemaObject[] };

const directories: string[] = [];
afterEach(() => {
  admitted = false;
  mock.restoreAll();
  closeConnection();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const FENCE_TABLES = ['connector_runtime_anchor', 'connector_runtime_control', 'connector_runtime_writer_lease'];

/** Installs the connector identity and fence of an installed node through their own modules. */
function installConnectorFence(db: Database.Database, target: string): void {
  migrateConnectorAuthSchema(db);
  const installation = migrateConnectorPolicyV2Substrate(db);
  db.prepare('INSERT INTO connector_m5_installation_origin VALUES (?, ?, ?)').run(installation, 'https://node.example', Date.now());
  reinstallConnectorRuntimeFence(db, openOrCreateConnectorRuntimeAuthorityRoot(`${target}.connector-runtime-authority.json`).authority);
}

/** A 2.4.0.6 database: that tag's schema, the connector fence, two members, a grant and a choice. */
function seededNode({ grant = true } = {}): string {
  const directory = fs.mkdtempSync('/var/tmp/nassaj-v2406-');
  directories.push(directory);
  const target = path.join(directory, 'db.sqlite');
  const db = new Database(target);
  db.pragma('journal_mode = WAL');
  const create = (type: string) => V2406.objects
    .filter((object) => object.type === type && !FENCE_TABLES.includes(object.name))
    .filter((object) => !db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(object.name))
    .forEach((object) => db.exec(object.sql));
  for (const type of ['table', 'index', 'view']) create(type);
  db.exec("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'owner', 'x', 'owner'), (2, 'member', 'x', 'user')");
  db.prepare("INSERT INTO app_config (key, value) VALUES ('jwt_secret', ?)").run('a'.repeat(40));
  db.exec("INSERT INTO vapid_keys (public_key, private_key) VALUES ('public', 'private')");
  if (grant) {
    db.exec("INSERT INTO provider_credential_grants (owner_user_id, grantee_user_id, provider) VALUES (1, 2, 'claude')");
    db.exec("INSERT INTO provider_credential_selections (grantee_user_id, provider, owner_user_id) VALUES (2, 'claude', 1)");
  }
  installConnectorFence(db, target);
  create('trigger');
  db.close();
  process.env.DATABASE_PATH = target;
  return target;
}

const boot = async () => { await initializeDatabase(); stopReconcileScheduler(); };
const snapshots = (target: string): string[] => {
  const directory = path.join(path.dirname(target), 'migration-backups');
  return fs.existsSync(directory) && fs.statSync(directory).isDirectory()
    ? fs.readdirSync(directory).filter((name) => name.endsWith('-pre-credential-registry.sqlite')) : [];
};
const registry = () => ({
  grants: getConnection().prepare('SELECT credential_id AS id, grantee_user_id AS grantee FROM credential_grants').all(),
  defaults: getConnection().prepare('SELECT user_id AS user, credential_id AS id FROM credential_defaults').all(),
});
const EXPECTED = { grants: [{ id: 'p1-claude', grantee: 2 }], defaults: [{ user: 2, id: 'p1-claude' }] };

/** The schema and the sharing rows, read on a fresh connection as an older version would. */
function stateOf(target: string) {
  const db = new Database(target, { readonly: true });
  const state = {
    schema: db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY type, name').all(),
    grants: db.prepare('SELECT owner_user_id, grantee_user_id, provider, declined_at FROM provider_credential_grants').all(),
    users: db.prepare('SELECT id, username FROM users ORDER BY id').all(),
  };
  db.close();
  return state;
}

test('a 2.4.0.6 node with a shared credential starts, keeps the share, and one snapshot precedes the change', async () => {
  const target = seededNode();
  await boot();
  assert.deepEqual(registry(), EXPECTED);
  assert.equal(credentialRegistryParityHolds(), true);
  assert.equal(snapshots(target).length, 1);
  const copy = new Database(path.join(path.dirname(target), 'migration-backups', snapshots(target)[0]), { readonly: true });
  assert.equal(copy.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'credentials'").get(), undefined, 'the copy is the database before the change');
  assert.equal((copy.prepare('SELECT COUNT(*) AS n FROM provider_credential_grants').get() as { n: number }).n, 1);
  copy.close();
  closeConnection();
  await boot();
  assert.deepEqual(registry(), EXPECTED);
  assert.equal(snapshots(target).length, 1, 'a second start changes nothing and copies nothing');
});

test('the root-admitted start of the same node brings the same registry', async () => {
  const target = seededNode();
  getConnection(); // the admitted opener needs the launcher's own file identity
  admitted = true;
  for (let start = 0; start < 2; start += 1) {
    await boot();
    assert.deepEqual(registry(), EXPECTED);
  }
  assert.equal(credentialRegistryParityHolds(), true);
  assert.equal(snapshots(target).length, 0, 'the root update takes its own copy');
});

test('a node with no shares takes no snapshot', async () => {
  const target = seededNode({ grant: false });
  await boot();
  assert.deepEqual(registry(), { grants: [], defaults: [] });
  assert.equal(snapshots(target).length, 0);
});

test('a snapshot that fails stops the start before anything changed', async () => {
  const target = seededNode();
  const before = stateOf(target);
  fs.writeFileSync(path.join(path.dirname(target), 'migration-backups'), 'not a directory');
  await assert.rejects(boot(), /migration_backup_required/);
  closeConnection();
  assert.deepEqual(stateOf(target), before, 'version 2.4.0.6 opens it as it left it');
  fs.rmSync(path.join(path.dirname(target), 'migration-backups'));
  await boot();
  assert.deepEqual(registry(), EXPECTED, 'and the next start completes');
});

test('low disk space is said plainly, before anything changed', async () => {
  const target = seededNode();
  const before = stateOf(target);
  mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 4096 }));
  await assert.rejects(boot(), /Not enough disk space.*\d+ MB.*was not changed/s);
  closeConnection();
  assert.deepEqual(stateOf(target), before);
  assert.equal(snapshots(target).length, 0);
});

test('the room a killed start took is given back before the space is judged', async () => {
  const target = seededNode();
  const backups = path.join(path.dirname(target), 'migration-backups');
  fs.mkdirSync(backups, { mode: 0o700 });
  const leftover = path.join(backups, `2026-01-01T00-00-00-000Z-${2 ** 30}-1-${'a'.repeat(16)}-pre-credential-registry.sqlite.partial`);
  fs.writeFileSync(leftover, Buffer.alloc(4096, 1), { mode: 0o600 });
  mock.method(fs, 'statfsSync', () => ({ bavail: fs.existsSync(leftover) ? 0 : 2 ** 30, bsize: 4096 }));
  await boot();
  assert.deepEqual(registry(), EXPECTED);
  assert.equal(snapshots(target).length, 1);
});
