/**
 * ADR-239 §4 (M2): `messageCoordinationDb.markStarted` has exactly one caller,
 * the started-turn acceptor, so the claimed → started transition (and with it
 * the mention resolution) cannot be bypassed by a new provider path.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const serverRoot = fileURLToPath(new URL('../..', import.meta.url));
const ACCEPTOR = 'modules/database/repositories/started-turn.db.ts';

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules') return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.(ts|js|mjs)$/.test(entry.name) && !entry.name.includes('.test.') ? [full] : [];
  });
}

test('markStarted and transitionStarted are called only by the started-turn acceptor', () => {
  const all = sources(serverRoot);
  const direct = all.filter(file => /messageCoordinationDb\??\.(markStarted|transitionStarted)\b/
    .test(readFileSync(file, 'utf8'))).map(file => path.relative(serverRoot, file));
  assert.deepEqual(direct, [ACCEPTOR], 'no direct call on messageCoordinationDb (the acceptor types its store)');
  const store = all.filter(file => /\bstore\??\.(markStarted|transitionStarted)\b/.test(readFileSync(file, 'utf8')))
    .map(file => path.relative(serverRoot, file));
  assert.deepEqual(store, [ACCEPTOR]);
});

test('both provider activity sites go through the acceptor', () => {
  for (const file of ['claude-sdk.js', 'modules/websocket/services/chat-websocket.service.ts']) {
    assert.match(readFileSync(path.join(serverRoot, file), 'utf8'), /createStartedTurnAcceptor\(/, file);
  }
});
