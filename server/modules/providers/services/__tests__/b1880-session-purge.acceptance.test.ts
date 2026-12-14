/**
 * B-1880 / ADR-241 acceptance tests 1–10, 12, 13 (owner terms). Written before the
 * implementation; each must fail on the pre-ADR code.
 *
 * "Nowhere" = every text column of every table, the DB file bytes and the `-wal`
 * bytes as left by the server (the test never checkpoints).
 */
// FIRST import — HOME becomes a /var/tmp sandbox: transcripts live in its Claude tree (B-1596).
// eslint-disable-next-line import-x/order -- must evaluate before every other import
import { SANDBOX_HOME } from '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import {
  assertDeletionDependencies, closeConnection, evaluateHardDeleteReadiness, getConnection, getHardDeleteReadiness,
  initializeDatabase, participantsDb, projectsDb, pruneAuditLog, runSessionPurgeSweep, sessionsDb, stopReconcileScheduler,
  userDb,
} from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/dependencies -- AT4 captures the relay's real refresh frames.
import { configurePeerRelay } from '@/modules/peer-relay/peer-relay.service.js';
// eslint-disable-next-line boundaries/dependencies -- the project delete routes are exercised end to end.
import projectsRouter from '@/modules/projects/projects.routes.js';

import providerRouter from '../../provider.routes.js';
import { registerActiveSessionSource } from '../session-busy.js';

import {
  bootDatabase, callJson, findNeedles, hashTree, insertRow, plantCanary, sha256, startApp, type TestUser,
  writeClaudeTranscript,
} from './b1880-fixture.js';

let dbDir = '';
let dbPath = '';
let workspace = '';
let projectPath = '';
let projectId = '';
let alice: TestUser;
let bob: TestUser;
let platformOwner: TestUser;
let app: ReturnType<typeof startApp>;
const frames: Array<{ sessionId: string; frame: any }> = [];

const needlesOf = (canary: string): string[] =>
  [canary, sha256(canary), sha256(`relay ${canary}`), sha256(`hold ${canary}`)];

function seedSession(title: string, canary: string, options: { peer?: string; project?: string; updatedAt?: string } = {}) {
  const id = randomUUID();
  const transcript = writeClaudeTranscript(SANDBOX_HOME, id, canary);
  sessionsDb.createSession(id, 'claude', options.project ?? projectPath, title, options.updatedAt, options.updatedAt, transcript);
  participantsDb.recordSpawn(id, alice.id);
  plantCanary(getConnection(), id, canary, { userId: alice.id, peerSessionId: options.peer, peerUserId: bob.id });
  return { id, transcript };
}

const call = (user: TestUser | null, method: string, url: string, body?: unknown, headers?: Record<string, string>) => {
  app.setUser(user);
  return callJson(app.baseUrl(), method, url, body, headers);
};

function assertIntact(id: string, transcript: string): void {
  assert.notEqual(sessionsDb.getSessionById(id), null, 'row survives');
  assert.equal(fs.existsSync(transcript), true, 'transcript survives');
}

before(async () => {
  ({ dir: dbDir, dbPath } = await bootDatabase('acceptance'));
  alice = userDb.createUser('b1880_alice', 'hash', 'user') as TestUser;
  bob = userDb.createUser('b1880_bob', 'hash', 'user') as TestUser;
  platformOwner = userDb.createUser('b1880_owner', 'hash', 'owner') as TestUser;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'b1880-ws-'));
  projectPath = path.join(workspace, 'trip');
  fs.mkdirSync(path.join(projectPath, '.nassaj-uploads'), { recursive: true });
  fs.writeFileSync(path.join(projectPath, 'notes.md'), 'my own file', 'utf8');
  fs.writeFileSync(path.join(projectPath, '.nassaj-uploads', 'photo.txt'), 'attachment', 'utf8');
  projectId = projectsDb.createProjectPath(projectPath, 'B1880 Trip', alice.id).project?.project_id as string;
  configurePeerRelay({ notifySession: (sessionId: string, serialized: string) => {
    frames.push({ sessionId, frame: JSON.parse(serialized) });
  } });
  app = startApp([['/api/providers', providerRouter], ['/api/projects', projectsRouter]]);
});

