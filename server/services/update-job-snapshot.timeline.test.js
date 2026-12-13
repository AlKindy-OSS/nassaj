/**
 * Stage timers (update dialog): the job snapshot carries the server's own
 * timestamps — creation, completion, and when each state was entered — as
 * epoch ms. Nothing is estimated; an unreadable value is null.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { deriveUpdateJobTimeline, sqliteUtcToMs } from './update-job-snapshot.js';

test('sqliteUtcToMs reads CURRENT_TIMESTAMP text as UTC', () => {
    assert.equal(sqliteUtcToMs('2026-12-12 13:17:56'), Date.UTC(2026, 11, 12, 13, 17, 56));
    assert.equal(sqliteUtcToMs('2026-12-12T13:17:56.000Z'), Date.UTC(2026, 11, 12, 13, 17, 56));
    assert.equal(sqliteUtcToMs(null), null);
    assert.equal(sqliteUtcToMs('not a date'), null);
});

test('deriveUpdateJobTimeline maps the row and the state log', () => {
    const job = { id: 'j1', created_at: '2026-12-12 13:17:56', completed_at: '2026-12-13 20:18:51' };
    const db = { listStateLog: (id) => (id === 'j1'
        ? [{ state: 'accepted', enteredAtMs: 10 }, { state: 'resolving', enteredAtMs: 20 }] : []) };
    assert.deepEqual(deriveUpdateJobTimeline(job, db, 1_234), {
        serverNowMs: 1_234,
        createdAtMs: Date.UTC(2026, 11, 12, 13, 17, 56),
        completedAtMs: Date.UTC(2026, 11, 13, 20, 18, 51),
        stageTimeline: [{ state: 'accepted', enteredAtMs: 10 }, { state: 'resolving', enteredAtMs: 20 }],
    });
});

test('a job before the state log, or a failing read, has no timeline', () => {
    const job = { id: 'j2', created_at: '2026-12-12 13:17:56', completed_at: null };
    assert.equal(deriveUpdateJobTimeline(job, { listStateLog: () => [] }).stageTimeline, null);
    const broken = { listStateLog: () => { throw new Error('no such table'); } };
    assert.deepEqual(deriveUpdateJobTimeline(job, broken, 5), {
        serverNowMs: 5, createdAtMs: Date.UTC(2026, 11, 12, 13, 17, 56), completedAtMs: null, stageTimeline: null,
    });
});
