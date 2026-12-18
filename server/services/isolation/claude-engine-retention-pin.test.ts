/**
 * ADR-259 acceptance 3 (F1): "Claude is not special."
 *
 * On a fixture home with NO /etc link: after the boot pin and before any spawn the
 * operator's source file and every isolated user's file read `cleanupPeriodDays`
 * 3650, and the status reports `etcLink: false` with `ok: true`. A hand edit back to
 * 14 is corrected by the next tick with an audit entry; a second tick writes nothing.
 * Saving the retention days in Settings leaves 3650 in place.
 *
 * The real-CLI part is opt-in and refuses to run on a host whose /etc/claude-code
 * managed tier exists (that file would override the scratch config dir):
 *   NASSAJ_TEST_REAL_CLAUDE_BINARY=$(command -v claude) TMPDIR=/var/tmp \
 *     node scripts/run-isolated-node-tests.mjs server <this file>
 */
// FIRST import — HOME becomes a /var/tmp sandbox.
// eslint-disable-next-line import-x/order -- must evaluate before every other import
import { SANDBOX_HOME } from '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test, { after, before } from 'node:test';

import express from 'express';

import {
  closeConnection, getConnection, initializeDatabase, stopReconcileScheduler, userDb,
} from '@/modules/database/index.js';
/* eslint-disable boundaries/dependencies -- the boot pin and the sweep tick are the units under test. */
import {
  configureRetentionSweep, getRetentionSweepStatus, pinEngineRetentionAtBoot, runRetentionSweepTick,
} from '@/modules/providers/services/retention-sweep.service.js';
/* eslint-enable boundaries/dependencies */

import { ENGINE_RETENTION_PIN_DAYS, pinEngineRetention, readEngineRetentionPin } from './claude-managed-settings.js';
import { userConfigDir } from './provision-user-dirs.js';

const DAY = 86_400_000;
const REAL_BINARY = process.env.NASSAJ_TEST_REAL_CLAUDE_BINARY?.trim() || '';
const ETC_MANAGED = '/etc/claude-code/managed-settings.json';
const realSkip = !REAL_BINARY || !fs.existsSync(REAL_BINARY)
  ? 'set NASSAJ_TEST_REAL_CLAUDE_BINARY to run'
  : fs.existsSync(ETC_MANAGED) ? `${ETC_MANAGED} exists on this host and overrides any scratch config` : false;

let dbDir = '';
let clock = Date.now();
const operatorDir = path.join(SANDBOX_HOME, '.claude');
const sourceFile = path.join(operatorDir, 'settings.json');
const managedFile = path.join(operatorDir, 'managed-settings.json');
const etcLink = path.join(SANDBOX_HOME, 'etc-claude-code', 'managed-settings.json');
const memberFiles: string[] = [];

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
};
const pinAudits = () => getConnection().prepare("SELECT metadata FROM audit_log WHERE action = 'engine_retention_pin_restored'")
  .all() as Array<{ metadata: string }>;

before(async () => {
  closeConnection();
  dbDir = fs.mkdtempSync(path.join(SANDBOX_HOME, 'db-'));
  process.env.DATABASE_PATH = path.join(dbDir, 'db.sqlite');
  await initializeDatabase();
  stopReconcileScheduler();
  writeJson(sourceFile, { cleanupPeriodDays: 14, theme: 'light', permissions: { allow: ['Read'] } });
  for (const name of ['adr259_pin_owner', 'adr259_pin_member']) {
    const user = userDb.createUser(name, 'hash', name.endsWith('owner') ? 'owner' : 'user');
    const file = path.join(userConfigDir(user.id, '.claude'), 'settings.json');
    writeJson(file, { cleanupPeriodDays: 14, theme: 'dark' });
    memberFiles.push(file);
  }
  configureRetentionSweep({ now: () => clock, etcManagedPath: etcLink, notifyOwner: () => undefined });
});