after(() => {
  app?.server.close();
  closeConnection();
  delete process.env.DATABASE_PATH;
  fs.rmSync(dbDir, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});

test('AT1: after I delete a session its messages are nowhere, my files and attachments are intact', async () => {
  const peer = seedSession('Peer chat', 'peer-keeps-AT1');
  const canary = `CANARY-AT1-${randomUUID()}`;
  const { id, transcript } = seedSession('Plan trip', canary, { peer: peer.id });
  const filesBefore = hashTree(projectPath);
  const response = await call(alice, 'DELETE', `/api/providers/sessions/${id}?force=true`, { confirm: 'Plan trip' });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.data.action, 'deleted');
  assert.equal(sessionsDb.getSessionById(id), null);
  assert.equal(fs.existsSync(transcript), false);
  assert.deepEqual(findNeedles(getConnection(), dbPath, needlesOf(canary)), []);
  assert.deepEqual(hashTree(projectPath), filesBefore, 'project files and .nassaj-uploads unchanged');
});

test('AT2: a project delete (two sessions) and the orphan recover path leave no content, files stay', async () => {
  const second = path.join(workspace, 'second');
  fs.mkdirSync(path.join(second, '.nassaj-uploads'), { recursive: true });
  fs.writeFileSync(path.join(second, '.nassaj-uploads', 'a.txt'), 'kept', 'utf8');
  const secondId = projectsDb.createProjectPath(second, 'Second Project', alice.id).project?.project_id as string;
  const [c1, c2] = [`CANARY-AT2a-${randomUUID()}`, `CANARY-AT2b-${randomUUID()}`];
  seedSession('one', c1, { project: second });
  seedSession('two', c2, { project: second });
  const before = hashTree(second);
  const wrong = await call(alice, 'DELETE', `/api/projects/${secondId}?force=true`, { confirm: 'nope' });
  assert.equal(wrong.status, 409);
  const ok = await call(alice, 'DELETE', `/api/projects/${secondId}?force=true`, { confirm: 'Second Project' });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.deepEqual(findNeedles(getConnection(), dbPath, [...needlesOf(c1), ...needlesOf(c2)]), []);
  assert.deepEqual(hashTree(second), before);

  const orphanPath = path.join(workspace, 'orphan');
  fs.mkdirSync(orphanPath);
  const orphanId = projectsDb.createProjectPath(orphanPath, 'Orphaned', null).project?.project_id as string;
  const c3 = `CANARY-AT2c-${randomUUID()}`;
  seedSession('orphan chat', c3, { project: orphanPath });
  const refused = await call(platformOwner, 'DELETE', `/api/projects/${orphanId}/recover?force=true`, {});
  assert.equal(refused.status, 409, 'recover needs the project phrase too');
  const recovered = await call(platformOwner, 'DELETE', `/api/projects/${orphanId}/recover?force=true`, { confirm: 'Orphaned' });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.json));
  assert.deepEqual(findNeedles(getConnection(), dbPath, needlesOf(c3)), []);
});

test('AT3: when a transcript disappears the content is gone a day later, not before', async () => {
  const context = { reason: 'transcript_unlinked' as const, actorUserId: null, projectId: null };
  const watched = seedSession('vanishing', `CANARY-AT3a-${randomUUID()}`);
  const canaryA = findCanaryOf(watched.id);
  assert.deepEqual(sessionsDb.deleteSessionsByJsonlPath(watched.transcript, context), [watched.id]);
  assert.equal(sessionsDb.getSessionById(watched.id), null, 'row gone at once (P4)');

  const pruned = seedSession('pruned', `CANARY-AT3b-${randomUUID()}`);
  const canaryB = findCanaryOf(pruned.id);
  assert.equal(sessionsDb.deleteSessionById(pruned.id, { ...context, reason: 'transcript_absent_prune' }), true);

  const returning = seedSession('comes back', `CANARY-AT3c-${randomUUID()}`);
  const canaryC = findCanaryOf(returning.id);
  sessionsDb.deleteSessionsByJsonlPath(returning.transcript, context);
  sessionsDb.createSession(returning.id, 'claude', projectPath, 'comes back', undefined, undefined, returning.transcript);

  runSessionPurgeSweep(Date.now() + 23 * 3_600_000);
  assert.notDeepEqual(findNeedles(getConnection(), dbPath, [canaryA]), [], 'kept within the grace');
  assert.notDeepEqual(findNeedles(getConnection(), dbPath, [canaryB]), []);
  runSessionPurgeSweep(Date.now() + 25 * 3_600_000);
  assert.deepEqual(findNeedles(getConnection(), dbPath, needlesOf(canaryA)), []);
  assert.deepEqual(findNeedles(getConnection(), dbPath, needlesOf(canaryB)), []);
  assert.notDeepEqual(findNeedles(getConnection(), dbPath, [canaryC]), [], 're-indexed session keeps its metadata');
  const audit = getConnection().prepare("SELECT user_id FROM audit_log WHERE action='session_content_purged_after_absence'").all();
  assert.ok(audit.length >= 2 && audit.every((row: any) => row.user_id === null));
});

