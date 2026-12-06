import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const FORBIDDEN = ['ChatIncomingMessage', 'WebSocketWriter', 'message_coordination_ingress', 'turn-supervisor', 'providers/', 'transcript'];
/**
 * ADR-239 §5 (declared exception): main-chat mention notifications reference
 * the started turn's ingress row, so these two files may depend on
 * message_coordination_ingress (through the database layer). Every other ban
 * holds for them, and every ban holds for every other file of the team chat.
 */
const INGRESS_EXCEPTION = new Set(['chat-mentions.ts', 'notifications.ts']);

test('ADR-187 internal chat has no model, transcript, or shared websocket dependency', () => {
  const root = path.dirname(new URL(import.meta.url).pathname);
  for (const name of fs.readdirSync(root).filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'))) {
    const source = fs.readFileSync(path.join(root, name), 'utf8');
    for (const forbidden of FORBIDDEN) {
      if (forbidden === 'message_coordination_ingress' && INGRESS_EXCEPTION.has(name)) continue;
      assert.equal(source.includes(forbidden), false, `forbidden dependency in ${name}: ${forbidden}`);
    }
  }
});

test('ADR-239: the ingress exception stays limited to the two mention files that need it', () => {
  const root = path.dirname(new URL(import.meta.url).pathname);
  const users = fs.readdirSync(root).filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'))
    .filter(name => /CHAT_MENTION_INGRESS_SQL|chatMentionIngressDb/.test(fs.readFileSync(path.join(root, name), 'utf8')));
  assert.deepEqual(users.sort(), [...INGRESS_EXCEPTION].sort());
});
