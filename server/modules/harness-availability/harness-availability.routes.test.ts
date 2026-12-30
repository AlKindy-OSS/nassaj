/**
 * ADR-258 (T-2231) S1 acceptance: the owner's harness switch over the real
 * router, real migrations and a throwaway database. Table-driven over the
 * closed list; no harness is special-cased.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, afterEach, before } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';

import { appConfigDb, closeConnection, getConnection, initializeDatabase, userDb } from '@/modules/database/index.js';

import {
  BODY_AXIS_IDS,
  HARNESS_AVAILABILITY_KEY,
  HARNESS_DEFAULT_CONFIRMED_KEY,
  OWNER_TOGGLEABLE_HARNESS_IDS,
  type BodyAxisId,
} from '../../../shared/harness-availability.contract.js';

/** The default with no stored choice: the first harness in body-axis order (claude). */
const UNSET_DEFAULT = OWNER_TOGGLEABLE_HARNESS_IDS[0];

import { createHarnessAvailabilityRouter } from './harness-availability.routes.js';
import {
  availabilityRefusal,
  availabilityRefusalOfRunProvider,
  resolveDefaultHarness,
  resolveDefaultHarnessAmong,
} from './harness-availability.service.js';

type TestUser = { id: number; role: string };
type Json = Record<string, any>;

let currentUser: TestUser | null = null;
let server: Server;
let baseUrl = '';
let dbDir = '';
let owner: TestUser;
let member: TestUser;
let makeUser: (name: string, role: 'owner' | 'user') => TestUser;
const broadcasts: number[] = [];
const originalAcpSetting = process.env.NASSAJ_AGY_ACP;

async function call(method: 'GET' | 'PUT', user: TestUser | null, body?: unknown) {
  currentUser = user;
  const response = await fetch(`${baseUrl}/api/harness-availability`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Json };
}

const auditRows = () => getConnection()
  .prepare("SELECT user_id, metadata FROM audit_log WHERE action = 'harness_availability_changed' ORDER BY id")
  .all() as { user_id: number; metadata: string }[];

const storeRaw = (value: string) => getConnection()
  .prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  .run(HARNESS_AVAILABILITY_KEY, value);

const readStoredRow = () => (getConnection().prepare('SELECT value FROM app_config WHERE key = ?')
  .get(HARNESS_AVAILABILITY_KEY) as { value: string }).value;

/** A save that turns `id` off; names another default when `id` is the current one. */
function disableBody(id: BodyAxisId, revision = 0) {
  const other = OWNER_TOGGLEABLE_HARNESS_IDS.find(candidate => candidate !== id) ?? null;
  return { disabled: [id], defaultHarness: id === UNSET_DEFAULT ? other : null, revision };
}

before(async () => {
  delete process.env.NASSAJ_AGY_ACP;
  closeConnection();
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-routes-db-'));
  process.env.DATABASE_PATH = path.join(dbDir, 'db.sqlite');
  await initializeDatabase();
  makeUser = (name, role) => {
    const created = userDb.createUser(name, 'hash', 'user') as { id: number };
    if (role !== 'user') userDb.setRole(created.id, role);
    return { id: created.id, role };
  };
  owner = makeUser('ha_owner', 'owner');
  member = makeUser('ha_member', 'user');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { user: TestUser | null }).user = currentUser;
    next();
  });
  app.use('/api/harness-availability', createHarnessAvailabilityRouter({ onChanged: revision => broadcasts.push(revision) }));
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  delete process.env.NASSAJ_AGY_ACP;
  getConnection().prepare("DELETE FROM app_config WHERE key LIKE 'harness_availability.%'").run();
  getConnection().prepare("DELETE FROM audit_log WHERE action = 'harness_availability_changed'").run();
  broadcasts.length = 0;
});

after(async () => {
  if (originalAcpSetting !== undefined) process.env.NASSAJ_AGY_ACP = originalAcpSetting;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeConnection();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('no row: every toggleable harness is enabled, revision 0, the same answer for every role', async () => {
  const ownerView = await call('GET', owner);
  const memberView = await call('GET', member);
  assert.equal(ownerView.status, 200);
  assert.deepEqual(ownerView.json, {
    enabled: [...OWNER_TOGGLEABLE_HARNESS_IDS], default: UNSET_DEFAULT, revision: 0, defaultConfirmed: false,
    antigravityPermissionModes: ['bypassPermissions'],
  });
  assert.deepEqual(memberView.json, ownerView.json);
  for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) assert.equal(availabilityRefusal(id), null, id);
});

test('T-1006: members see only the permission modes supported by the current Antigravity transport', async () => {
  const selectable = ['default', 'acceptEdits', 'bypassPermissions', 'plan'];
  for (const value of ['1', 'TRUE', ' On ', 'yes', '0', 'false', 'unknown-setting']) {
    process.env.NASSAJ_AGY_ACP = value;
    const response = await call('GET', member);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, {
      enabled: [...OWNER_TOGGLEABLE_HARNESS_IDS], default: UNSET_DEFAULT, revision: 0, defaultConfirmed: false,
      antigravityPermissionModes: ['0', 'false', 'unknown-setting'].includes(value) ? ['bypassPermissions'] : selectable,
    });
  }
  assert.deepEqual(auditRows(), []);
  assert.deepEqual(broadcasts, []);
});

