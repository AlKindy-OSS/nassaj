import assert from 'node:assert/strict';
import test from 'node:test';

import { attachCodexCompletionProof, readCodexCompletionProof } from '@/shared/utils.js';

import { createCodexReceiptCallerFixture } from '../../../../../../tests/helpers/codex-receipt-caller-fixture.js';
import { unboundCodexIdentifiers } from '../../../../../../tests/helpers/codex-receipt-current-caller.mjs';

/**
 * B-1794: names the fixture leaves unbound on purpose — each sits on a path no fixture
 * test drives (history transfer, missing cwd, missing governance, branch input, the
 * coordinator usage roll-up). A new import on the launch path must be bound, or every
 * caller test fails with a ReferenceError (as after T-2107).
 */
const UNREACHED_UNBOUND = [
  'GOVERNANCE_MISSING_CODE', 'GOVERNANCE_MISSING_MESSAGE', 'HISTORY_LIMITS', 'accumulateCodexCoordinatorUsage',
  'buildCodexBranchInput', 'buildCwdMissingPayload', 'historyTransferLedger', 'selectCodexPostTurnUsage',
  'wrapCodexBranchInput',
];

test('B-1794: every name the actual caller uses is bound, except the documented unreached ones', () => {
  const f = createCodexReceiptCallerFixture({ installedSdk: { Codex: class {} } });
  assert.deepEqual(unboundCodexIdentifiers(f.bindings), UNREACHED_UNBOUND);
});

test('actual new caller reserves minted ID before session_created, rejects collision, and only owner releases it', async () => {
  let release!: () => void, entered!: () => void, runs = 0;
  const gate = new Promise<void>(r => { release = r; });
  const started = new Promise<void>(r => { entered = r; });
  class SDK {
    id = 'minted-thread'; startThread() { return this; } resumeThread() { return this; }
    async runStreamed() {
      runs++;
      return { events: (async function* () {
        yield { type: 'thread.started', thread_id: 'minted-thread' };
        entered(); await gate;
        yield { type: 'turn.completed', usage: {} };
      })() };
    }
  }
  const f = createCodexReceiptCallerFixture({ installedSdk: { Codex: SDK } });
  let nested: Promise<void> | undefined;
  f.writer.send = (frame: any) => {
    f.frames.push(frame);
    if (frame.kind === 'session_created') nested = f.run({ sessionId: 'minted-thread' });
  };
  const first = f.run({ sessionId: null });
  await started; await nested;
  assert.equal(runs, 1); assert.ok(f.frames.some(frame => frame.code === 'session_busy'));
  await f.run({ sessionId: null }); // same minted ID from a second SDK is a collision
  assert.equal(runs, 2);
  await f.run({ sessionId: 'minted-thread' });
  assert.equal(runs, 2, 'colliding invocation cannot release the original reservation');
  release(); await first;
  await f.run({ sessionId: 'minted-thread' });
  assert.equal(runs, 3, 'reservation releases after the owning iterator completes');
});

test('actual resumed caller captures pre-effect window and transports successful proof to persistence seam', async () => {
  const order: string[] = [];
  const proof = { version: 'codex_user_v1', userMessageId: 'native', turnId: 'turn', payloadSha256: 'a'.repeat(64) };
  class SDK {
    id = 'parent'; startThread() { return this; } resumeThread() { return this; }
    async runStreamed() { order.push('effect'); return { events: (async function* () { yield { type: 'turn.completed', usage: {} }; })() }; }
  }
  const f = createCodexReceiptCallerFixture({ installedSdk: { Codex: SDK }, receiptBindings: {
    captureCodexReceiptWindow: async (_id: string, mode: string) => { order.push(mode); return { mode }; },
    codexReceiptPayloadHash: () => 'a'.repeat(64), attachCodexCompletionProof,
    resolveCodexUserProof: async (_id: string, window: any, isNew: boolean) => { assert.equal(window.mode, 'resume'); assert.equal(isNew, false); return proof; },
  } });
  await f.run({ clientMsgId: 'client' });
  assert.deepEqual(order, ['resume', 'effect']);
  const complete = f.frames.find(frame => frame.kind === 'complete');
  assert.deepEqual(readCodexCompletionProof(complete), proof);
  assert.equal(JSON.stringify(complete).includes('codexUserProof'), false);
  assert.equal(readCodexCompletionProof({ ...complete }), undefined);
});

for (const mode of ['new', 'resume']) {
  test(`B-2097 actual ${mode} caller requests display pairing before the first model output`, async () => {
    const id = mode === 'new' ? 'minted-display' : 'parent';
    let captured: unknown[] | undefined;
    let beforeOutput: unknown[] | undefined;
    class SDK {
      id = id; startThread() { return this; } resumeThread() { return this; }
      async runStreamed() {
        return { events: (async function* () {
          yield { type: 'thread.started', thread_id: id };
          yield { type: 'turn.started' };
          beforeOutput = captured;
          yield { type: 'turn.completed', usage: {} };
        })() };
      }
    }
    const f = createCodexReceiptCallerFixture({ installedSdk: { Codex: SDK }, receiptBindings: {
      captureCodexReceiptWindow: async (sessionId: string, kind: string) => ({ sessionId, mode: kind }),
      codexReceiptPayloadHash: () => 'a'.repeat(64),
      bindCodexDisplayReceipt: async (...args: unknown[]) => { captured = args; return true; },
    } });
    await f.run({ clientMsgId: 'cmid_display', sessionId: mode === 'new' ? null : id });
    assert.deepEqual(beforeOutput?.slice(0, 4), [{ sessionId: id, userId: 1, clientMsgId: 'cmid_display' },
      { sessionId: id, mode }, mode === 'new', 'a'.repeat(64)]);
  });
}
