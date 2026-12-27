/**
 * ADR-259 acceptance tests 1, 2, 4–9, 11–13 and 15 (owner terms), written before the
 * implementation. "Every harness" = all twelve LLMProvider values, each with a
 * real-shape store under the sandbox HOME (adr259-fixture.ts).
 *
 * Clock: a file just written has ctime = now, and ctime cannot be set (D2 rule 6).
 * The sweep's clock is therefore moved SHIFT days ahead for the deletion tests, so
 * today's fixture files are as old as their rows; acceptance 12 runs on the real
 * clock to prove that a restored file (old mtime, new ctime) is kept.
 */
// FIRST import — HOME becomes a /var/tmp sandbox.
// eslint-disable-next-line import-x/order -- must evaluate before every other import
import { SANDBOX_HOME } from '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

import {
  appConfigDb, closeConnection, evaluateHardDeleteReadiness, getConnection, messageAuthorsDb, participantsDb, projectsDb,
  sessionsDb, sessionTombstonesDb, starredSessionsDb, userDb,
} from '@/modules/database/index.js';
import { OpenCodeSessionSynchronizer } from '@/modules/providers/list/opencode/opencode-session-synchronizer.provider.js';

import { registerActiveSessionSource } from '../session-busy.js';
import {
  configureRetentionSweep, confirmRetentionSweep, getRetentionSweepStatus, runRetentionSweepTick, waitForRetentionSweepIdle,
} from '../retention-sweep.service.js';

import {
  ALL_PROVIDERS, auditOf, BLOCKED_PROVIDERS, DAY, daysBefore, FILE_PROVIDERS, installFakeOpenCode, plantOpenCodeSession,
  resetWorld, seedConversation, storeGone, type Seeded,
} from './adr259-fixture.js';
import { bootDatabase, insertRow, type TestUser } from './b1880-fixture.js';

const D = 30;
const SHIFT_DAYS = 400;
let dbDir = '';
let work = '';
let projectPath = '';
let owner: TestUser;
let bob: TestUser;
let clock = Date.now();
const notices: Array<{ count: number; retentionDays: number; holdReason: string }> = [];

/** Moves the sweep clock to `ms`. */
const setNow = (ms: number) => { clock = ms; };
const shiftedNow = () => Date.now() + SHIFT_DAYS * DAY;
/** A row date that is old under the shifted clock (yesterday in real time). */
const oldDate = () => daysBefore(Date.now(), 1);
/** A row date that is young under the shifted clock. */
const youngDate = () => daysBefore(shiftedNow(), 1);

const setDays = (days: number | string) => appConfigDb.set('session_retention_days', String(days));
const rowExists = (id: string) => sessionsDb.getSessionById(id) !== null;

/** Advances the clock past the 23 h guard and runs one tick. */
async function tick() {
  setNow(clock + DAY);
  return runRetentionSweepTick();
}

/** Confirms exactly what the status shows, waits for the run, returns its result. */
async function confirmShown() {
  const status = getRetentionSweepStatus();
  const count = status.preview!.total;
  const outcome = confirmRetentionSweep(owner.id, {
    count, olderThanDays: D, cutoff: status.cutoff, confirm: `delete ${count} conversations older than ${D} days`,
  });
  await outcome.run;
  await waitForRetentionSweepIdle();
  return outcome;
}

function seedAll(updatedAt: string, projectPathFor: (p: string) => string | null = () => projectPath): Seeded[] {
  return ALL_PROVIDERS.map((provider) => seedConversation(SANDBOX_HOME, provider, { updatedAt, projectPath: projectPathFor(provider) }));
}

before(async () => {
  ({ dir: dbDir } = await bootDatabase('adr259'));
  owner = userDb.createUser('adr259_owner', 'hash', 'owner') as TestUser;
  bob = userDb.createUser('adr259_bob', 'hash', 'user') as TestUser;
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'adr259-'));
  projectPath = path.join(work, 'trip');
  fs.mkdirSync(projectPath);
  projectsDb.createProjectPath(projectPath, 'ADR259 Trip', owner.id);
  const { mockFixtureProbe } = await import('../../list/opencode/adapter/gen2/__tests__/credential-cli.js');
  const binary = installFakeOpenCode(work);
  await mockFixtureProbe(file => file === binary);
  configureRetentionSweep({
    now: () => clock,
    notifyOwner: (notice) => { notices.push(notice); },
    etcManagedPath: path.join(work, 'no-etc-link.json'),
  });
});

