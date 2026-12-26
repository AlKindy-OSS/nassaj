/**
 * B-2038 stage 4 — the Codex steer adapter against the real admission path and a
 * real database, with a stand-in App Server thread (its transport is covered by
 * codex-app-server-steer.test.ts and the acceptance test):
 *
 * - I-10 row 1: a steer before the native turn id is known is `steer_unavailable`
 *   and no row is written; an SDK-transport run is unarmed the same way.
 * - The payload hash is the rollout's canonical form for `local_image` inputs
 *   (equal to codexReceiptPayloadHash over the image data URL).
 * - A witness whose content differs from what was written is not delivery.
 * - Codex takes no non-image file (matrix `input.files: false`): file_rejected.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import type { CodexSteerObserver, CodexSteerWriteOutcome } from '../codex-app-server-run.js';

const sandbox = fs.mkdtempSync(path.join(process.env.NASSAJ_TEST_TMP || os.tmpdir(), 'b2038-adapter-'));
const ORIGINAL_DB = process.env.DATABASE_PATH;
process.env.DATABASE_PATH = path.join(sandbox, 'db.sqlite');

const database = await import('@/modules/database/index.js');
const { handleSessionSteer } = await import('@/modules/session-steer/index.js');
const { armCodexSteerRun, bindCodexSteerSession, codexSteerPayloadHash, findCodexPeerSteerTarget, unbindCodexSteerSession } = await import('../codex-steer-adapter.js');
const { codexReceiptPayloadHash } = await import('../codex-receipt-proof.js');

before(async () => {
  await database.initializeDatabase();
  database.getConnection().prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'starter', 'h', 'user'), (2, 'member', 'h', 'user')").run();
});
after(() => {
  database.closeConnection();
  if (ORIGINAL_DB === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = ORIGINAL_DB;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

/** A stand-in App Server thread: the test decides readiness and the write outcome. */
function standInThread() {
  const writes: Array<{ uuid: string; input: unknown[] }> = [];
  const state = { ready: false, turnId: 'native-1', outcome: 'sent' as CodexSteerWriteOutcome, observer: null as CodexSteerObserver | null };
  return {
    writes, state,
    thread: {
      steerReady: () => state.ready,
      peerTurnId: () => state.ready ? state.turnId : null,
      steer: async (request: { uuid: string; input: unknown[] }) => { writes.push(request); return state.outcome; },
      setSteerObserver: (observer: CodexSteerObserver | null) => { state.observer = observer; },
    },
  };
}

let n = 0;
const frames: Array<Record<string, any>> = [];
function arm(sessionId: string) {
  const standIn = standInThread();
  const handle = armCodexSteerRun({ thread: standIn.thread, starterUserId: 1, permissionMode: 'default',
    sessionId: () => sessionId, send: frame => { frames.push(frame); } })!;
  handle.bind(sessionId);
  return { ...standIn, handle };
}
const steer = (sessionId: string, turnId: string, extra: Record<string, unknown> = {}) => handleSessionSteer(
  { type: 'session-steer', sessionId, turnId, clientMsgId: `adapter-${++n}`, text: 'a note', ...extra },
  { senderUserId: 2, isWritable: () => true, getSessionProvider: () => 'codex', getDisplayName: () => 'member' },
);
const rows = () => (database.getConnection().prepare("SELECT count(*) AS n FROM message_coordination_ingress WHERE delivery_kind = 'steer'").get() as { n: number }).n;
const flush = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => { frames.length = 0; });