/** The canary planted for a seeded session, read back from its provider failure row. */
function findCanaryOf(sessionId: string): string {
  const row = getConnection().prepare('SELECT reason FROM provider_run_failures WHERE session_id = ?').get(sessionId) as { reason: string };
  return row.reason.replace(/^failed /, '');
}

test('AT4: the person I messaged sees a message existed but not its text, and their chat works', async () => {
  const peer = seedSession('Bob side', 'peer-keeps-AT4');
  const canary = `CANARY-AT4-${randomUUID()}`;
  const { id } = seedSession('Alice side', canary, { peer: peer.id });
  frames.length = 0;
  const response = await call(alice, 'DELETE', `/api/providers/sessions/${id}?force=true`, { confirm: 'Alice side' });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const db = getConnection();
  const messages = db.prepare('SELECT * FROM peer_messages WHERE from_session_id = ? OR to_session_id = ?').all(id, id) as any[];
  assert.equal(messages.length, 2, 'rows kept as a text-free trail while a party survives');
  for (const row of messages) {
    assert.equal(row.body, '');
    assert.equal(row.summary, null);
    assert.equal(row.body_sha256, sha256(''));
    assert.equal(row.approval_text_hash, null);
    assert.ok(row.body_bytes > 0, 'size kept');
  }
  assert.ok(messages.some((row) => row.state === 'failed' && row.cause === 'session_deleted'), 'queued → failed');
  const hold = db.prepare('SELECT * FROM peer_holds WHERE from_session_id = ?').get(id) as any;
  assert.equal(hold.state, 'cancelled');
  assert.equal(hold.cause, 'session_deleted');
  assert.equal(hold.reject_reason, null);
  const refreshed = frames.filter((f) => f.sessionId === peer.id);
  // T-2212: holds have no card any more, so only the message rows are refreshed (the hold is blanked above).
  assert.ok(refreshed.length >= 2, 'the surviving party gets a refresh frame per message row');
  assert.ok(refreshed.every((f) => f.frame.type === 'peer-message' && f.frame.message.bodyPurged === true));
  assert.ok(frames.every((f) => f.sessionId !== id), 'nothing is sent to the deleted session');
  assert.notEqual(sessionsDb.getSessionById(peer.id), null, 'peer chat intact');
  const archive = await call(alice, 'DELETE', `/api/providers/sessions/${peer.id}`);
  assert.equal(archive.status, 200, 'the peer chat still works');
});

test('AT5: my cost statistics do not change when I delete a chat', async () => {
  const canary = `CANARY-AT5-${randomUUID()}`;
  const { id } = seedSession('costly', canary);
  const db = getConnection();
  insertRow(db, 'usage_request_events', { session_id: id, project_id: projectId, project_path: projectPath });
  const snapshot = () => ({
    events: db.prepare('SELECT COUNT(*) AS n FROM usage_request_events WHERE session_id = ?').get(id),
    daily: db.prepare('SELECT * FROM project_cost_daily ORDER BY 1').all(),
  });
  const before = snapshot();
  const response = await call(alice, 'DELETE', `/api/providers/sessions/${id}?force=true`, { confirm: 'costly' });
  assert.equal(response.status, 200);
  assert.deepEqual(snapshot(), before);
});