for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) {
  test(`owner turns ${id} off: refused for launches, audited once, broadcast by revision only`, async () => {
    const saved = await call('PUT', owner, disableBody(id));
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.deepEqual(saved.json.antigravityPermissionModes, ['bypassPermissions']);
    assert.equal(saved.json.revision, 1);
    assert.ok(!saved.json.enabled.includes(id));
    assert.notEqual(saved.json.default, id);
    assert.deepEqual((await call('GET', member)).json, saved.json, 'members see the same answer');
    assert.deepEqual(availabilityRefusal(id), { code: 'harness_disabled', retryable: false });
    for (const other of OWNER_TOGGLEABLE_HARNESS_IDS.filter(candidate => candidate !== id)) {
      assert.equal(availabilityRefusal(other), null, other);
    }
    assert.notEqual(resolveDefaultHarness(id), id, 'a member choice of a disabled harness resolves away');
    const rows = auditRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, owner.id);
    assert.deepEqual(JSON.parse(rows[0].metadata).to.disabled, [id]);
    assert.deepEqual(broadcasts, [1]);

    const reenabled = await call('PUT', owner, { disabled: [], defaultHarness: null, revision: 1 });
    assert.equal(reenabled.status, 200);
    assert.equal(availabilityRefusal(id), null);
    assert.equal(resolveDefaultHarness(id), id, 'A15: re-enabling brings the member choice back');
  });
}

test('B1: a GLM carrier run needs opencode; a hosted GLM turn without a binary does not', () => {
  storeRaw(JSON.stringify({ disabled: ['opencode'], defaultHarness: null, revision: 1 }));
  assert.deepEqual(availabilityRefusalOfRunProvider('glm'), { code: 'harness_disabled', retryable: false });
  assert.equal(availabilityRefusalOfRunProvider('glm', { hostedWithoutHarness: true }), null);
  assert.deepEqual(availabilityRefusalOfRunProvider('opencode', { hostedWithoutHarness: true }),
    { code: 'harness_disabled', retryable: false }, 'the flag never frees a real body');
  assert.equal(availabilityRefusalOfRunProvider('deepseek'), null);
});

test('statically disabled and retired bodies are refused; ids outside the axis are not', () => {
  for (const id of BODY_AXIS_IDS.filter(candidate => !OWNER_TOGGLEABLE_HARNESS_IDS.includes(candidate))) {
    assert.deepEqual(availabilityRefusal(id), { code: 'harness_disabled', retryable: false }, id);
  }
  for (const id of [null, undefined, 'deepseek', 'kimi', 'plain-shell']) assert.equal(availabilityRefusal(id), null);
});

test('B2: a corrupt row refuses launches retryably; GET is 503; the owner save at revision 0 repairs it', async () => {
  storeRaw('{not json');
  for (const id of OWNER_TOGGLEABLE_HARNESS_IDS) {
    assert.deepEqual(availabilityRefusal(id), { code: 'harness_availability_unavailable', retryable: true }, id);
  }
  assert.throws(() => resolveDefaultHarness(), { code: 'harness_availability_unavailable' });
  const read = await call('GET', member);
  assert.equal(read.status, 503);
  assert.equal(read.json.code, 'harness_availability_unavailable');
  const repaired = await call('PUT', owner, { disabled: [], defaultHarness: null, revision: 0 });
  assert.equal(repaired.status, 200);
  assert.equal(repaired.json.revision, 1);
  assert.equal(JSON.parse(auditRows()[0].metadata).from, null);
});

test('a stored row that breaks last_enabled reads as corrupt', () => {
  storeRaw(JSON.stringify({ disabled: [...OWNER_TOGGLEABLE_HARNESS_IDS], defaultHarness: null, revision: 3 }));
  assert.equal(availabilityRefusal(OWNER_TOGGLEABLE_HARNESS_IDS[0])?.code, 'harness_availability_unavailable');
});

