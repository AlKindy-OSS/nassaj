/**
 * T-1903 reload: a real Claude transcript read through sessionsService. Both
 * delivery shapes from the A0 spike (mid-turn `queued_command` attachment and
 * a post-tool user line with our uuid) come back as injected rows of the
 * SENDER with the wrapper stripped; a member who TYPED a wrapper look-alike
 * stays an ordinary message; an unknown queued_command stays invisible.
 */
// B-1771: FIRST import. Run ad hoc with the operator HOME, this test wrote into
// the real home (member tree or provider state); the sandbox moves HOME first.
import '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

// eslint-disable-next-line boundaries/no-unknown -- shared test fixture helper (same seam as sandbox-home)
import { claudeProjectsSandbox } from '@/shared/__tests__/provider-root-sandbox.js';
import { closeConnection, getConnection, initializeDatabase, messageCoordinationDb, participantsDb, sessionsDb } from '@/modules/database/index.js';
import { buildSteerWrapper } from '@/modules/session-steer/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

import { resetHistorySnapshotCacheForTests } from '../../services/session-history-light.service.js';
import { sessionsService } from '../../services/sessions.service.js';

import {
  applyClaudeSteerInjections, claudeTextPayloadHash, markSteerCandidate, readQueuedSteerPrompt,
} from './claude-receipt-identity.js';

const SID = 'steer-history-0001';
const TURN = '81111111-2222-4333-8444-555555555555';
const U1 = '91111111-2222-4333-8444-555555555551';
const U2 = '91111111-2222-4333-8444-555555555552';
const FOREIGN = '91111111-2222-4333-8444-555555555553';

test('reload marks verified injections only, by ingress identity, never by text', async () => {
  const dir = await mkdtemp('/var/tmp/steer-hist-');
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  resetHistorySnapshotCacheForTests();
  try {
    const db = getConnection();
    db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'alice', 'h', 'user'), (2, 'bob', 'h', 'user')").run();
    const mid = buildSteerWrapper('bob', 'mid-turn note')!;
    const late = buildSteerWrapper('bob', 'after the tools')!;
    for (const [n, uuid, text, wrapped] of [[1, U1, 'mid-turn note', mid], [2, U2, 'after the tools', late]] as const) {
      assert.equal(messageCoordinationDb.insertSteer({ clientMsgId: `h-${n}`, userId: 2, provider: 'claude', sessionId: SID,
        turnId: TURN, text, uuid, payloadSha256: claudeTextPayloadHash(wrapped)! }), 'inserted');
    }
    const lines = [
      { type: 'user', uuid: 'a1111111-2222-4333-8444-555555555555', sessionId: SID, message: { role: 'user', content: 'start' } },
      { type: 'attachment', uuid: 'b1111111-2222-4333-8444-555555555555', sessionId: SID,
        attachment: { type: 'queued_command', prompt: mid, source_uuid: U1 } },
      { type: 'queue-operation', operation: 'remove', sessionId: SID },
      { type: 'attachment', uuid: 'c1111111-2222-4333-8444-555555555555', sessionId: SID,
        attachment: { type: 'queued_command', prompt: 'someone else', source_uuid: FOREIGN } },
      { type: 'assistant', uuid: 'd1111111-2222-4333-8444-555555555555', sessionId: SID,
        message: { role: 'assistant', model: 'claude', content: [{ type: 'text', text: 'ok' }] } },
      { type: 'user', uuid: U2, sessionId: SID, message: { role: 'user', content: late } },
      { type: 'user', uuid: 'e1111111-2222-4333-8444-555555555555', sessionId: SID, message: { role: 'user', content: mid } },
    ];
    const file = path.join(claudeProjectsSandbox('steer-hist-'), `${SID}.jsonl`);
    await writeFile(file, `${lines.map(l => JSON.stringify(l)).join('\n')}\n`);
    sessionsDb.createSession(SID, 'claude', dir, undefined, undefined, undefined, file);
    participantsDb.recordSpawn(SID, 1);

    const history = await sessionsService.fetchHistory(SID, 1, {});
    const users = history.messages.filter(m => m.kind === 'text' && m.role === 'user');
    assert.deepEqual(users.map(m => [m.content, m.injected ?? false, m.userId ?? null]), [
      ['start', false, users[0].userId ?? null],
      ['mid-turn note', true, 2],
      ['after the tools', true, 2],
      [mid, false, users[3].userId ?? null],
    ]);
    assert.notEqual(users[3].userId, 2, 'the typed look-alike is never attributed to the sender');
    assert.deepEqual([users[1].steerClientMsgId, users[1].deliveryStatus], ['h-1', 'delivered']);
    assert.ok(!history.messages.some(m => m.content === 'someone else'), 'unknown queued_command stays invisible');
  } finally {
    resetHistorySnapshotCacheForTests();
    closeConnection();
    await rm(dir, { recursive: true, force: true });
  }
});