test('AT6: the audit log shows who deleted what and when, without the content, past the 90-day prune', async () => {
  const canary = `CANARY-AT6-${randomUUID()}`;
  const { id } = seedSession('audited', canary);
  const response = await call(alice, 'DELETE', `/api/providers/sessions/${id}?force=true`, { confirm: 'audited' });
  assert.equal(response.status, 200);
  const db = getConnection();
  const row = db.prepare("SELECT * FROM audit_log WHERE action='session_permanently_deleted' AND json_extract(metadata,'$.sessionId') = ?").get(id) as any;
  assert.ok(row, 'audit row exists');
  assert.equal(row.user_id, alice.id);
  const metadata = JSON.parse(row.metadata);
  assert.equal(metadata.reason, 'user_session');
  assert.equal(typeof metadata.counts, 'object');
  assert.equal(JSON.stringify(metadata).includes('audited'), false, 'no title in the audit');
  db.prepare("UPDATE audit_log SET created_at = datetime('now','-200 days') WHERE id = ?").run(row.id);
  pruneAuditLog(db);
  assert.ok(db.prepare('SELECT 1 FROM audit_log WHERE id = ?').get(row.id), 'kept past the 90-day prune');
  assert.deepEqual(findNeedles(db, dbPath, needlesOf(canary)), []);
});

test('AT7: a hard delete does not happen unless I type the name', async () => {
  const plain = seedSession('Exact Name', `CANARY-AT7a-${randomUUID()}`);
  for (const body of [undefined, {}, { confirm: 'Wrong' }]) {
    const refused = await call(alice, 'DELETE', `/api/providers/sessions/${plain.id}?force=true`, body);
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error.code, 'DELETE_CONFIRM_MISMATCH');
    assertIntact(plain.id, plain.transcript);
  }
  const query = await call(alice, 'DELETE', `/api/providers/sessions/${plain.id}?force=true&confirm=Exact%20Name`);
  assert.equal(query.status, 409, 'the phrase never travels in the URL');
  const preview = await call(alice, 'GET', `/api/providers/sessions/${plain.id}/delete-preview`);
  assert.equal(preview.status, 200);
  assert.equal(preview.json.data.confirmPhrase, 'Exact Name');
  assert.equal(preview.json.data.filesKept, true);
  assert.equal(typeof preview.json.data.counts.sessions, 'number');
  const viaHeader = await call(alice, 'DELETE', `/api/providers/sessions/${plain.id}?force=true`, undefined,
    { 'X-Nassaj-Delete-Confirm': encodeURIComponent('Exact Name') });
  assert.equal(viaHeader.status, 200, JSON.stringify(viaHeader.json));

  const arabic = seedSession('‏رحلــة إلى مَكَّة​', `CANARY-AT7b-${randomUUID()}`);
  const arabicPreview = await call(alice, 'GET', `/api/providers/sessions/${arabic.id}/delete-preview`);
  assert.equal(arabicPreview.json.data.confirmPhrase, 'رحلة إلى مكة');
  const arabicOk = await call(alice, 'DELETE', `/api/providers/sessions/${arabic.id}?force=true`, { confirm: ' رحلة  إلى مكة ' });
  assert.equal(arabicOk.status, 200, JSON.stringify(arabicOk.json));

  const emoji = seedSession('🚀 Launch', `CANARY-AT7c-${randomUUID()}`);
  const shortId = emoji.id.split('-')[0];
  assert.equal((await call(alice, 'DELETE', `/api/providers/sessions/${emoji.id}?force=true`, { confirm: 'Launch' })).status, 409);
  assert.equal((await call(alice, 'DELETE', `/api/providers/sessions/${emoji.id}?force=true`, { confirm: shortId })).status, 200);

  const archived = seedSession('archive me', `CANARY-AT7d-${randomUUID()}`);
  const archive = await call(alice, 'DELETE', `/api/providers/sessions/${archived.id}`);
  assert.equal(archive.status, 200);
  assert.equal(archive.json.data.action, 'archived', 'archive needs no phrase');

  const bulk = [seedSession('b1', 'AT7-b1'), seedSession('b2', 'AT7-b2')].map((s) => s.id);
  const badBulk = await call(alice, 'POST', '/api/providers/sessions/bulk', { action: 'delete_permanently', ids: bulk, confirm: 'delete 3 conversations' });
  assert.equal(badBulk.status, 409);
  const arBulk = await call(alice, 'POST', '/api/providers/sessions/bulk', { action: 'delete_permanently', ids: bulk, confirm: 'احذف 2 محادثة' });
  assert.equal(arBulk.status, 200, 'the bulk phrase is accepted in Arabic too (L-b)');
  assert.ok(arBulk.json.data.results.every((r: any) => r.success));
});

