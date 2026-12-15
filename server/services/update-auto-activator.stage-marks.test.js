/**
 * ADR-257 S0 (T-2215): the auto-activator hands its stage marks to the
 * executor with T0 (first tick, first waiting verdict, end of the wait), and
 * logs one bounded line per verdict change. Fake clock and timers throughout.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createStepTimer } from '../utils/update-step-timing.js';

import { AUTO_ACTIVATE_IDLE_DEBOUNCE_MS, createUpdateAutoActivator } from './update-auto-activator.js';

const QUEUED_AT = Date.UTC(2026, 11, 14, 20, 59, 0);
const job = { id: 'job-1', owner_id: 1, state: 'restart_queued', auto_activate: 1, updated_at: '2026-12-14 20:59:00' };
const receipts = [{ phase: 'restart_queued', kind: 'done', created_at: '2026-12-14 20:59:00' }];
const turns = async (count = 6) => { for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve)); };
const RESTARTING = { status: 200, body: { status: 'restarting' } };
const DEFERRED = { status: 200, body: { status: 'deferred', reasonCode: 'live_sessions', sessionCount: 1 } };

function harness({ sessions = 0, replies = [RESTARTING] } = {}) {
    const clock = { now: QUEUED_AT + 1_000 };
    const pending = new Map();
    let sequence = 0;
    const state = { sessions, executed: [], records: [] };
    const activator = createUpdateAutoActivator({
        jobs: { listAutoActivatable: () => [job], listReceipts: () => receipts },
        listQueuedRestarts: () => [{ id: 7, sourceUpdateJobId: 'job-1', status: 'pending' }],
        countSessions: () => state.sessions,
        executeAsOwner: async (input) => {
            state.executed.push({ ...input, at: clock.now });
            return replies[Math.min(state.executed.length - 1, replies.length - 1)];
        },
        getUser: () => ({ id: 1, role: 'owner' }),
        now: () => clock.now,
        stepTimer: createStepTimer('auto-activate', { log: (record) => state.records.push(record), now: () => clock.now }),
        setTimer(fn, ms) { sequence += 1; pending.set(sequence, { at: clock.now + ms, fn }); return sequence; },
        clearTimer(id) { pending.delete(id); },
        intervalMs: 24 * 60 * 60 * 1000,
    });
    const advance = async (ms) => {
        const end = clock.now + ms;
        for (const [id, timer] of [...pending.entries()].sort((a, b) => a[1].at - b[1].at)) {
            if (timer.at > end) continue;
            pending.delete(id);
            clock.now = timer.at;
            timer.fn();
            await turns();
        }
        clock.now = end;
        await turns();
    };
    const verdicts = () => state.records.filter((record) => record.event === 'note' && record.step === 'verdict');
    return { activator, clock, state, advance, verdicts };
}

test('an idle node: the first tick attempts and is the only mark', async () => {
    const { activator, clock, state } = harness();
    const firstTick = clock.now;
    activator.start();
    await turns();
    assert.equal(state.executed.length, 1);
    assert.deepEqual(state.executed[0].stageMarks, { activatorFirstTickAtMs: firstTick });
    assert.equal(Object.hasOwn(state.executed[0], 'idleAtMs'), false);
    activator.stop();
});

test('a busy node: first tick, first waiting verdict and the end of the wait reach the executor with T0', async () => {
    const { activator, clock, state, advance } = harness({ sessions: 1 });
    const firstTick = clock.now;
    activator.start();
    await turns();
    await advance(5_000);
    state.sessions = 0;
    const endedAt = clock.now;
    activator.noteActivity('ended');
    await advance(AUTO_ACTIVATE_IDLE_DEBOUNCE_MS);
    assert.equal(state.executed.length, 1);
    const t0 = endedAt + AUTO_ACTIVATE_IDLE_DEBOUNCE_MS;
    assert.equal(state.executed[0].idleAtMs, t0);
    assert.deepEqual(state.executed[0].stageMarks,
        { activatorFirstTickAtMs: firstTick, idleWaitStartedAtMs: firstTick, idleWaitEndedAtMs: t0 });
    activator.stop();
});

test('a gate deferral starts the wait; a later poll attempt without a debounce ends it', async () => {
    const { activator, clock, state } = harness({ replies: [DEFERRED, RESTARTING] });
    const firstTick = clock.now;
    activator.start();
    await turns();
    assert.equal(state.executed.length, 1);
    clock.now += 30_000;
    await activator.tick();
    assert.equal(state.executed.length, 2);
    assert.deepEqual(state.executed[1].stageMarks,
        { activatorFirstTickAtMs: firstTick, idleWaitStartedAtMs: firstTick, idleWaitEndedAtMs: firstTick + 30_000 });
    activator.stop();
});

test('one bounded verdict line per verdict change, none for a repeated verdict', async () => {
    const { activator, state, advance, verdicts } = harness({ sessions: 2 });
    activator.start();
    await turns();
    await activator.tick();
    await activator.tick();
    assert.equal(verdicts().length, 1, 'three identical waiting verdicts log once');
    assert.deepEqual({ ...verdicts()[0], at: undefined }, { component: 'update-timing', scope: 'auto-activate',
        step: 'verdict', event: 'note', at: undefined, state: 'waiting_sessions', code: 'live_sessions', liveSessions: 2 });
    state.sessions = 0;
    activator.noteActivity('ended');
    await advance(AUTO_ACTIVATE_IDLE_DEBOUNCE_MS);
    assert.deepEqual(verdicts().map((line) => line.state), ['waiting_sessions', 'restarting']);
    activator.stop();
});
