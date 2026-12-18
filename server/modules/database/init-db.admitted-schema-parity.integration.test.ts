/**
 * B-1892 / ADR-242 acceptance: an admitted (forward-profile) boot on the
 * measured forward snapshot never runs runMigrations, yet its final schema
 * matches the ordinary boot on the same snapshot (D7 full shape, empty
 * allowlist) and the hot paths that read the catch-up objects work.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { mock } from 'node:test';

import BetterSqlite3, { type Database } from 'better-sqlite3';

// eslint-disable-next-line boundaries/no-unknown -- Preserve the real builtins-only bootstrap exports in admission tests.
import * as startupContext from '../../bootstrap-startup-context.js';

import {
  FORWARD_OWNER_ID, fullShapeOf, materializeForwardSnapshot, shapeGaps,
} from './__tests__/admitted-boot-fixture.js';

let admitted = false;
mock.module(new URL('../../bootstrap-startup-context.js', import.meta.url).href, {
  exports: { ...startupContext, requireStartupAdmission: () => admitted },
});

const {
  closeConnection, credentialGrantsDb, getConnection, initializeDatabase, localModelServersDb, messageCoordinationDb,
  pendingServerActionsDb, projectsDb, schemaCatchupStatus, sourceUpdateJobsDb, stopReconcileScheduler,
  userIdentitiesDb, webauthnCredentialsDb,
} = await import('@/modules/database/index.js');
const { resetSchemaCatchupRegistryForTests } = await import('@/modules/database/schema-catchup-registry.js');

/**
 * Objects the admitted boot may lack or shape differently. Empty: any entry
 * needs a reason and an ADR reference (ADR-242 D7).
 */
const INTENTIONAL_ADMITTED_GAPS: Readonly<Record<string, string>> = Object.freeze({});