test('AT8: the retention button still deletes old chats after one confirmation (250 in 3 chunks)', async () => {
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const ids = Array.from({ length: 250 }, (_, i) => {
    const id = randomUUID();
    sessionsDb.createSession(id, 'claude', projectPath, `old ${i}`, old, old, null);
    participantsDb.recordSpawn(id, alice.id);
    return id;
  });
  const wrong = await call(alice, 'POST', '/api/providers/sessions/retention-run', { count: 250, olderThanDays: 30, confirm: 'delete 25 conversations' });
  assert.equal(wrong.status, 409);
  const issued = await call(alice, 'POST', '/api/providers/sessions/retention-run',
    { count: 250, olderThanDays: 30, confirm: 'delete 250 conversations older than 30 days' });
  assert.equal(issued.status, 200, JSON.stringify(issued.json));
  const confirm = `retention:${issued.json.data.runToken}`;
  for (const chunk of [ids.slice(0, 100), ids.slice(100, 200), ids.slice(200)]) {
    const response = await call(alice, 'POST', '/api/providers/sessions/bulk', { action: 'delete_permanently', ids: chunk, confirm });
    assert.equal(response.status, 200);
    assert.ok(response.json.data.results.every((r: any) => r.success), JSON.stringify(response.json.data.results[0]));
  }
  assert.ok(ids.every((id) => sessionsDb.getSessionById(id) === null));
  const extra = randomUUID();
  sessionsDb.createSession(extra, 'claude', projectPath, 'one more', old, old, null);
  participantsDb.recordSpawn(extra, alice.id);
  const beyond = await call(alice, 'POST', '/api/providers/sessions/bulk', { action: 'delete_permanently', ids: [extra], confirm });
  assert.equal(beyond.json.data.results[0].success, false, 'the token is spent after N items (R2-M3)');
  assert.notEqual(sessionsDb.getSessionById(extra), null);

  const young = randomUUID();
  sessionsDb.createSession(young, 'claude', projectPath, 'young', undefined, undefined, null);
  participantsDb.recordSpawn(young, alice.id);
  const fresh = await call(alice, 'POST', '/api/providers/sessions/retention-run',
    { count: 1, olderThanDays: 30, confirm: 'delete 1 conversations older than 30 days' });
  const tooYoung = await call(alice, 'POST', '/api/providers/sessions/bulk',
    { action: 'delete_permanently', ids: [young], confirm: `retention:${fresh.json.data.runToken}` });
  assert.equal(tooYoung.json.data.results[0].success, false, 'last activity must be older than D days (R2-M3)');
  assert.notEqual(sessionsDb.getSessionById(young), null);
  const stolen = await call(bob, 'POST', '/api/providers/sessions/bulk',
    { action: 'delete_permanently', ids: [extra], confirm: `retention:${fresh.json.data.runToken}` });
  assert.equal(stolen.json.data.results[0].success, false, 'the token is bound to its user');
});

test('AT9 + AT13: a failed check touches nothing; an unclassified table switches hard delete off, boot continues', async () => {
  const { id, transcript } = seedSession('guarded', `CANARY-AT9-${randomUUID()}`);
  const db = getConnection();
  db.exec('CREATE TABLE zz_b1880_unclassified (session_id TEXT)');
  closeConnection();
  await initializeDatabase(); // a reboot on the same DB must not throw
  stopReconcileScheduler();
  assert.equal(getHardDeleteReadiness().ready, false, 'boot continued with hard delete off');
  assert.throws(() => assertDeletionDependencies(getConnection()), /UNCLASSIFIED/, 'CI stays strict on the same DB');
  const blocked = await call(alice, 'DELETE', `/api/providers/sessions/${id}?force=true`, { confirm: 'guarded' });
  assert.equal(blocked.status, 503);
  assert.equal(blocked.json.error.code, 'DELETION_UNAVAILABLE');
  assertIntact(id, transcript);
  const archive = await call(alice, 'DELETE', `/api/providers/sessions/${id}`);
  assert.equal(archive.status, 200, 'archive keeps working');
  sessionsDb.updateSessionIsArchived(id, false);
  const healthSource = fs.readFileSync(path.join(import.meta.dirname, '../../../../index.js'), 'utf8');
  assert.match(healthSource, /hardDeleteReady/, '/health exposes hardDeleteReady');
  assert.match(healthSource, /secureDeleteActive/, '/health exposes the secure_delete read-back');
  getConnection().exec('DROP TABLE zz_b1880_unclassified');
  evaluateHardDeleteReadiness(getConnection());
  assert.equal(getHardDeleteReadiness().ready, true);
});