after(() => {
  closeConnection();
  delete process.env.DATABASE_PATH;
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('AT3: after boot and before any spawn every source file reads 3650; no /etc link is reported, not failed', () => {
  pinEngineRetentionAtBoot();
  assert.equal(readJson(sourceFile).cleanupPeriodDays, ENGINE_RETENTION_PIN_DAYS);
  assert.equal(readJson(sourceFile).theme, 'light', 'personal keys stay');
  assert.equal(readJson(managedFile).cleanupPeriodDays, ENGINE_RETENTION_PIN_DAYS);
  for (const file of memberFiles) {
    assert.equal(readJson(file).cleanupPeriodDays, ENGINE_RETENTION_PIN_DAYS, 'existing isolated user file pinned now');
    assert.equal(readJson(file).theme, 'dark');
  }
  const pin = getRetentionSweepStatus().enginePin;
  assert.deepEqual(pin, {
    expected: 3650, source: 3650, managed: 3650, userFiles: { total: 2, pinned: 2 }, etcLink: false, ok: true,
  });
  const audits = pinAudits().map((row) => JSON.parse(row.metadata));
  assert.deepEqual(audits.map((a) => a.fileClass).sort(), ['source', 'user', 'user']);
  assert.ok(audits.every((a) => a.oldValue === 14 && a.newValue === 3650));
});

test('AT3: a hand edit back to 14 is corrected by the next tick with an audit entry; a second tick writes nothing', async () => {
  writeJson(sourceFile, { ...readJson(sourceFile), cleanupPeriodDays: 14 });
  const before = pinAudits().length;
  clock += DAY;
  await runRetentionSweepTick();
  assert.equal(readJson(sourceFile).cleanupPeriodDays, 3650);
  assert.equal(pinAudits().length, before + 1);
  const mtime = fs.statSync(sourceFile).mtimeMs;
  clock += DAY;
  await runRetentionSweepTick();
  assert.equal(pinAudits().length, before + 1, 'idempotent: no second audit');
  assert.equal(fs.statSync(sourceFile).mtimeMs, mtime, 'idempotent: no rewrite');
});

test('AT3: saving the retention days in Settings leaves 3650 in place', async () => {
  // eslint-disable-next-line boundaries/no-unknown -- the real storage-policy route.
  const { default: systemRouter } = await import('@/routes/system.js');
  const app = express();
  app.use(express.json());
  app.use('/api/system', (req, _res, next) => {
    (req as express.Request & { user: unknown }).user = { id: 1, username: 'owner', role: 'owner' };
    next();
  }, systemRouter);
  const server = app.listen(0);
  try {
    const port = (server.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/system/storage-policy`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ retentionDays: 90 }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { retentionDays: number }).retentionDays, 90);
    assert.equal(readJson(sourceFile).cleanupPeriodDays, 3650);
    assert.equal(readJson(managedFile).cleanupPeriodDays, 3650);
  } finally {
    server.close();
  }
});

test('enginePin: a link that resolves to the managed file is reported; a managed tier out of step is not ok', () => {
  fs.mkdirSync(path.dirname(etcLink), { recursive: true });
  fs.symlinkSync(managedFile, etcLink);
  try {
    const linked = readEngineRetentionPin({ operatorHome: SANDBOX_HOME, userClaudeDirs: [], etcPath: etcLink });
    assert.equal(linked.etcLink, true);
    assert.equal(linked.ok, true);
    writeJson(managedFile, { ...readJson(managedFile), cleanupPeriodDays: 14 });
    assert.equal(readEngineRetentionPin({ operatorHome: SANDBOX_HOME, userClaudeDirs: [], etcPath: etcLink }).ok, false,
      'the linked managed tier wins over the source, so 14 there is not ok');
    pinEngineRetention({ operatorHome: SANDBOX_HOME, userClaudeDirs: [] });
    assert.equal(readJson(managedFile).cleanupPeriodDays, 3650, 'the pin re-syncs the managed tier every time');
  } finally {
    fs.rmSync(etcLink, { force: true });
  }
});

test('enginePin: a source that cannot be written is reported and never throws', () => {
  const home = fs.mkdtempSync(path.join(SANDBOX_HOME, 'broken-'));
  writeJson(path.join(home, '.claude', 'settings.json'), { cleanupPeriodDays: 14 });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{not json');
  const result = pinEngineRetention({ operatorHome: home, userClaudeDirs: [] });
  assert.equal(result.sourceOk, false);
  assert.equal(readEngineRetentionPin({ operatorHome: home, userClaudeDirs: [], etcPath: etcLink }).ok, false);
});

test('index.js pins before the first spawn: after the redaction bundle, before background start and listen', () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'index.js'), 'utf8');
  const pin = source.indexOf('pinEngineRetentionAtBoot()');
  assert.ok(pin > 0, 'index.js calls pinEngineRetentionAtBoot()');
  assert.ok(pin > source.indexOf('startModelRedactionBundle();'), 'after the redaction bundle (managed hooks stay)');
  assert.ok(pin < source.indexOf("startupTimer.step('prepare_background'"), 'before turn supervisors are prepared');
  assert.ok(pin < source.indexOf("startupTimer.step('listen'"), 'before the server accepts a chat');
  assert.match(source, /startRetentionSweepScheduler\(\)/);
});

/** A loopback endpoint that never answers, so the CLI stays up past its housekeeping delay. */
function stallingStub(): Promise<http.Server> {
  const server = http.createServer(() => undefined);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function startCliIn(configDir: string, cwd: string): Promise<void> {
  const stub = await stallingStub();
  const child = spawn(REAL_BINARY, ['-p', 'hi', '--model', 'haiku'], {
    cwd, stdio: 'ignore',
    env: { HOME: SANDBOX_HOME, PATH: process.env.PATH, TMPDIR: '/var/tmp', CLAUDE_CONFIG_DIR: configDir,
      ANTHROPIC_API_KEY: 'sk-ant-dummy-not-a-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}` },
  });
  await new Promise((resolve) => setTimeout(resolve, 15_000));
  child.kill('SIGKILL');
  stub.closeAllConnections();
  stub.close();
}

test('AT3 (real CLI): a pinned config dir keeps an old starred transcript; a 1-day control is swept', { skip: realSkip }, async () => {
  const root = fs.mkdtempSync(path.join('/var/tmp', 'adr259-cli-'));
  try {
    const old = new Date(Date.now() - 40 * DAY);
    const homes = { control: path.join(root, 'control'), pinned: path.join(root, 'pinned') };
    writeJson(path.join(homes.control, 'settings.json'), { cleanupPeriodDays: 1 });
    writeJson(path.join(homes.pinned, 'settings.json'), { cleanupPeriodDays: 14 });
    pinEngineRetention({ operatorHome: root, userClaudeDirs: [homes.pinned] });
    const files = Object.fromEntries(Object.entries(homes).map(([name, home]) => {
      const file = path.join(home, 'projects', '-old', '00000000-0000-4000-8000-00000000abcd.jsonl');
      writeJson(file, { type: 'user', sessionId: '00000000-0000-4000-8000-00000000abcd' });
      fs.utimesSync(file, old, old);
      return [name, file];
    }));
    for (const home of Object.values(homes)) {
      const cwd = fs.mkdtempSync(path.join(root, 'cwd-'));
      await startCliIn(home, cwd);
    }
    assert.equal(fs.existsSync(files.control), false, 'the control proves the CLI sweep ran');
    assert.equal(fs.existsSync(files.pinned), true, 'the pinned transcript is left');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