describe('B-2038 Codex steer adapter', () => {
  it('I-10: before the native turn id is known the steer is steer_unavailable and nothing is written', () => {
    const run = arm('s-early');
    const before = rows();
    const result = steer('s-early', run.handle.run.turnId);
    assert.deepEqual([result.ok, result.code], [false, 'steer_unavailable']);
    assert.equal(rows(), before);
    assert.equal(run.writes.length, 0);
    run.handle.announce();
    assert.equal(frames.length, 0, 'no steerable turn is announced before the turn is bound');
    run.handle.close('input_closed');
  });

  it('an SDK-transport run is live but unarmed: steer_unavailable', () => {
    bindCodexSteerSession('s-sdk', null);
    assert.equal(findCodexPeerSteerTarget('s-sdk'), null);
    const before = rows();
    assert.equal(steer('s-sdk', '51111111-2222-4333-8444-555555555555').code, 'steer_unavailable');
    assert.equal(rows(), before);
    unbindCodexSteerSession('s-sdk', null);
    assert.equal(steer('s-sdk', '51111111-2222-4333-8444-555555555555').code, 'turn_not_active');
  });

  it('B-2259: a live peer receipt needs the exact native turn, clientId and content, even if the ACK was lost', async () => {
    const { createPeerRunState } = await import('@/modules/peer-relay/index.js');
    const sessionId = 's-peer';
    const peerRun = createPeerRunState({ activeMemberCount: 2, userId: 1, sessionId, permissionMode: 'default' });
    const { state, thread, writes } = standInThread();
    const handle = armCodexSteerRun({ thread, starterUserId: 1, permissionMode: 'default', sessionId: () => sessionId,
      send: frame => frames.push(frame), peer: { current: () => peerRun, interrupt: () => assert.fail() } })!;
    handle.bind(sessionId);
    state.ready = true;
    assert.equal(findCodexPeerSteerTarget(sessionId), null, 'unarmed relay');
    peerRun.hookArmed = true;
    const target = findCodexPeerSteerTarget(sessionId)!;
    assert.equal(target.deliveryProof, 'witnessed', 'the live transport can prove delivery without waiting for exit');
    assert.equal(target.peerRun, peerRun);
    assert.equal(target.turnId, state.turnId);
    const statuses: string[] = [];
    peerRun.peerHop = 1;
    state.outcome = 'unknown';
    const item = { clientMsgId: 'peer:one', senderUserId: 1, senderName: 'peer', text: '', wrapped: 'report', uuid: 'u',
      peer: { onSettled: (status: string) => statuses.push(status) } };
    assert.equal(target.steer.enqueue(item).ok, true);
    await flush();
    const content = writes[0]!.input;
    const observer = state.observer!;
    observer.onWitness('other', content, state.turnId);
    observer.onWitness('u', content, 'other');
    observer.onWitness('u', [{ type: 'text', text: 'different' }], state.turnId);
    assert.deepEqual(statuses, []);
    observer.onWitness('u', content, state.turnId);
    assert.deepEqual([statuses, frames, writes.length], [['delivered'], [], 1]);
    state.turnId = 'native-2';
    assert.equal(target.steer.injectionArmed(), false);
    assert.equal(target.steer.enqueue(item).ok, false);
    peerRun.hookArmed = false;
    assert.equal(findCodexPeerSteerTarget(sessionId), null);
    handle.close('input_closed');
  });

  it('a bound turn is announced once, takes one write per steer, and a mismatched witness is not delivery', async () => {
    const run = arm('s-live');
    run.state.ready = true;
    run.handle.announce();
    run.handle.announce();
    assert.deepEqual(frames.map(frame => [frame.type, frame.sessionId, frame.starterSteerable]), [['steer-turn-state', 's-live', true]]);
    const result = steer('s-live', run.handle.run.turnId);
    assert.equal(result.ok, true);
    await flush();
    assert.equal(run.writes.length, 1);
    const [write] = run.writes;
    run.state.observer!.onWitness(write.uuid, [{ type: 'text', text: 'something else' }]);
    assert.equal(run.handle.run.hasPendingWork(), true, 'a different payload under our clientId is not our steer');
    run.state.observer!.onWitness(write.uuid, write.input);
    assert.equal(run.handle.run.hasPendingWork(), false);
    run.handle.close('input_closed');
    const delivered = frames.filter(frame => frame.type === 'steer-delivered').map(frame => frame.deliveryStatus);
    assert.deepEqual(delivered, ['delivered']);
    assert.deepEqual(frames.at(-1)?.type === 'steer-turn-state' && [frames.at(-1)!.steerable, frames.at(-1)!.starterSteerable], [false, false]);
    assert.equal(steer('s-live', run.handle.run.turnId).code, 'turn_not_active', 'the run is gone after close');
  });

  it('Codex takes images, not other files (matrix input): a file is file_rejected before anything is written', () => {
    const run = arm('s-file');
    run.state.ready = true;
    const before = rows();
    assert.equal(steer('s-file', run.handle.run.turnId, { files: [{ name: 'notes.txt' }] }).code, 'file_rejected');
    assert.equal(rows(), before);
    run.handle.close('input_closed');
  });

  it('the payload hash is the rollout canonical form of a local_image input', () => {
    const bucket = 'c'.repeat(32);
    const dir = path.join(path.dirname(process.env.DATABASE_PATH!), 'chat-images', bucket);
    fs.mkdirSync(dir, { recursive: true });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    fs.writeFileSync(path.join(dir, 'image_0.png'), bytes);
    const wrapped = '<nassaj-steer from="member" role="member">\nlook\n</nassaj-steer>';
    const dataUrl = `data:image/png;base64,${bytes.toString('base64')}`;
    assert.equal(codexSteerPayloadHash(wrapped, [{ bucket, name: 'image_0.png' }]), codexReceiptPayloadHash(wrapped, [dataUrl]));
    assert.equal(codexSteerPayloadHash(wrapped), codexReceiptPayloadHash(wrapped, []));
    assert.equal(codexSteerPayloadHash(wrapped, [{ bucket, name: 'image_9.png' }]), null, 'an unreadable image refuses');
  });
});
