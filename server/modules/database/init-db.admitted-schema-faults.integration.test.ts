/**
 * ADR-242 S5(d)/(e): with one catch-up group failing at a time, the admitted
 * boot completes, the health field names the group, the dependent operation
 * refuses with the typed 503 error, an unrelated operation works, and the next
 * boot without the fault clears the group. A second clean boot changes nothing.
 * SQLITE_BUSY from a real second writer degrades a group the same way.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import test, { mock } from 'node:test';

import BetterSqlite3, { type Database } from 'better-sqlite3';

// eslint-disable-next-line boundaries/no-unknown -- Preserve the real builtins-only bootstrap exports in admission tests.
import * as startupContext from '../../bootstrap-startup-context.js';

import { FORWARD_OWNER_ID, withSnapshotBoot, type SnapshotBootRuntime } from './__tests__/admitted-boot-fixture.js';

let admitted = false;
mock.module(new URL('../../bootstrap-startup-context.js', import.meta.url).href, {
  exports: { ...startupContext, requireStartupAdmission: () => admitted },
});

const db = await import('@/modules/database/index.js');
const { resetSchemaCatchupRegistryForTests, SchemaGroupUnavailableError } =
  await import('@/modules/database/schema-catchup-registry.js');
const { runCatchupGroup, catchUpProjectsLink } = await import('@/modules/database/admitted-schema-catchup.js');
const { usageStatisticsV3WriterMode } = await import('@/modules/database/repositories/usage-statistics-v3.db.js');

const runtime: SnapshotBootRuntime = {
  closeConnection: db.closeConnection, getConnection: db.getConnection, initializeDatabase: db.initializeDatabase,
  stopReconcileScheduler: db.stopReconcileScheduler, resetRegistry: resetSchemaCatchupRegistryForTests,
  setAdmitted: (value) => { admitted = value; },
};

/** Statement-level fault injection: an exec whose text matches fails with SQLITE_FULL while armed. */
let fault: RegExp | null = null;
const prototype = (BetterSqlite3 as unknown as { prototype: { exec: (sql: string) => unknown } }).prototype;
const originalExec = prototype.exec;
prototype.exec = function exec(this: unknown, sql: string) {
  if (fault && admitted && fault.test(sql)) throw Object.assign(new Error('injected'), { code: 'SQLITE_FULL' });
  return originalExec.call(this, sql);
};

const refuses = (run: () => unknown) => assert.throws(run, SchemaGroupUnavailableError);
const projectPaths = () => db.projectsDb.getProjectPaths();
const history = () => db.pendingServerActionsDb.listHistory(5);
const jobInput = (id: string) => ({ id, ownerId: FORWARD_OWNER_ID, expectedVersion: '9.9.9',
  idempotencyKeyHash: id.padStart(64, '0'), requestFingerprint: 'c'.repeat(64), strategy: 'git-checkout-v2' as const });
const turnScope = { clientMsgId: 't-1', userId: FORWARD_OWNER_ID, provider: 'claude', sessionId: 's-1' };

type Case = { group: string; fault: RegExp; failed: string[]; dependent: () => void; unrelated: () => unknown };
const CASES: Case[] = [
  { group: 'update_jobs', fault: /ADD COLUMN auto_activate/, failed: ['update_jobs', 'update_jobs_deferral'],
    dependent: () => refuses(() => db.sourceUpdateJobsDb.createOrReuse(jobInput('a'))), unrelated: history },
  { group: 'update_jobs_deferral', fault: /^DROP TABLE IF EXISTS source_update_jobs__new/, failed: ['update_jobs_deferral'],
    dependent: () => refuses(() => db.sourceUpdateJobsDb.createDeferred({ ...jobInput('b'), deferralDeadlineAt: Date.now() + 1000 },
      'awaiting_sessions')), unrelated: () => db.sourceUpdateJobsDb.createOrReuse(jobInput('c')) },
  { group: 'command_board', fault: /ADD COLUMN settled_at/, failed: ['command_board'],
    dependent: () => refuses(history), unrelated: projectPaths },
  { group: 'ingress_receipt', fault: /ADD COLUMN claude_user_uuid/, failed: ['ingress_receipt', 'ingress_delivery'],
    dependent: () => refuses(() => db.messageCoordinationDb.listSteerBySession('s-1')), unrelated: projectPaths },
  { group: 'ingress_delivery', fault: /idx_coordination_steer_session/, failed: ['ingress_delivery'],
    dependent: () => refuses(() => db.messageCoordinationDb.transitionStarted(turnScope, false)), unrelated: projectPaths },
  { group: 'permission_device', fault: /ADD COLUMN device_session_id/, failed: ['permission_device'],
    dependent: () => refuses(() => db.createPermissionAdmission(db.getConnection(), {} as never)), unrelated: projectPaths },
  { group: 'webauthn_step_up', fault: /ADD COLUMN step_up_eligible/, failed: ['webauthn_step_up'],
    dependent: () => refuses(() => db.webauthnCredentialsDb.listStepUpEligibleByUserId(FORWARD_OWNER_ID)),
    unrelated: projectPaths },
  { group: 'user_identities', fault: /ADD COLUMN last_attested_at/, failed: ['user_identities'],
    dependent: () => refuses(() => db.userIdentitiesDb.attestationSummary(FORWARD_OWNER_ID)), unrelated: projectPaths },
  { group: 'projects_link', fault: /ADD COLUMN link_url/, failed: ['projects_link'],
    dependent: () => refuses(projectPaths), unrelated: history },
  { group: 'credential_grants', fault: /^\s*CREATE TABLE IF NOT EXISTS provider_credential_grants/, failed: ['credential_grants'],
    dependent: () => refuses(() => db.credentialGrantsDb.listByOwner(FORWARD_OWNER_ID)), unrelated: projectPaths },
  { group: 'local_models', fault: /^CREATE TABLE IF NOT EXISTS local_model_servers/, failed: ['local_models'],
    dependent: () => refuses(() => db.localModelServersDb.list(FORWARD_OWNER_ID)), unrelated: projectPaths },
  { group: 'connector_provisioning', fault: /^CREATE TABLE IF NOT EXISTS connector_provisioning_locks/,
    failed: ['connector_provisioning'], dependent: () => undefined, unrelated: projectPaths },
  { group: 'usage_v3', fault: /^CREATE TABLE IF NOT EXISTS usage_root_authority_v3/, failed: ['usage_v3'],
    dependent: () => assert.equal(usageStatisticsV3WriterMode(), 'off'), unrelated: projectPaths },
  { group: 'username_lower', fault: /idx_users_username_lower/, failed: ['username_lower'],
    dependent: () => undefined, unrelated: projectPaths },
];

