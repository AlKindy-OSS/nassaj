/** B-2321: reload the sender's chat from real native history and the durable steer queue. */
import '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { getConnection, initializeDatabase, messageAuthorsDb, messageCoordinationDb, participantsDb, sessionsDb } from '@/modules/database/index.js';
import { claudeProjectsSandbox, codexRolloutPath, codexSessionsSandbox, withCodexSessionMeta } from '@/shared/__tests__/provider-root-sandbox.js';

import { claudeTextPayloadHash } from '../list/claude/claude-receipt-identity.js';
import { codexReceiptPayloadHash } from '../list/codex/codex-receipt-proof.js';

import { HistoryReadLease } from './history-budget.service.js';
import { sessionsService } from './sessions.service.js';

const start = '2026-12-31T10:00:00.000Z';
const later = '2026-12-31T10:01:00.000Z';
const uuid = (n: number) => `91111111-2222-4333-8444-55555555555${n}`;
const wrapped = '<nassaj-steer from="bob" role="member">\nalready read\n</nassaj-steer>';

function transcript(provider: 'claude' | 'codex', sessionId: string) {
  const file = provider === 'claude' ? path.join(claudeProjectsSandbox('recovery-'), sessionId + '.jsonl')
    : codexRolloutPath(codexSessionsSandbox('recovery-'), sessionId);
  const rows = [wrapped, 'next turn'].map((text, i) => {
    const timestamp = i ? later : start;
    return provider === 'claude'
      ? { sessionId, timestamp, uuid: uuid(i), type: 'user', message: { role: 'user', content: text } }
      : { timestamp, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } };
  });
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  if (provider === 'codex') withCodexSessionMeta(file, sessionId);
  sessionsDb.createSession(sessionId, provider, '/workspace/demo', undefined, undefined, undefined, file);
  participantsDb.recordSpawn(sessionId, 1);
  participantsDb.recordSpawn(sessionId, 2);
  return file;
}

function record(provider: 'claude' | 'codex', sessionId: string, n: number, userId: number, text: string) {
  const clientMsgId = provider + '-' + n;
  const payload = n ? text : wrapped;
  const payloadSha256 = (provider === 'claude' ? claudeTextPayloadHash(payload) : codexReceiptPayloadHash(payload))!;
  assert.equal(messageCoordinationDb.insertSteer({ provider, userId, sessionId, clientMsgId, text, uuid: uuid(n),
    payloadSha256, turnId: uuid(7), ...(n === 2 ? { files: [{ name: 'report.pdf', size: 64 }] } : {}) }), 'inserted');
  getConnection().prepare('UPDATE message_coordination_ingress SET created_at = ? WHERE client_msg_id = ?')
    .run(start.replace('00.000', '0' + n + '.000'), clientMsgId);
  return clientMsgId;
}

test.before(async () => {
  process.env.NASSAJ_LIGHT_HISTORY_ENABLED = '1';
  await initializeDatabase();
  getConnection().exec("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'alice', 'h', 'user'), (2, 'bob', 'h', 'user')");
});