test('B3: a stale revision answers 409 with the current state and changes nothing', async () => {
  const [first, second] = OWNER_TOGGLEABLE_HARNESS_IDS.slice(1);
  process.env.NASSAJ_AGY_ACP = '1';
  const saved = await call('PUT', owner, { disabled: [first], defaultHarness: null, revision: 0 });
  assert.equal(saved.status, 200);
  assert.ok(!('antigravityPermissionModes' in JSON.parse(readStoredRow())));
  process.env.NASSAJ_AGY_ACP = '0';
  const stale = await call('PUT', owner, { disabled: [second], defaultHarness: null, revision: 0 });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'harness_availability_conflict');
  assert.deepEqual(stale.json.antigravityPermissionModes, ['bypassPermissions']);
  assert.deepEqual(saved.json.antigravityPermissionModes, ['default', 'acceptEdits', 'bypassPermissions', 'plan']);
  assert.equal(stale.json.revision, 1);
  assert.ok(!stale.json.enabled.includes(first));
  assert.equal(auditRows().length, 1);
});

test('B4: a non-owner PUT is 403; nothing changes; no audit row', async () => {
  const refused = await call('PUT', member, disableBody(OWNER_TOGGLEABLE_HARNESS_IDS[1]));
  assert.equal(refused.status, 403);
  assert.equal((await call('GET', owner)).json.revision, 0);
  assert.equal(auditRows().length, 0);
  assert.deepEqual(broadcasts, []);
});

test('B6: the last enabled harness cannot be turned off', async () => {
  const res = await call('PUT', owner, { disabled: [...OWNER_TOGGLEABLE_HARNESS_IDS], defaultHarness: null, revision: 0 });
  assert.equal(res.status, 400);
  assert.deepEqual(res.json, { error: 'Invalid harness availability.', code: 'invalid_harness_availability', reason: 'last_enabled' });
  assert.equal(auditRows().length, 0);
});

test('B8: turning off the current default needs a new enabled default in the same request', async () => {
  const [current, next] = OWNER_TOGGLEABLE_HARNESS_IDS;
  const refused = await call('PUT', owner, { disabled: [current], defaultHarness: null, revision: 0 });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.reason, 'default_disabled');
  const selfDisabled = await call('PUT', owner, { disabled: [next], defaultHarness: next, revision: 0 });
  assert.equal(selfDisabled.json.reason, 'default_disabled');
  const saved = await call('PUT', owner, { disabled: [current], defaultHarness: next, revision: 0 });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.default, next);
});

test('strict body: unknown keys, unknown ids and bad revisions are malformed', async () => {
  const strictOwner = makeUser('ha_strict_owner', 'owner');
  for (const body of [
    { disabled: [], defaultHarness: null, revision: 0, extra: 1 },
    { disabled: [], defaultHarness: null, revision: 0, antigravityPermissionModes: ['bypassPermissions'] },
    { disabled: ['nope'], defaultHarness: null, revision: 0 },
    { disabled: [], defaultHarness: null, revision: -1 },
    { disabled: [], defaultHarness: null },
    [],
  ]) {
    const res = await call('PUT', strictOwner, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.json.reason, 'malformed');
  }
});

test('the generic app_config writer refuses the reserved prefix', () => {
  assert.throws(() => appConfigDb.set(HARNESS_AVAILABILITY_KEY, '{}'), /APP_CONFIG_RESERVED_PREFIX/);
});

test('a surface that runs only some harnesses gets the node default when it can, else the first it can run', () => {
  const [first, second] = OWNER_TOGGLEABLE_HARNESS_IDS;
  storeRaw(JSON.stringify({ disabled: [], defaultHarness: second, revision: 1 }));
  assert.equal(resolveDefaultHarnessAmong([first, second]), second);
  assert.equal(resolveDefaultHarnessAmong([first]), first);
  storeRaw(JSON.stringify({ disabled: [first], defaultHarness: second, revision: 2 }));
  assert.equal(resolveDefaultHarnessAmong([first]), null);
});

test('no stored row: a surface without a named provider starts on claude (body-axis fallback)', () => {
  // beforeEach already removed every harness_availability.* row.
  assert.equal(resolveDefaultHarnessAmong(['claude', 'codex', 'opencode', 'glm']), 'claude');
  assert.equal(resolveDefaultHarness(), 'claude');
});

