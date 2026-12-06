/**
 * ADR-242 D3 / T-2 (group 11): after an admitted boot on the forward snapshot
 * the provisioning tables exist, the eligibility table stays empty, and the real
 * provisioning route answers the normal "not eligible" response (never a 500),
 * also when the schema group failed at boot.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test, { mock } from 'node:test';

import type { Database } from 'better-sqlite3';
import express from 'express';

// eslint-disable-next-line boundaries/no-unknown -- Preserve the real builtins-only bootstrap exports in admission tests.
import * as startupContext from '../../bootstrap-startup-context.js';

import { FORWARD_OWNER_ID, withSnapshotBoot, type SnapshotBootRuntime } from './__tests__/admitted-boot-fixture.js';

let admitted = false;
mock.module(new URL('../../bootstrap-startup-context.js', import.meta.url).href, {
  exports: { ...startupContext, requireStartupAdmission: () => admitted },
});

const { closeConnection, getConnection, initializeDatabase, schemaCatchupStatus, stopReconcileScheduler } =
  await import('@/modules/database/index.js');
const { resetSchemaCatchupRegistryForTests } = await import('@/modules/database/schema-catchup-registry.js');
// eslint-disable-next-line boundaries/dependencies -- the acceptance drives the real provisioning route and service.
const { createConnectorProvisioningRoutes } = await import('@/modules/connectors/connector-provisioning.routes.js');
// eslint-disable-next-line boundaries/dependencies -- the acceptance drives the real provisioning route and service.
const { ConnectorProvisioningService } = await import('@/modules/connectors/connector-provisioning.service.js');

const runtime: SnapshotBootRuntime = {
  closeConnection, getConnection, initializeDatabase, stopReconcileScheduler,
  resetRegistry: resetSchemaCatchupRegistryForTests, setAdmitted: (value) => { admitted = value; },
};
const ORIGIN = 'https://existing.example';
const CSRF = 'c'.repeat(64);

const installationIdOf = (db: Database): string =>
  (db.prepare('SELECT installation_id AS id FROM connector_installations WHERE singleton = 1').get() as { id: string }).id;

/** POSTs a provisioning start and GETs an unknown attempt through the real route and service. */
async function callRoutes(db: Database): Promise<{ post: Response; get: Response }> {
  const installationId = installationIdOf(db);
  const now = Date.now();
  const origins = { resolve: () => ({ canonicalOrigin: ORIGIN, originRevision: 1, callbackUrl: `${ORIGIN}/cb` }) };
  const service = new ConnectorProvisioningService(db, installationId, origins as never, () => false);
  const app = express();
  app.use(express.json());
  app.use('/provisioning', createConnectorProvisioningRoutes({ service, installationId, origins: origins as never,
    resolveIdentity: () => ({ userId: FORWARD_OWNER_ID, role: 'owner' }), now: () => now,
    readRecentSession: () => ({ installationId, userId: FORWARD_OWNER_ID, authTimeMs: now - 1, expiresAtMs: now + 30_000,
      csrfTokenHash: createHash('sha256').update(CSRF).digest('hex') }) }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const post = await fetch(`${base}/provisioning`, { method: 'POST', headers: { 'content-type': 'application/json',
      origin: ORIGIN, 'x-csrf-token': CSRF, 'idempotency-key': 'admitted-provisioning-1' },
    body: JSON.stringify({ providerId: 'notion' }) });
    const get = await fetch(`${base}/provisioning/unknown-attempt`);
    return { post, get };
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

test('group 11: the admitted node is never eligible; the route answers not-eligible, the table stays empty', async () => {
  await withSnapshotBoot(runtime, 'admitted', async (db) => {
    assert.deepEqual(schemaCatchupStatus(), { ready: true, failed: [] });
    const { post, get } = await callRoutes(db);
    assert.equal(post.status, 409);
    assert.deepEqual(await post.json(), { code: 'CONNECTOR_PROVISIONING_NEW_INSTALL_REQUIRED' });
    assert.equal(get.status, 404);
    const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    assert.equal(count('connector_provisioning_installation_eligibility'), 0);
    assert.equal(count('connector_provisioning_attempts'), 0);
  });
});

test('group 11 failed: the route still answers not-eligible and 404, never a SQLite 500', async () => {
  await withSnapshotBoot(runtime, 'admitted', async (db) => {
    assert.deepEqual(schemaCatchupStatus().failed, ['connector_provisioning']);
    const { post, get } = await callRoutes(db);
    assert.equal(post.status, 409);
    assert.deepEqual(await post.json(), { code: 'CONNECTOR_PROVISIONING_NEW_INSTALL_REQUIRED' });
    assert.equal(get.status, 404);
  }, (db) => {
    // A foreign attempts table makes the group's CREATE INDEX fail (no such column); the group rolls back.
    db.exec('CREATE TABLE connector_provisioning_attempts (x INTEGER)');
  });
});