test('stamp unit: uuid+hash must both match; tampered candidate dropped; look-alike untouched', () => {
  const uuid = 'f1111111-2222-4333-8444-555555555555';
  const wrapped = buildSteerWrapper('bob', 'please also check 1')!;
  const rows = [{ clientMsgId: 'steer-1', userId: 2, uuid, payloadSha256: claudeTextPayloadHash(wrapped)!, text: 'please also check 1' }];
  const queued = readQueuedSteerPrompt({ type: 'attachment', attachment: { type: 'queued_command', prompt: [{ type: 'text', text: wrapped }], source_uuid: uuid } }, new Set([uuid]))!;
  assert.equal(queued.text, wrapped, 'block-array prompts are joined');
  assert.equal(readQueuedSteerPrompt({ type: 'attachment', attachment: { type: 'queued_command', prompt: wrapped, source_uuid: 'x' } }, new Set([uuid])), null);
  const msg = (id: string, content: string) => ({ id, kind: 'text', role: 'user', content, provider: 'claude', sessionId: SID, timestamp: '' }) as NormalizedMessage;
  const injected = msg(`${uuid}_steer`, queued.text);
  markSteerCandidate(injected, uuid);
  const spoof = msg('u-spoof_text_0', wrapped);
  const tampered = msg('u-t_steer', `${wrapped} `);
  markSteerCandidate(tampered, uuid);
  const out = applyClaudeSteerInjections([spoof, injected, tampered], rows);
  assert.equal(out.length, 2, 'an unproven queued candidate is dropped');
  assert.deepEqual([out[1].injected, out[1].userId, out[1].content, out[1].steerClientMsgId, out[1].deliveryStatus],
    [true, 2, 'please also check 1', 'steer-1', 'delivered']);
  assert.deepEqual([out[0].injected, out[0].userId, out[0].content], [undefined, undefined, wrapped]);
});

test('B-1697: a reloaded steer with images carries store refs, never the path note or an absolute path', async () => {
  const dir = await mkdtemp('/var/tmp/steer-hist-img-');
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  resetHistorySnapshotCacheForTests();
  try {
    const db = getConnection();
    db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'alice', 'h', 'user'), (2, 'bob', 'h', 'user'), (3, 'carol', 'h', 'user')").run();
    const bucket = 'cd'.repeat(16);
    const absolute = `/srv/data/chat-images/${bucket}/image_0.png`;
    const wrapped = buildSteerWrapper('bob', `see this\n\n[Images provided at the following paths:]\n1. ${absolute}`)!;
    assert.equal(messageCoordinationDb.insertSteer({ clientMsgId: 'img-1', userId: 2, provider: 'claude', sessionId: SID,
      turnId: TURN, text: 'see this', uuid: U1, payloadSha256: claudeTextPayloadHash(wrapped)!,
      images: [{ bucket, name: 'image_0.png' }, { bucket: '../etc', name: 'passwd' }] }), 'inserted');
    const lines = [
      { type: 'user', uuid: 'a1111111-2222-4333-8444-555555555555', sessionId: SID, message: { role: 'user', content: 'start' } },
      { type: 'user', uuid: U1, sessionId: SID, message: { role: 'user', content: wrapped } },
    ];
    const file = path.join(claudeProjectsSandbox('steer-hist-img-'), `${SID}.jsonl`);
    await writeFile(file, `${lines.map(l => JSON.stringify(l)).join('\n')}\n`);
    sessionsDb.createSession(SID, 'claude', dir, undefined, undefined, undefined, file);
    participantsDb.recordSpawn(SID, 1);

    const history = await sessionsService.fetchHistory(SID, 1, {});
    const steerRow = history.messages.find(m => m.injected);
    assert.ok(steerRow, 'the injection is stamped');
    assert.equal(steerRow.content, 'see this');
    assert.deepEqual(steerRow.images, [{ bucket, name: 'image_0.png' }], 'only well-formed refs survive');
    assert.doesNotMatch(JSON.stringify(steerRow), /\/srv\/data|Images provided/u, 'no absolute path or note to the client');
    // Refs reach only readers of the session: under project-membership enforcement
    // a user who is neither participant nor author of an unregistered session is refused.
    process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
    resetHistorySnapshotCacheForTests();
    await assert.rejects(sessionsService.fetchHistory(SID, 3, {}), /SESSION_NOT_FOUND|not found/iu);
  } finally {
    delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
    resetHistorySnapshotCacheForTests();
    closeConnection();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a reloaded steer with files carries {name,size} refs as steerFiles, never the path note', async () => {
  const dir = await mkdtemp('/var/tmp/steer-hist-file-');
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  resetHistorySnapshotCacheForTests();
  try {
    const db = getConnection();
    db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'alice', 'h', 'user'), (2, 'bob', 'h', 'user')").run();
    const absolute = '/srv/proj/.nassaj-uploads/inbox/report.pdf';
    const wrapped = buildSteerWrapper('bob', `[Files provided at the following paths:]\n1. ${absolute}`)!;
    assert.equal(messageCoordinationDb.insertSteer({ clientMsgId: 'file-1', userId: 2, provider: 'claude', sessionId: SID,
      turnId: TURN, text: '', uuid: U1, payloadSha256: claudeTextPayloadHash(wrapped)!,
      files: [{ name: 'report.pdf', size: 12 }, { name: '../etc/passwd', size: 1 }] }), 'inserted', 'a file-only steer row');
    const lines = [
      { type: 'user', uuid: 'a1111111-2222-4333-8444-555555555555', sessionId: SID, message: { role: 'user', content: 'start' } },
      { type: 'user', uuid: U1, sessionId: SID, message: { role: 'user', content: wrapped } },
    ];
    const file = path.join(claudeProjectsSandbox('steer-hist-file-'), `${SID}.jsonl`);
    await writeFile(file, `${lines.map(l => JSON.stringify(l)).join('\n')}\n`);
    sessionsDb.createSession(SID, 'claude', dir, undefined, undefined, undefined, file);
    participantsDb.recordSpawn(SID, 1);

    const history = await sessionsService.fetchHistory(SID, 1, {});
    const steerRow = history.messages.find(m => m.injected);
    assert.ok(steerRow, 'the injection is stamped');
    assert.equal(steerRow.content, '');
    assert.deepEqual(steerRow.steerFiles, [{ name: 'report.pdf', size: 12 }], 'only well-formed refs survive');
    assert.doesNotMatch(JSON.stringify(steerRow), /\/srv\/proj|Files provided/u, 'no path or note to the client');
  } finally {
    resetHistorySnapshotCacheForTests();
    closeConnection();
    await rm(dir, { recursive: true, force: true });
  }
});

