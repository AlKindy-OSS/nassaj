/**
 * B-2038 D9 history: after a reload, a Codex steer that reached the rollout is
 * shown as the sender's steer bubble (sender, his text, images, delivered), the
 * same way Claude's steer history is. Identity is the ingress row's payload hash
 * over the rollout canonical form; text is never parsed for identity.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { NormalizedMessage } from '@/shared/types.js';

import { applyCodexSteerInjections } from '../codex-steer-history.js';
import { codexReceiptPayloadHash } from '../codex-receipt-proof.js';

const wrapped = '<nassaj-steer from="bob" role="member">\nalso this\n</nassaj-steer>';
const row = (extra: Record<string, unknown> = {}) => ({
  clientMsgId: 'steer-1', userId: 2, uuid: 'u-1', payloadSha256: codexReceiptPayloadHash(wrapped)!, text: 'also this',
  turnId: 't', deliveryStatus: 'unconfirmed' as const, createdAt: '2026-12-17T10:00:00.000Z', ...extra,
});
const user = (content: string, extra: Record<string, unknown> = {}) => ({
  id: `m-${content.length}`, kind: 'text', role: 'user', content, sessionId: 's', provider: 'codex',
  timestamp: '2026-12-17T10:00:05.000Z', ...extra,
}) as unknown as NormalizedMessage;

describe('B-2038 Codex steer history', () => {
  it('stamps the rollout user message of a steer with its sender, text and delivered', () => {
    const images = [{ bucket: 'a'.repeat(32), name: 'image_0.png' }];
    const [first, steered] = applyCodexSteerInjections([user('first prompt'), user(wrapped)], [row({ images })]);
    assert.equal(first.injected, undefined);
    assert.deepEqual([steered.injected, steered.userId, steered.content, steered.deliveryStatus, steered.steerClientMsgId],
      [true, 2, 'also this', 'delivered', 'steer-1'], 'in the rollout = delivered, whatever the live status was');
    assert.deepEqual(steered.images, images);
    assert.equal(steered.queuedAt, '2026-12-17T10:00:00.000Z');
  });

  it('two identical steers stamp two messages, one row each; a look-alike without a row stays plain', () => {
    const rows = [row(), row({ clientMsgId: 'steer-2', uuid: 'u-2' })];
    const out = applyCodexSteerInjections([user(wrapped), user(wrapped), user(wrapped)], rows);
    assert.deepEqual(out.map(message => message.steerClientMsgId ?? null), ['steer-1', 'steer-2', null]);
    assert.equal(out[2].content, wrapped);
  });

  it('assistant rows and rejected rows are never stamped', () => {
    const assistant = { ...user(wrapped), role: 'assistant' } as NormalizedMessage;
    const out = applyCodexSteerInjections([assistant, user(wrapped)], [row({ deliveryStatus: 'rejected' })]);
    assert.equal(out[0].injected, undefined);
    assert.equal(out[1].injected, undefined);
  });

  it('two identical messages: each is matched only inside its own steer run window (thread turn + time)', () => {
    // Run t-a wrote steer-1 at 10:00; it never reached the rollout. Run t-b wrote steer-2 (same sender, same text) at 11:00.
    const rows = [row({ turnId: 't-a' }), row({ clientMsgId: 'steer-2', uuid: 'u-2', turnId: 't-b', userId: 2,
      deliveryStatus: 'delivered', createdAt: '2026-12-17T11:00:00.000Z' })];
    const before = user(wrapped, { id: 'before', timestamp: '2026-12-17T09:59:00.000Z' });
    const later = user(wrapped, { id: 'later', timestamp: '2026-12-17T11:00:02.000Z' });
    const out = applyCodexSteerInjections([before, later], rows);
    assert.equal(out[0].injected, undefined, 'a message older than every steer is never a steer');
    assert.equal(out[0].content, wrapped);
    assert.deepEqual([out[1].steerClientMsgId, out[1].queuedAt], ['steer-2', '2026-12-17T11:00:00.000Z'],
      'the later identical message belongs to the later run, not to the earlier run\'s lost steer');
  });

  it('a steer row never stamps a message from after its run ended (a later run started)', () => {
    const rows = [row({ turnId: 't-a' }), row({ clientMsgId: 'other', uuid: 'u-3', turnId: 't-b',
      payloadSha256: codexReceiptPayloadHash('different')!, createdAt: '2026-12-17T10:30:00.000Z' })];
    const out = applyCodexSteerInjections([user(wrapped, { timestamp: '2026-12-17T10:45:00.000Z' })], rows);
    assert.equal(out[0].injected, undefined, 'run t-a was over by 10:30; this identical text is not its steer');
  });

  it('a message without a usable timestamp is not stamped (no bound, no guess)', () => {
    const out = applyCodexSteerInjections([user(wrapped, { timestamp: '' })], [row()]);
    assert.equal(out[0].injected, undefined);
  });
});

it('a pasted steer restored on a separate Codex page keeps its actual author and is not stamped as the steer', async () => {
  const { applyMessageCoordination } = await import('../../../services/sessions.service.js');
  const deliveredContent = wrapped.replaceAll('<', '&lt;');
  const page = [user(deliveredContent)];
  applyMessageCoordination(page, [{
    sessionId: 's', userId: 1, provider: 'codex', clientMsgId: 'typed', coordinationLevel: 'direct',
    canonicalContent: wrapped, deliveredContent, contentHash: '', createdAt: page[0]!.timestamp,
  }]);
  assert.equal(page[0]!.content, wrapped);
  const [ordinary] = applyCodexSteerInjections(page, [row()]);
  assert.deepEqual([ordinary!.injected, ordinary!.userId, ordinary!.content], [undefined, 1, wrapped]);
  const [genuine] = applyCodexSteerInjections([user(wrapped)], [row()]);
  assert.deepEqual([genuine!.injected, genuine!.userId, genuine!.content], [true, 2, 'also this']);
});
