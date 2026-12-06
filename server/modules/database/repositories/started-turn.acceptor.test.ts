/** ADR-239 §4 acceptor with an injected store (no database): fallback and its log line (qa T-1). */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createStartedTurnAcceptor } from './started-turn.db.js';

const input = { clientMsgId: 'c1', userId: 7, provider: 'codex', sessionId: 's1' };

test('T-1: a throwing transition falls back to markStarted once and logs one content-free line', () => {
  const started: unknown[] = [];
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    const acceptor = createStartedTurnAcceptor({
      markStarted: (row) => { started.push(row); return true; },
      transitionStarted: () => { throw Object.assign(new Error('no such column: mention_origin @sara secret'), { code: 'SQLITE_ERROR' }); },
    });
    assert.equal(acceptor.accept(input), true);
    assert.equal(acceptor.accept(input), true);
  } finally { console.error = original; }
  assert.equal(started.length, 2, 'every frame still records activity');
  assert.equal(errors.length, 1, 'one line per turn, not per frame');
  assert.equal(errors[0][0], 'started_turn_transition_failed');
  assert.deepEqual(errors[0][1], { provider: 'codex', error: 'SQLITE_ERROR' });
  assert.ok(!JSON.stringify(errors).includes('sara'), 'no message text, ids or user data');
});

test('a store without transitionStarted keeps the legacy markStarted path', () => {
  let calls = 0;
  const acceptor = createStartedTurnAcceptor({ markStarted: () => { calls += 1; return true; } });
  assert.equal(acceptor.accept(input), true);
  assert.equal(calls, 1);
});