test('B-1991: a steer queued at minute 0 and read by the CLI at minute 2 reloads with queuedAt = minute 0', async () => {
  const dir = await mkdtemp('/var/tmp/steer-hist-time-');
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  resetHistorySnapshotCacheForTests();
  const sentAt = '2026-12-14T10:00:00.000Z';
  const pickedUpAt = '2026-12-14T10:02:00.000Z';
  try {
    const db = getConnection();
    db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'alice', 'h', 'user'), (2, 'bob', 'h', 'user')").run();
    const wrapped = buildSteerWrapper('bob', 'check the logs too')!;
    assert.equal(messageCoordinationDb.insertSteer({ clientMsgId: 'time-1', userId: 2, provider: 'claude', sessionId: SID,
      turnId: TURN, text: 'check the logs too', uuid: U1, payloadSha256: claudeTextPayloadHash(wrapped)! }), 'inserted');
    db.prepare("UPDATE message_coordination_ingress SET created_at = ? WHERE client_msg_id = 'time-1'").run(sentAt);
    const lines = [
      { type: 'user', uuid: 'a1111111-2222-4333-8444-555555555555', sessionId: SID, timestamp: '2026-12-14T09:59:00.000Z',
        message: { role: 'user', content: 'start' } },
      { type: 'user', uuid: U1, sessionId: SID, timestamp: pickedUpAt, message: { role: 'user', content: wrapped } },
    ];
    const file = path.join(claudeProjectsSandbox('steer-hist-time-'), `${SID}.jsonl`);
    await writeFile(file, `${lines.map(l => JSON.stringify(l)).join('\n')}\n`);
    sessionsDb.createSession(SID, 'claude', dir, undefined, undefined, undefined, file);
    participantsDb.recordSpawn(SID, 1);

    const history = await sessionsService.fetchHistory(SID, 1, {});
    const steerRow = history.messages.find(m => m.injected);
    assert.ok(steerRow, 'the injection is stamped');
    assert.equal(steerRow.timestamp, pickedUpAt, 'the transcript keeps the pickup time');
    assert.equal(steerRow.queuedAt, sentAt, 'the send time survives a reload');
  } finally {
    resetHistorySnapshotCacheForTests();
    closeConnection();
    await rm(dir, { recursive: true, force: true });
  }
});