test('AT10: I cannot delete a chat that is still running; after stop it deletes and stays gone', async () => {
  const { id, transcript } = seedSession('running', `CANARY-AT10-${randomUUID()}`);
  const unregister = registerActiveSessionSource('test-provider', () => [id]);
  try {
    const busy = await call(alice, 'DELETE', `/api/providers/sessions/${id}?force=true`, { confirm: 'running' });
    assert.equal(busy.status, 409);
    assert.equal(busy.json.error.code, 'SESSION_BUSY');
    assertIntact(id, transcript);
  } finally {
    unregister();
  }
  const db = getConnection();
  const now = new Date().toISOString();
  insertRow(db, 'turn_supervisor_turns', { turn_id: `live-${id}`, user_id: alice.id, client_msg_id: `live-${id}`,
    session_id: id, state: 'running', terminal_outcome: null, created_at: now, updated_at: now });
  const turnBusy = await call(alice, 'DELETE', `/api/providers/sessions/${id}?force=true`, { confirm: 'running' });
  assert.equal(turnBusy.status, 409, 'a non-terminal turn is busy too');
  db.prepare("UPDATE turn_supervisor_turns SET state='terminal', terminal_outcome='cancelled' WHERE turn_id = ?").run(`live-${id}`);
  const stopped = await call(alice, 'DELETE', `/api/providers/sessions/${id}?force=true`, { confirm: 'running' });
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(sessionsDb.getSessionById(id), null, 'no stub row reappears');
});

test('AT12: a hard delete always removes the transcript (deletedFromDisk=false is refused)', async () => {
  const { id, transcript } = seedSession('keep file?', `CANARY-AT12-${randomUUID()}`);
  const response = await call(alice, 'DELETE', `/api/providers/sessions/${id}?force=true&deletedFromDisk=false`, { confirm: 'keep file?' });
  assert.equal(response.status, 400);
  assert.equal(response.json.error.code, 'HARD_DELETE_REQUIRES_TRANSCRIPT');
  assertIntact(id, transcript);
});

test('AT8b: a retention item spends the run only when it is deleted; runs per user are capped (qa cheap)', async () => {
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const id = randomUUID();
  sessionsDb.createSession(id, 'claude', projectPath, 'old busy', old, old, null);
  participantsDb.recordSpawn(id, alice.id);
  const issue = () => call(alice, 'POST', '/api/providers/sessions/retention-run',
    { count: 1, olderThanDays: 30, confirm: 'delete 1 conversations older than 30 days' });
  const run = (await issue()).json.data.runToken as string;
  const unregister = registerActiveSessionSource('retention-test', () => [id]);
  const busy = await call(alice, 'POST', '/api/providers/sessions/bulk', { action: 'delete_permanently', ids: [id], confirm: `retention:${run}` });
  unregister();
  assert.equal(busy.json.data.results[0].error.code, 'SESSION_BUSY');
  const retried = await call(alice, 'POST', '/api/providers/sessions/bulk', { action: 'delete_permanently', ids: [id], confirm: `retention:${run}` });
  assert.equal(retried.json.data.results[0].success, true, 'the failed item did not spend the budget');
  const tokens: string[] = [];
  for (let i = 0; i < 4; i += 1) tokens.push((await issue()).json.data.runToken);
  const other = randomUUID();
  sessionsDb.createSession(other, 'claude', projectPath, 'old other', old, old, null);
  participantsDb.recordSpawn(other, alice.id);
  const evicted = await call(alice, 'POST', '/api/providers/sessions/bulk', { action: 'delete_permanently', ids: [other], confirm: `retention:${tokens[0]}` });
  assert.equal(evicted.json.data.results[0].error.code, 'RETENTION_RUN_INVALID', 'only the newest runs of a user stay valid');
});