beforeEach(() => {
  resetWorld();
  notices.length = 0;
  setDays(D);
  setNow(shiftedNow());
});

after(() => {
  closeConnection();
  delete process.env.DATABASE_PATH;
  delete process.env.OPENCODE_PATH;
  fs.rmSync(dbDir, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

test('AT4: nothing is deleted before the owner\'s go; the settings show N with the breakdown', async () => {
  const seeded = seedAll(oldDate());
  for (let i = 0; i < 3; i += 1) await tick();
  for (const item of seeded) {
    assert.ok(rowExists(item.id), `${item.provider} row kept in dry run`);
    assert.equal(storeGone(item), false, `${item.provider} store kept in dry run`);
  }
  const status = getRetentionSweepStatus();
  assert.equal(status.mode, 'dry_run');
  assert.equal(status.holdReason, 'first_run');
  assert.equal(status.preview!.total, FILE_PROVIDERS.length + 1, 'every file harness and opencode');
  for (const provider of [...FILE_PROVIDERS, 'opencode']) assert.equal(status.preview!.byProvider[provider], 1, provider);
  for (const provider of BLOCKED_PROVIDERS) assert.equal(status.preview!.storeBlockedByProvider[provider], 1, provider);
  assert.equal(status.preview!.skipped.storeBlocked, BLOCKED_PROVIDERS.length);
  assert.equal(status.lastRun?.outcome, 'dry_run');
  assert.deepEqual(Object.keys(status.enginePin).sort(), ['etcLink', 'expected', 'managed', 'ok', 'source', 'userFiles']);
});

test('B-2051: "not listed" counts exactly the eligible rows the sidebar list hides (F4, every harness)', () => {
  const bare = seedConversation(SANDBOX_HOME, 'claude', { updatedAt: oldDate(), projectPath });
  const spawned = seedConversation(SANDBOX_HOME, 'claude', { updatedAt: oldDate(), projectPath });
  const authored = seedConversation(SANDBOX_HOME, 'codex', { updatedAt: oldDate(), projectPath });
  const bareCodex = seedConversation(SANDBOX_HOME, 'codex', { updatedAt: oldDate(), projectPath });
  participantsDb.recordSpawn(spawned.id, owner.id);
  messageAuthorsDb.recordUserMessage(authored.id, owner.id, 'adr259 hello');
  const preview = getRetentionSweepStatus().preview!;
  assert.deepEqual(preview.byProvider, { claude: 2, codex: 2 }, 'eligibility does not change');
  assert.deepEqual(preview.notListedByProvider, { claude: 1, codex: 1 },
    'a terminal-opened row (no participant, no author) is counted as not listed');
  const listed = new Set(sessionsDb.getSessionsByProjectPathPage(projectPath, 100, 0).map((row) => row.session_id));
  assert.deepEqual([...listed].sort(), [spawned.id, authored.id].sort(), 'parity: the list shows exactly the others');
  assert.equal(listed.has(bare.id) || listed.has(bareCodex.id), false);
});

test('AT1 + AT11: same treatment for every harness; blocked ones are named and kept; one audit per delete', async () => {
  const old = seedAll(oldDate(), (provider) => (provider === 'claude' ? null : projectPath));
  const young = seedAll(youngDate());
  const status = getRetentionSweepStatus();
  assert.equal(status.preview!.notListedByProvider.claude, 1, 'a row in no project list is explained');
  for (const provider of ['kimi', 'qwen', 'hermes']) {
    assert.equal(status.preview!.notListedByProvider[provider], 1, `${provider}: hidden history is explained`);
  }
  await confirmShown();
  for (const item of old) {
    if (BLOCKED_PROVIDERS.includes(item.provider)) {
      assert.ok(rowExists(item.id), `${item.provider} is blocked: nothing deleted`);
      continue;
    }
    assert.equal(rowExists(item.id), false, `${item.provider}: old row deleted`);
    assert.ok(storeGone(item), `${item.provider}: history store gone`);
    assert.ok(sessionTombstonesDb.isTombstoned(item.id), `${item.provider}: tombstoned, an index pass cannot bring it back`);
  }
  for (const item of young) assert.ok(rowExists(item.id) && !storeGone(item), `${item.provider}: young one stays`);
  const audits = auditOf('session_retention_expired');
  assert.equal(audits.length, FILE_PROVIDERS.length + 1);
  assert.deepEqual(audits.map((a) => a.metadata.provider).sort(), [...FILE_PROVIDERS, 'opencode'].sort());
  for (const audit of audits) {
    assert.equal(audit.user_id, null, 'the actor is the system');
    assert.equal(audit.metadata.retentionDays, D);
    assert.equal(JSON.stringify(audit.metadata).includes('adr259 '), false, 'text-free');
  }
  assert.equal(auditOf('retention_sweep_armed').length, 1);
  assert.equal(auditOf('retention_sweep_armed')[0].user_id, owner.id);
});

test('AT1: a deleted OpenCode chat does not come back after an index pass', async () => {
  const item = seedConversation(SANDBOX_HOME, 'opencode', { updatedAt: oldDate(), projectPath });
  await confirmShown();
  assert.equal(rowExists(item.id), false);
  plantOpenCodeSession(item.id);
  await new OpenCodeSessionSynchronizer().synchronize();
  assert.equal(rowExists(item.id), false, 'the tombstone blocks re-indexing');
});

test('AT2: a star by any one member keeps the conversation, for every harness', async () => {
  const seeded = seedAll(oldDate());
  seeded.forEach((item, index) => starredSessionsDb.star(index % 2 === 0 ? owner.id : bob.id, item.id, null));
  const status = getRetentionSweepStatus();
  assert.equal(status.preview!.total, 0);
  assert.equal(status.preview!.skipped.starred, ALL_PROVIDERS.length);
  await confirmShown();
  for (const item of seeded) assert.ok(rowExists(item.id) && !storeGone(item), `${item.provider} kept by a star`);
});

test('AT5: the go is exact — wrong input is 400, a changed preview is 409, nothing is deleted', async () => {
  const seeded = seedAll(oldDate());
  const status = getRetentionSweepStatus();
  const n = status.preview!.total;
  const good = { count: n, olderThanDays: D, cutoff: status.cutoff, confirm: `delete ${n} conversations older than ${D} days` };
  const future = new Date(clock + DAY).toISOString();
  const tooYoung = new Date(clock - (D - 1) * DAY).toISOString();
  const cases: Array<[string, Record<string, unknown>, number, string]> = [
    ['future cutoff', { ...good, cutoff: future }, 400, 'INVALID_RETENTION_CUTOFF'],
    ['cutoff later than now − D', { ...good, cutoff: tooYoung }, 400, 'INVALID_RETENTION_CUTOFF'],
    ['non-ISO cutoff', { ...good, cutoff: '2026-01-01 00:00:00' }, 400, 'INVALID_RETENTION_CUTOFF'],
    ['non-finite cutoff', { ...good, cutoff: 'Infinity' }, 400, 'INVALID_RETENTION_CUTOFF'],
    ['non-integer count', { ...good, count: 1.5 }, 400, 'INVALID_RETENTION_RUN'],
    ['out-of-range count', { ...good, count: 100_001 }, 400, 'INVALID_RETENTION_RUN'],
    ['negative count', { ...good, count: -1 }, 400, 'INVALID_RETENTION_RUN'],
    ['wrong phrase', { ...good, confirm: `delete ${n} conversations` }, 409, 'DELETE_CONFIRM_MISMATCH'],
    ['count grew', { ...good, count: n - 1, confirm: `delete ${n - 1} conversations older than ${D} days` }, 409,
      'RETENTION_PREVIEW_CHANGED'],
  ];
  for (const [label, body, status, code] of cases) {
    assert.throws(() => confirmRetentionSweep(owner.id, body), (error: any) => error.statusCode === status && error.code === code,
      label);
  }
  setDays(60);
  assert.throws(() => confirmRetentionSweep(owner.id, good),
    (error: any) => error.statusCode === 409 && error.code === 'RETENTION_PREVIEW_CHANGED', 'the period changed after the preview');
  setDays(D);
  for (const item of seeded) assert.ok(rowExists(item.id), `${item.provider} intact after refused confirmations`);
  assert.equal(getRetentionSweepStatus().mode, 'dry_run', 'a refused confirmation never arms');
  // B-2052: 3–10 items take the plural «محادثات»; 30 days take «يوماً» (typed here without tanween).
  assert.ok(n >= 3 && n <= 10, `the Arabic literal below assumes 3–10 items, got ${n}`);
  const arabic = confirmRetentionSweep(owner.id, { ...good, confirm: `احذف ${n} محادثات أقدم من ${D} يوما` });
  await arabic.run;
  assert.equal(seeded.filter((item) => rowExists(item.id)).length, BLOCKED_PROVIDERS.length, 'exactly the shown N went');
});

test('AT5: N = 0 still needs one confirmation and arms future runs', async () => {
  const status = getRetentionSweepStatus();
  assert.equal(status.preview!.total, 0);
  confirmRetentionSweep(owner.id, { count: 0, olderThanDays: D, cutoff: status.cutoff, confirm: `delete 0 conversations older than ${D} days` });
  await waitForRetentionSweepIdle();
  assert.equal(getRetentionSweepStatus().mode, 'armed');
  const later = seedConversation(SANDBOX_HOME, 'codex', { updatedAt: oldDate(), projectPath });
  await tick();
  assert.equal(rowExists(later.id), false, 'an armed tick deletes without asking');
});

test('AT6: shortening the period returns to dry run; raising it keeps the sweep armed', async () => {
  setDays(365);
  const status = getRetentionSweepStatus();
  confirmRetentionSweep(owner.id, { count: 0, olderThanDays: 365, cutoff: status.cutoff,
    confirm: 'delete 0 conversations older than 365 days' });
  await waitForRetentionSweepIdle();
  assert.equal(getRetentionSweepStatus().mode, 'armed');
  setDays(30);
  const lowered = getRetentionSweepStatus();
  assert.equal(lowered.mode, 'dry_run');
  assert.equal(lowered.holdReason, 'retention_lowered');
  const item = seedConversation(SANDBOX_HOME, 'claude', { updatedAt: oldDate(), projectPath });
  await tick();
  assert.ok(rowExists(item.id), 'the larger backlog needs a new confirmation');
  setDays(365);
  assert.equal(getRetentionSweepStatus().mode, 'dry_run', 'a shortened period stays disarmed until confirmed again');
});

test('AT7: the cap stops a bad day; one confirmation releases that one run', async () => {
  confirmRetentionSweep(owner.id, { count: 0, olderThanDays: D, cutoff: getRetentionSweepStatus().cutoff,
    confirm: `delete 0 conversations older than ${D} days` });
  await waitForRetentionSweepIdle();
  const seeded = Array.from({ length: 60 }, () => seedConversation(SANDBOX_HOME, 'claude', { updatedAt: youngDate(), projectPath }));
  getConnection().prepare('UPDATE sessions SET updated_at = ?, created_at = ?').run(oldDate(), oldDate());
  const result = await tick();
  assert.equal(result?.outcome, 'held_cap');
  assert.ok(seeded.every((item) => rowExists(item.id)), 'abort, not partial');
  const status = getRetentionSweepStatus();
  assert.equal(status.mode, 'held');
  assert.equal(status.holdReason, 'cap_exceeded');
  assert.equal(status.cap, 50);
  await confirmShown();
  assert.ok(seeded.every((item) => !rowExists(item.id)), 'the confirmation released the run');
});

test('AT8: a running and a scheduled conversation are left and counted', async () => {
  const busy = seedConversation(SANDBOX_HOME, 'claude', { updatedAt: oldDate(), projectPath });
  const scheduled = seedConversation(SANDBOX_HOME, 'codex', { updatedAt: oldDate(), projectPath });
  const turn = seedConversation(SANDBOX_HOME, 'glm', { updatedAt: oldDate(), projectPath });
  const now = new Date().toISOString();
  insertRow(getConnection(), 'scheduled_messages', { id: 'sm-adr259', user_id: owner.id, session_id: scheduled.id,
    content: 'later', scheduled_for: now, available_at: now, status: 'pending' });
  insertRow(getConnection(), 'turn_supervisor_turns', { turn_id: 'turn-adr259', user_id: owner.id, client_msg_id: 'c-adr259',
    session_id: turn.id, state: 'running', terminal_outcome: null, created_at: now, updated_at: now });
  const unregister = registerActiveSessionSource('adr259', () => [busy.id]);
  try {
    const status = getRetentionSweepStatus();
    assert.equal(status.preview!.skipped.busy, 2);
    assert.equal(status.preview!.skipped.scheduled, 1);
    await confirmShown();
  } finally {
    unregister();
  }
  for (const item of [busy, scheduled, turn]) assert.ok(rowExists(item.id) && !storeGone(item), item.provider);
});

for (const failure of ['corrupt period', 'failing star lookup', 'corrupt state', 'hard delete not ready'] as const) {
  test(`AT9: fail closed — ${failure} deletes nothing`, async (t) => {
    confirmRetentionSweep(owner.id, { count: 0, olderThanDays: D, cutoff: getRetentionSweepStatus().cutoff,
      confirm: `delete 0 conversations older than ${D} days` });
    await waitForRetentionSweepIdle();
    const seeded = seedAll(oldDate());
    if (failure === 'corrupt period') setDays('3x');
    if (failure === 'corrupt state') appConfigDb.set('retention_sweep_state', '{"v":1,"armedForDays":"thirty"');
    if (failure === 'failing star lookup') {
      t.mock.method(starredSessionsDb, 'getSessionIdsStarredByAnyUser', () => { throw new Error('unavailable'); });
      t.mock.method(starredSessionsDb, 'isStarredByAnyUser', () => { throw new Error('unavailable'); });
    }
    if (failure === 'hard delete not ready') {
      getConnection().exec('CREATE TABLE zz_adr259_unclassified (session_id TEXT)');
      evaluateHardDeleteReadiness(getConnection());
    }
    try {
      await tick();
      for (const item of seeded) assert.ok(rowExists(item.id) && !storeGone(item), `${item.provider} intact`);
    } finally {
      getConnection().exec('DROP TABLE IF EXISTS zz_adr259_unclassified');
      evaluateHardDeleteReadiness(getConnection());
    }
  });
}

test('AT9: a star lookup that fails mid-run stops the whole run', async (t) => {
  const seeded = [seedConversation(SANDBOX_HOME, 'claude', { updatedAt: oldDate(), projectPath }),
    seedConversation(SANDBOX_HOME, 'codex', { updatedAt: oldDate(), projectPath })];
  const status = getRetentionSweepStatus();
  t.mock.method(starredSessionsDb, 'isStarredByAnyUser', () => { throw new Error('unavailable'); });
  const outcome = confirmRetentionSweep(owner.id, { count: 2, olderThanDays: D, cutoff: status.cutoff,
    confirm: `delete 2 conversations older than ${D} days` });
  const run = await outcome.run;
  assert.equal(run?.outcome, 'stopped');
  for (const item of seeded) assert.ok(rowExists(item.id) && !storeGone(item), item.provider);
});

test('AT12: a restored file is new — kept and counted skippedFreshFile; an unresolvable path is noStore', async () => {
  setNow(Date.now());
  const twoYears = daysBefore(Date.now(), 730);
  const restored = FILE_PROVIDERS.map((provider) => {
    const item = seedConversation(SANDBOX_HOME, provider, { updatedAt: twoYears, projectPath });
    const old = new Date(Date.now() - 730 * DAY);
    fs.utimesSync(item.store as string, old, old);
    return item;
  });
  const emptyPath = seedConversation(SANDBOX_HOME, 'hermes', { updatedAt: twoYears, projectPath, jsonlPath: '' });
  const missing = seedConversation(SANDBOX_HOME, 'deepseek', { updatedAt: twoYears, projectPath });
  fs.rmSync(missing.store as string);
  const status = getRetentionSweepStatus();
  assert.equal(status.preview!.noStoreByProvider.hermes, 1, 'an empty path is noStore in the preview');
  const outcome = confirmRetentionSweep(owner.id, { count: status.preview!.total, olderThanDays: D, cutoff: status.cutoff,
    confirm: `delete ${status.preview!.total} conversations older than ${D} days` });
  const run = await outcome.run;
  for (const item of restored) assert.ok(rowExists(item.id) && !storeGone(item), `${item.provider} restored file kept`);
  assert.equal(run?.skippedFreshFile, FILE_PROVIDERS.length);
  assert.ok(rowExists(emptyPath.id), 'empty path: the row is never deleted alone');
  assert.ok(rowExists(missing.id), 'path does not resolve: the row is never deleted alone');
  assert.equal(run?.skipped.noStore, 1);
  assert.equal(run?.deleted, 0);
});

test('AT12: the clock is max(updated_at, created_at)', () => {
  const item = seedConversation(SANDBOX_HOME, 'opencode', { updatedAt: oldDate(), createdAt: youngDate(), projectPath });
  assert.equal(getRetentionSweepStatus().preview!.total, 0, `${item.provider}: a later created_at keeps it young`);
  getConnection().prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?').run('not a date', item.id);
  const status = getRetentionSweepStatus();
  assert.equal(status.preview!.skipped.badDate, 1, 'an unparseable stored date is never eligible');
});

test('AT13: a star added between the transcript removal and the row delete is recorded', async (t) => {
  const item = seedConversation(SANDBOX_HOME, 'claude', { updatedAt: oldDate(), projectPath });
  const original = sessionsDb.deleteSessionById;
  t.mock.method(sessionsDb, 'deleteSessionById', (...args: Parameters<typeof original>) => {
    starredSessionsDb.star(bob.id, item.id, null);
    return original(...args);
  });
  await confirmShown();
  assert.equal(storeGone(item), true);
  assert.equal(rowExists(item.id), false, 'a row without its history serves nobody');
  const late = auditOf('starred_during_delete');
  assert.equal(late.length, 1);
  assert.equal(late[0].metadata.sessionId, item.id);
});

/** Runs `body` with fs.promises.unlink wrapped: `seen` gets each successful unlink target. */
async function withUnlinkSpy<T>(seen: (target: string) => void, body: () => Promise<T>): Promise<T> {
  const promises = fs.promises as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = promises.unlink;
  promises.unlink = async (...args) => {
    const result = await original.apply(fs.promises, args);
    seen(String(args[0]));
    return result;
  };
  try {
    return await body();
  } finally {
    promises.unlink = original;
  }
}

/** Three derived files of `item` where its harness keeps them (Claude subagents, agy brain). */
function plantDerived(item: Seeded): string[] {
  const store = item.store as string;
  const dir = item.provider === 'claude'
    ? path.join(path.dirname(store), item.id, 'subagents')
    : path.join(path.dirname(store), '..', '..', 'artifacts');
  fs.mkdirSync(dir, { recursive: true });
  const line = `${JSON.stringify({ type: 'user', sessionId: item.id, isSidechain: true, agentId: 'a1' })}\n`;
  return ['agent-a1.jsonl', 'agent-a2.jsonl', 'agent-a3.jsonl'].map((name) => {
    fs.writeFileSync(path.join(dir, name), line);
    return path.join(dir, name);
  });
}

for (const provider of ['claude', 'antigravity'] as const) {
  test(`B-2061 (${provider}): a star during the derived-file walk stops it; transcript and row stay`, async () => {
    const item = seedConversation(SANDBOX_HOME, provider, { updatedAt: oldDate(), projectPath });
    const derived = plantDerived(item);
    let starred = false;
    const outcome = await withUnlinkSpy((target) => {
      if (starred || !path.basename(target).startsWith('.nassaj-removing-')) return;
      starred = true;
      starredSessionsDb.star(bob.id, item.id, null);
    }, confirmShown);
    const run = await outcome.run;
    assert.equal(starred, true, 'one derived file went before the star');
    assert.equal(derived.filter((file) => fs.existsSync(file)).length, derived.length - 1,
      'no derived file is removed after the star');
    assert.equal(storeGone(item), false, 'the transcript stays');
    assert.ok(rowExists(item.id), 'the row stays');
    assert.equal(run?.deleted, 0);
  });
}

test('AT15: the owner is told once; ten more ticks send none; shortening the period sends one more', async () => {
  seedAll(oldDate());
  await tick();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].count, FILE_PROVIDERS.length + 1);
  for (let i = 0; i < 10; i += 1) await tick();
  assert.equal(notices.length, 1);
  setDays(20);
  await tick();
  assert.equal(notices.length, 2);
});

test('D6: a tick younger than 23 h after the last run returns at once', async () => {
  seedAll(oldDate());
  await tick();
  const second = await runRetentionSweepTick();
  assert.equal(second, null);
});

test('Closed sessions use their own clock, and reopening during confirmation cancels deletion', async () => {
  const session = seedConversation(SANDBOX_HOME, 'claude', { updatedAt: oldDate(), projectPath });
  const db = getConnection();
  const close = (age: number) => db.prepare('INSERT OR REPLACE INTO closed_sessions(session_id, closed_at) VALUES (?, ?)')
    .run(session.id, new Date(clock - age * DAY).toISOString());
  appConfigDb.set('closed_session_retention_days', '7');
  close(7);
  assert.equal(getRetentionSweepStatus().preview!.total, 0);
  db.prepare('UPDATE closed_sessions SET closed_at = NULL WHERE session_id = ?').run(session.id);
  assert.equal(getRetentionSweepStatus().preview!.skipped.badDate, 1);
  close(8);
  const { preview, cutoff } = getRetentionSweepStatus();
  assert.equal(preview!.total, 1);
  const request = { count: 1, olderThanDays: D, cutoff, confirm: 'delete 1 conversations older than 30 days' };
  assert.throws(() => confirmRetentionSweep(owner.id, request));
  const body = { ...request, closedRetentionDays: 7, confirm: 'delete 1 conversations general 30 days closed 7 days' };
  const pending = confirmRetentionSweep(owner.id, body);
  db.prepare('DELETE FROM closed_sessions WHERE session_id = ?').run(session.id);
  await pending.run;
  assert.ok(rowExists(session.id));
  close(8);
  await confirmRetentionSweep(owner.id, body).run;
  assert.equal(rowExists(session.id), false);
});

test('Changing closed duration holds queued deletion, corrupt settings hold all deletion', async () => {
  const item = seedConversation(SANDBOX_HOME, 'claude', { updatedAt: daysBefore(clock, 10), projectPath });
  getConnection().prepare('INSERT INTO closed_sessions(session_id, closed_at) VALUES (?, ?)')
    .run(item.id, daysBefore(clock, 15));
  const setClosed = (value: string) => appConfigDb.set('closed_session_retention_days', value);
  setClosed('12');
  assert.equal(getRetentionSweepStatus().preview!.total, 0, 'later activity protects the session');
  setClosed('7');
  const { cutoff, preview } = getRetentionSweepStatus();
  assert.equal(preview!.total, 1, 'shorter closed policy overrides general duration');
  const run = confirmRetentionSweep(owner.id, { count: 1, olderThanDays: D, closedRetentionDays: 7, cutoff,
    confirm: 'delete 1 conversations general 30 days closed 7 days' });
  setClosed('1');
  await run.run;
  assert.ok(rowExists(item.id));
  assert.equal(getRetentionSweepStatus().mode, 'dry_run');
  setClosed('0');
  assert.equal(getRetentionSweepStatus().holdReason, 'policy_invalid');
  setClosed('off');
  assert.equal(getRetentionSweepStatus().preview!.total, 0);
});