test('the PUT is rate limited per user', async () => {
  const busyOwner = makeUser('ha_busy_owner', 'owner');
  const statuses: number[] = [];
  for (let attempt = 0; attempt < 21; attempt += 1) statuses.push((await call('PUT', busyOwner, [])).status);
  assert.deepEqual([...new Set(statuses)], [400, 429]);
  assert.equal(statuses.at(-1), 429);
});

// T-2237: the one-time "default agent confirmed" marker (onboarding and the
// post-update prompt). Per node, stored beside the switch, never per browser.
const markerRow = () => getConnection().prepare('SELECT value FROM app_config WHERE key = ?')
  .get(HARNESS_DEFAULT_CONFIRMED_KEY) as { value: string } | undefined;

// The write limiter is keyed by user, so each case saves as its own owner.
test('T-2237: an upgraded node has no marker; an ordinary save does not set it', async () => {
  const owner = makeUser('ha_marker_plain', 'owner');
  const saved = await call('PUT', owner, { disabled: [], defaultHarness: UNSET_DEFAULT, revision: 0 });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.defaultConfirmed, false);
  assert.equal((await call('GET', member)).json.defaultConfirmed, false);
  assert.equal(markerRow(), undefined);
});

test('T-2237: the owner confirms the default once; the marker is stored per node and stays', async () => {
  const owner = makeUser('ha_marker_confirm', 'owner');
  const chosen = OWNER_TOGGLEABLE_HARNESS_IDS.find(id => id !== UNSET_DEFAULT) as BodyAxisId;
  const saved = await call('PUT', owner, { disabled: [], defaultHarness: chosen, revision: 0, confirmDefault: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.default, chosen);
  assert.equal(saved.json.defaultConfirmed, true);
  assert.deepEqual((await call('GET', member)).json, saved.json, 'every member reads the same marker');
  const firstStamp = markerRow()?.value;
  assert.ok(firstStamp && !Number.isNaN(Date.parse(firstStamp)), 'the marker is an ISO time');
  assert.equal(JSON.parse(auditRows()[0].metadata).defaultConfirmed, true);
  assert.equal(auditRows()[0].user_id, owner.id);

  const later = await call('PUT', owner, { disabled: [], defaultHarness: UNSET_DEFAULT, revision: 1 });
  assert.equal(later.json.defaultConfirmed, true, 'a later ordinary save keeps the marker');
  const again = await call('PUT', owner, { disabled: [], defaultHarness: chosen, revision: 2, confirmDefault: true });
  assert.equal(again.status, 200);
  assert.equal(markerRow()?.value, firstStamp, 'the first confirmation time is kept');
  assert.deepEqual(JSON.parse(readStoredRow()), { disabled: [], defaultHarness: chosen, revision: 3 },
    'the switch row keeps its closed three-key shape');
});

test('T-2237: a confirmation must name an enabled default and be exactly true', async () => {
  const strictOwner = makeUser('ha_confirm_owner', 'owner');
  for (const body of [
    { disabled: [], defaultHarness: null, revision: 0, confirmDefault: true },
    { disabled: [], defaultHarness: UNSET_DEFAULT, revision: 0, confirmDefault: false },
    { disabled: [], defaultHarness: UNSET_DEFAULT, revision: 0, confirmDefault: 'yes' },
  ]) {
    const res = await call('PUT', strictOwner, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.json.reason, 'malformed');
  }
  const off = await call('PUT', strictOwner,
    { disabled: [UNSET_DEFAULT], defaultHarness: UNSET_DEFAULT, revision: 0, confirmDefault: true });
  assert.equal(off.json.reason, 'default_disabled');
  assert.equal(markerRow(), undefined);
});

test('T-2237: a member cannot confirm, and a stale confirmation changes nothing', async () => {
  const owner = makeUser('ha_marker_stale', 'owner');
  const body = { disabled: [], defaultHarness: UNSET_DEFAULT, revision: 0, confirmDefault: true };
  assert.equal((await call('PUT', member, body)).status, 403);
  assert.equal(markerRow(), undefined);
  assert.equal((await call('PUT', owner, { disabled: [], defaultHarness: null, revision: 0 })).status, 200);
  const stale = await call('PUT', owner, body);
  assert.equal(stale.status, 409);
  assert.equal(stale.json.defaultConfirmed, false);
  assert.equal(markerRow(), undefined);
});

test('T-2237: a stored switch row that carries the confirmation key reads as corrupt', () => {
  storeRaw(JSON.stringify({ disabled: [], defaultHarness: UNSET_DEFAULT, revision: 1, confirmDefault: true }));
  assert.equal(availabilityRefusal(UNSET_DEFAULT)?.code, 'harness_availability_unavailable');
});