for (const item of CASES) {
  test(`S5(d) ${item.group}: boot completes, the group is named, dependents refuse, the next boot clears it`, async () => {
    const errors = mock.method(console, 'error', () => undefined);
    fault = item.fault;
    try {
      await withSnapshotBoot(runtime, 'admitted', async (_database, reboot) => {
        assert.deepEqual(db.schemaCatchupStatus(), { ready: false, failed: item.failed });
        item.dependent();
        item.unrelated();
        const logged = errors.mock.calls.map(call => String(call.arguments[0]))
          .filter(line => line.startsWith('ADMITTED_SCHEMA_CATCHUP_FAILED'));
        assert.ok(logged.length > 0 && logged.every(line =>
          /^ADMITTED_SCHEMA_CATCHUP_FAILED group=[a-z_0-9]+ code=[A-Z_0-9]+$/.test(line)), logged.join('\n'));
        fault = null;
        await reboot();
        assert.deepEqual(db.schemaCatchupStatus(), { ready: true, failed: [] });
      });
    } finally {
      fault = null;
      errors.mock.restore();
    }
  });
}

test('S5(e): a second admitted boot adds no schema effect', async () => {
  await withSnapshotBoot(runtime, 'admitted', async (database, reboot) => {
    const schema = () => database.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY type, name').all();
    const before = schema();
    await reboot();
    assert.deepEqual(db.getConnection().prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY type, name').all(),
      before);
    assert.deepEqual(db.schemaCatchupStatus(), { ready: true, failed: [] });
  });
});

test('S5(d) SQLITE_BUSY: a real second writer degrades the group, changes nothing, and a retry succeeds', async () => {
  const errors = mock.method(console, 'error', () => undefined);
  const directory = await mkdtemp('/var/tmp/nassaj-admitted-busy-');
  const file = `${directory}/busy.db`;
  const setup = new BetterSqlite3(file);
  setup.pragma('journal_mode = WAL');
  setup.exec("CREATE TABLE projects (project_id TEXT PRIMARY KEY, project_path TEXT)");
  setup.close();
  // A short busy timeout keeps the test fast; production waits 5000 ms on the same code path.
  const subject: Database = new BetterSqlite3(file, { timeout: 100 });
  const holder = new BetterSqlite3(file);
  resetSchemaCatchupRegistryForTests();
  try {
    holder.exec('BEGIN IMMEDIATE');
    assert.equal(runCatchupGroup(subject, 'projects_link', catchUpProjectsLink), false);
    assert.equal(String(errors.mock.calls.at(-1)?.arguments[0]),
      'ADMITTED_SCHEMA_CATCHUP_FAILED group=projects_link code=SQLITE_BUSY');
    holder.exec('ROLLBACK');
    assert.equal((subject.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('projects') WHERE name='link_url'")
      .get() as { n: number }).n, 0);
    assert.equal(runCatchupGroup(subject, 'projects_link', catchUpProjectsLink), true);
    assert.deepEqual(db.schemaCatchupStatus(), { ready: true, failed: [] });
  } finally {
    errors.mock.restore();
    holder.close();
    subject.close();
    resetSchemaCatchupRegistryForTests();
    await rm(directory, { recursive: true, force: true });
  }
});