for (const provider of ['claude', 'codex'] as const) {
  test(`B-2321: after reload only the sender sees each unread ${provider} steer, on its own page`, async () => {
    const sid = 'recover-' + provider;
    transcript(provider, sid);
    const sent = record(provider, sid, 0, 2, 'already read');
    const unread = record(provider, sid, 1, 2, 'not read');
    const uncertain = record(provider, sid, 2, 2, 'unconfirmed text');
    const other = record(provider, sid, 3, 1, 'other sender');
    const chat = { includeOwnSteers: true, displayMask: true };
    const read = (id: number) => sessionsService.fetchHistory(sid, id, chat);
    assert.equal((await read(2)).messages.length, 2, 'a queued message has no failure yet');
    for (const id of [sent, uncertain]) assert.ok(messageCoordinationDb.updateSteerStatus(id, 2, 'unconfirmed'));
    assert.ok(messageCoordinationDb.updateSteerStatus(unread, 2, 'rejected'));
    assert.ok(messageCoordinationDb.updateSteerStatus(other, 1, 'rejected'));
    const [sender, viewer, shared] = await Promise.all([read(2), read(1), sessionsService.fetchHistory(sid, 2)]);
    assert.deepEqual(sender.messages.map(m => m.content), ['already read', 'not read', 'unconfirmed text', 'next turn']);
    assert.deepEqual(viewer.messages.map(m => m.content), ['already read', 'other sender', 'next turn']);
    assert.deepEqual(shared.messages.map(m => m.content), ['already read', 'next turn'], 'no recovery in share/export reads');
    assert.deepEqual(sender.messages[2].steerFiles, [{ name: 'report.pdf', size: 64 }]);
    const light = await sessionsService.fetchHistory(sid, 2, { ...chat, payloadMode: 'light', revision: sender.revision });
    assert.deepEqual(light.messages.map(m => m.id), sender.messages.map(m => m.id));
    for (const history of [sender, light]) {
      assert.deepEqual(history.messages.filter(m => m.injected).map(m => [m.steerClientMsgId, m.deliveryStatus, m.userId]),
        [[sent, 'delivered', 2], [unread, 'rejected', 2], [uncertain, 'unconfirmed', 2]]);
      assert.equal(history.messages[1].queuedAt, history.messages[1].timestamp);
      assert.equal(history.messages[1].clientMsgId, undefined);
    }
    await sessionsService.withHistoryLeaseCallback(sid, 2, { ...chat, payloadMode: 'light' }, new AbortController().signal,
      bounded => assert.deepEqual(bounded.messages.map(m => m.id), sender.messages.map(m => m.id)));
    const newest = await sessionsService.fetchHistory(sid, 2, { ...chat, limit: 2 });
    const older = await sessionsService.fetchHistory(sid, 2, { ...chat, limit: 2, offset: 2, cursor: newest.nextCursor ?? undefined });
    assert.equal(newest.total, 4);
    assert.deepEqual([...older.messages, ...newest.messages].map(m => m.id), sender.messages.map(m => m.id));
    assert.ok(messageCoordinationDb.updateSteerStatus(uncertain, 2, 'delivered'));
    assert.equal((await read(2)).messages.length, 3, 'later confirmation removes recovery even if the transcript did not change');
    await assert.rejects(sessionsService.fetchHistory(sid, 2, { ...chat, revision: sender.revision }), /revision changed/i);
    await assert.rejects(sessionsService.fetchHistory(sid, null, chat), /not found/iu);
  });
}

test('B-2321: a one-message page cannot bypass the cost of matching the whole transcript', async () => {
  const sid = 'recover-many';
  const file = transcript('claude', sid);
  const extra = Array.from({ length: 1000 }, (_, i) => JSON.stringify({
    type: 'user', sessionId: sid, timestamp: later, uuid: 'message-' + i,
    message: { role: 'user', content: 'message ' + i },
  }));
  appendFileSync(file, extra.join('\n') + '\n');
  const id = record('claude', sid, 4, 2, 'not read');
  assert.ok(messageCoordinationDb.updateSteerStatus(id, 2, 'rejected'));
  for (let i = 0; i < 5; i++) messageAuthorsDb.recordUserMessage(sid, 2, 'message ' + i);
  const read = async (comparisons: number, recover: boolean) => {
    const lease = new HistoryReadLease(new AbortController().signal, { comparisons });
    try {
      await lease.initialize(file);
      return await sessionsService.fetchHistory(sid, 2, { limit: 1, includeOwnSteers: recover, historyLease: lease });
    } finally {
      await lease.close();
    }
  };
  assert.equal((await read(10000, false)).messages.length, 1, 'only one row is matched without recovery');
  const permitted = await read(50000, true);
  assert.equal(permitted.total, 1003);
  assert.equal(permitted.messages.length, 1);
  await assert.rejects(read(10000, true), { code: 'HISTORY_BUDGET_EXCEEDED' });
});
