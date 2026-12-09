/**
 * ADR-249 §8 receipt binding, per provider mechanism (backlog fix): the single
 * replacement point must set both `command` (what the provider receives) and
 * `data.command` (what the receipt capability captures).
 *   - Claude: createClaudeReceiptPrompt binds claude_payload_sha256 only when the
 *     capability's captured command equals the command it is given.
 *   - Codex: the send-time proof is codexReceiptPayloadHash(command) and history
 *     re-hashes the transcript row, which holds the delivered text.
 *   - readVendorReceiptInvocation: the hosted vendors still alive as bodies
 *     (deepseek, glm); qwen/hermes/kimi are retired and never mint.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { codexReceiptPayloadHash, createVendorReceiptInvocation, readVendorReceiptInvocation } from '@/modules/providers/index.js';

// eslint-disable-next-line boundaries/dependencies -- the Claude receipt prompt is internal to providers.
import { claudeTextPayloadHash, createClaudeReceiptPrompt } from '../providers/list/claude/claude-receipt-identity.js';

import { joinDelivered } from './session-excerpt.gate.js';

const USER = 42;
const CLIENT_MSG_ID = 'receipt-1';
const typed = 'لخّص الخطة';
const delivered = joinDelivered(['<nassaj-session-excerpt source="s" title="t" turns="1" omitted="0">\n[user] q\n</nassaj-session-excerpt>'], typed);
const manifest = { version: 1, kind: 'text', imageCount: 0, fileCount: 0 };

/** The capability as the chokepoint mints it from `data.command`. */
const mint = (dataCommand: string) => createVendorReceiptInvocation(
  { command: dataCommand, options: { clientMsgId: CLIENT_MSG_ID, receiptPayload: manifest } }, USER, CLIENT_MSG_ID);

async function claudeBinding(dataCommand: string, providerCommand: string) {
  const binds: Array<{ payloadSha256: string }> = [];
  const prompt = createClaudeReceiptPrompt({
    capability: mint(dataCommand), command: providerCommand, content: providerCommand, userId: USER,
    sessionId: 'session-1', release: Promise.resolve(),
  }, (input) => { binds.push(input); return true; });
  for await (const _message of prompt.make()) { /* drain the single prompt */ }
  return binds;
}

test('Claude: claude_payload_sha256 binds to the delivered text only when both commands were replaced', async () => {
  const both = await claudeBinding(delivered, delivered);
  assert.equal(both.length, 1);
  assert.equal(both[0].payloadSha256, claudeTextPayloadHash(delivered));
  assert.notEqual(both[0].payloadSha256, claudeTextPayloadHash(typed));
  assert.deepEqual(await claudeBinding(typed, delivered), [], 'only the local command replaced: no binding');
  assert.deepEqual(await claudeBinding(delivered, typed), [], 'only data.command replaced: no binding');
});

test('Codex: the send-time proof hashes the delivered text, which is what the transcript row holds', () => {
  const sendProof = codexReceiptPayloadHash(delivered, []);
  assert.ok(sendProof);
  assert.equal(codexReceiptPayloadHash(delivered, []), sendProof, 'history re-hash of the delivered row matches');
  assert.notEqual(codexReceiptPayloadHash(typed, []), sendProof, 'the typed text alone would never match');
});

test('hosted vendors (deepseek, glm): the invocation reads only with the delivered command', () => {
  const capability = mint(delivered);
  assert.deepEqual(readVendorReceiptInvocation(capability, delivered, USER),
    { userId: USER, clientMsgId: CLIENT_MSG_ID, textOnly: true });
  assert.equal(readVendorReceiptInvocation(capability, typed, USER), undefined);
  assert.equal(readVendorReceiptInvocation(mint(typed), delivered, USER), undefined);
});