/** Boots `initializeDatabase` once on a fresh copy of the snapshot; admitted or the runMigrations path. */
async function withSnapshotBoot(
  mode: 'admitted' | 'migrations', run: (database: Database) => void | Promise<void>,
): Promise<void> {
  const previousPath = process.env.DATABASE_PATH;
  const directory = await mkdtemp('/var/tmp/nassaj-admitted-parity-');
  const databasePath = path.join(directory, 'auth.db');
  process.env.DATABASE_PATH = databasePath;
  closeConnection();
  resetSchemaCatchupRegistryForTests();
  await writeFile(databasePath, '');
  const seed = new BetterSqlite3(databasePath);
  try { materializeForwardSnapshot(seed, databasePath); } finally { seed.close(); }
  try {
    // The forward connection opener needs a root-verified context; the admission
    // decision itself is what this test varies.
    getConnection();
    admitted = mode === 'admitted';
    try { await initializeDatabase(); } finally { admitted = false; }
    stopReconcileScheduler();
    await run(getConnection());
  } finally {
    admitted = false;
    closeConnection();
    resetSchemaCatchupRegistryForTests();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
}

/** Runs every hot-path step and returns each failure with its reason (no step hides another). */
function failedSteps(steps: Record<string, () => void>): string[] {
  const failures: string[] = [];
  for (const [name, run] of Object.entries(steps)) {
    try {
      run();
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return failures;
}

test('ADR-242 D7: the admitted boot builds the full ordinary shape on the forward snapshot', async () => {
  let reference: ReturnType<typeof fullShapeOf> | undefined;
  await withSnapshotBoot('migrations', (database) => { reference = fullShapeOf(database, { withTableSql: true }); });
  await withSnapshotBoot('admitted', (database) => {
    const gaps = shapeGaps(reference!, fullShapeOf(database, { withTableSql: true }))
      .filter(item => !(item.replace(/^(missing|different) /, '') in INTENTIONAL_ADMITTED_GAPS));
    assert.deepEqual(gaps, [], `admitted boot lacks or differs in ${gaps.length} objects:\n${gaps.join('\n')}`);
    assert.deepEqual(schemaCatchupStatus(), { ready: true, failed: [] });
  });
});

test('ADR-242: a turn starts, its history reads and a steer records after an admitted boot', async () => {
  await withSnapshotBoot('admitted', (database) => {
    database.prepare("INSERT INTO projects(project_id, project_path) VALUES ('forward-p', '/var/tmp/forward-p')").run();
    database.prepare(`INSERT INTO sessions(session_id, provider, project_path)
      VALUES ('forward-x', 'claude', '/var/tmp/forward-p')`).run();
    const scope = { clientMsgId: 'forward-turn-1', userId: FORWARD_OWNER_ID, provider: 'claude', sessionId: 'forward-x' };
    assert.equal(messageCoordinationDb.claim({ ...scope, canonicalContent: 'hello', coordinationLevel: 'direct' }).action,
      'dispatch');
    const failures = failedSteps({
      transitionStarted: () => {
        const started = messageCoordinationDb.transitionStarted(scope, false);
        assert.ok(typeof started === 'object' && started.id > 0, 'claimed -> started');
      },
      listBySession: () => assert.equal(messageCoordinationDb.listBySession('forward-x').length, 1),
      insertSteer: () => assert.equal(messageCoordinationDb.insertSteer({
        provider: 'claude', userId: FORWARD_OWNER_ID, clientMsgId: 'forward-steer-1',
        uuid: '6f1c3a52-6f7e-4d1a-9b8e-2f4a5c6d7e8f', payloadSha256: 'a'.repeat(64), sessionId: 'forward-x',
        turnId: 'turn-1', text: 'steer me',
      }), 'inserted'),
      listSteerBySession: () => assert.equal(messageCoordinationDb.listSteerBySession('forward-x').length, 1),
    });
    assert.deepEqual(failures, [], failures.join('\n'));
  });
});

test('ADR-242: projects, passkeys, SSO, grants, local models, update jobs and the command board work', async () => {
  await withSnapshotBoot('admitted', () => {
    const failures = failedSteps({
      createProjectPath: () => assert.equal(projectsDb.createProjectPath('/var/tmp/forward-project', null,
        FORWARD_OWNER_ID, { preserveArchived: true }).outcome, 'created'),
      listStepUpEligible: () => assert.deepEqual(
        webauthnCredentialsDb.listStepUpEligibleByUserId(FORWARD_OWNER_ID), []),
      attestationSummary: () => assert.deepEqual(userIdentitiesDb.attestationSummary(FORWARD_OWNER_ID),
        { linkCount: 0, latestAttestedAt: null }),
      credentialGrants: () => assert.deepEqual(credentialGrantsDb.listByOwner(FORWARD_OWNER_ID), []),
      localModels: () => assert.deepEqual(localModelServersDb.list(FORWARD_OWNER_ID), []),
      updateJob: () => assert.ok(sourceUpdateJobsDb.createOrReuse({ id: 'forward-job', ownerId: FORWARD_OWNER_ID,
        expectedVersion: '9.9.9', idempotencyKeyHash: 'b'.repeat(64), requestFingerprint: 'c'.repeat(64),
        strategy: 'git-checkout-v2', autoActivate: true })),
      commandBoard: () => assert.deepEqual(pendingServerActionsDb.listHistory(10), []),
    });
    assert.deepEqual(failures, [], failures.join('\n'));
  });
});

test('ADR-242 D2: the admitted connection options wait up to 5 s on a busy database', async () => {
  // openExistingStartupConnection opens with exactly these options and sets no busy_timeout
  // itself; better-sqlite3's default `timeout` (5000 ms) is what bounds SQLITE_BUSY there.
  const directory = await mkdtemp('/var/tmp/nassaj-admitted-busy-');
  const databasePath = path.join(directory, 'auth.db');
  try {
    new BetterSqlite3(databasePath).close();
    const database = new BetterSqlite3(databasePath, { fileMustExist: true, readonly: false });
    try { assert.equal(database.pragma('busy_timeout', { simple: true }), 5000); } finally { database.close(); }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
