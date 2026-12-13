/**
 * ADR-252 S5 (T-2193, option E): the auto-activate path wakes on session end,
 * terminal close and hold lapse, after a short configurable debounce, instead of
 * waiting for the 30 s poll. A fake clock and fake timers drive every case; the
 * poll stays as the fallback and every existing gate still runs at the attempt.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    AUTO_ACTIVATE_IDLE_DEBOUNCE_MS, CONTENTION_BACKOFF_BASE_MS, contentionBackoffMs, createUpdateAutoActivator,
    resolveAutoActivateIdleDebounceMs,
} from './update-auto-activator.js';

const QUEUED_AT = Date.UTC(2026, 8, 12, 10, 0, 0);
const job = { id: 'job-1', owner_id: 1, state: 'restart_queued', auto_activate: 1, updated_at: '2026-09-12 10:00:00' };
const receipts = [{ phase: 'restart_queued', kind: 'done', created_at: '2026-09-12 10:00:00' }];
const turns = async (count = 6) => { for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve)); };

/** Timers on the fake clock; `advance` fires each due timer at its own time. */
function fakeTimers(clock) {
    const pending = new Map();
    let sequence = 0;
    return {
        setTimer(fn, ms) { sequence += 1; pending.set(sequence, { at: clock.now + ms, fn }); return sequence; },
        clearTimer(id) { pending.delete(id); },
        pendingCount: () => pending.size,
        async advance(ms) {
            const end = clock.now + ms;
            for (;;) {
                const due = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                pending.delete(due[0]);
                clock.now = due[1].at;
                due[1].fn();
                await turns();
            }
            clock.now = end;
            await turns();
        },
    };
}

function harness({ sessions = 1, terminals = null, reply = { status: 200, body: { status: 'restarting' } },
    scheduledDueSoon = null, scheduledCapMs, idleDebounceMs, intervalMs = 24 * 60 * 60 * 1000 } = {}) {
    const clock = { now: QUEUED_AT + 1_000 };
    const timers = fakeTimers(clock);
    const state = { sessions, terminals, reply, ticks: 0, executed: [] };
    const activator = createUpdateAutoActivator({
        jobs: { listAutoActivatable: () => { state.ticks += 1; return [job]; }, listReceipts: () => receipts },
        listQueuedRestarts: () => [{ id: 7, sourceUpdateJobId: 'job-1', status: 'pending' }],
        countSessions: () => state.sessions,
        openTerminals: () => state.terminals,
        executeAsOwner: async (input) => { state.executed.push({ ...input, at: clock.now }); return state.reply; },
        getUser: () => ({ id: 1, role: 'owner' }),
        now: () => clock.now,
        scheduledDueSoon,
        ...(scheduledCapMs === undefined ? {} : { scheduledCapMs }),
        ...(idleDebounceMs === undefined ? {} : { idleDebounceMs }),
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
        intervalMs,
    });
    return { activator, clock, timers, state };
}

/** Start the activator on a busy node: the boot tick waits on the live session. */
async function startBusy(options) {
    const h = harness(options);
    h.activator.start();
    await turns();
    assert.equal(h.state.executed.length, 0, 'nothing runs while the session is live');
    return h;
}

test('S5: the default debounce is 3 s, configurable within 3–5 s', () => {
    assert.equal(AUTO_ACTIVATE_IDLE_DEBOUNCE_MS, 3_000);
    assert.equal(resolveAutoActivateIdleDebounceMs({}), 3_000);
    assert.equal(resolveAutoActivateIdleDebounceMs({ NASSAJ_UPDATE_IDLE_DEBOUNCE_MS: '4500' }), 4_500);
    assert.equal(resolveAutoActivateIdleDebounceMs({ NASSAJ_UPDATE_IDLE_DEBOUNCE_MS: '5000' }), 5_000);
    for (const raw of ['2999', '5001', '0', '-3000', '3e3', 'x', '']) {
        assert.equal(resolveAutoActivateIdleDebounceMs({ NASSAJ_UPDATE_IDLE_DEBOUNCE_MS: raw }), 3_000, raw);
    }
});

test('S5: an attempt fires right after the debounce once the last session ends, with T0 recorded', async () => {
    const { activator, clock, timers, state } = await startBusy();
    state.sessions = 0;
    const endedAt = clock.now;
    assert.equal(activator.noteActivity('ended'), true);
    await timers.advance(AUTO_ACTIVATE_IDLE_DEBOUNCE_MS - 1);
    assert.equal(state.executed.length, 0, 'no attempt inside the debounce');
    await timers.advance(1);
    assert.equal(state.executed.length, 1, 'the attempt follows the debounce');
    const [attempt] = state.executed;
    assert.ok(attempt.at - (endedAt + AUTO_ACTIVATE_IDLE_DEBOUNCE_MS) <= 1_000, 'within about 1 s of the debounce');
    assert.equal(attempt.idleAtMs, endedAt + AUTO_ACTIVATE_IDLE_DEBOUNCE_MS, 'T0 is the end of the debounce');
    activator.stop();
});

test('S5: a configured 5 s debounce holds the attempt for 5 s', async () => {
    const { activator, timers, state } = await startBusy({ idleDebounceMs: 5_000 });
    state.sessions = 0;
    activator.noteActivity('ended');
    await timers.advance(4_999);
    assert.equal(state.executed.length, 0);
    await timers.advance(1);
    assert.equal(state.executed.length, 1);
    activator.stop();
});

test('S5: no attempt while any session or terminal is live', async () => {
    const { activator, timers, state } = await startBusy({ sessions: 2 });
    state.sessions = 1; // one of two sessions ended
    activator.noteActivity('ended');
    await timers.advance(10_000);
    assert.equal(state.executed.length, 0);
    assert.equal(activator.statusFor('job-1').state, 'waiting_sessions');
    state.sessions = 0;
    state.terminals = { count: 1, attached: 1, detached: 0, usernames: ['a'] };
    activator.noteActivity('ended');
    await timers.advance(10_000);
    assert.equal(state.executed.length, 0, 'an open terminal still holds the attempt');
    assert.equal(activator.statusFor('job-1').state, 'waiting_terminals');
    state.terminals = null; // the terminal closed
    activator.noteActivity('ended');
    await timers.advance(AUTO_ACTIVATE_IDLE_DEBOUNCE_MS);
    assert.equal(state.executed.length, 1);
    activator.stop();
});

test('S5: a session ends and a new turn starts inside the debounce → no attempt', async () => {
    const { activator, timers, state } = await startBusy();
    state.sessions = 0;
    activator.noteActivity('ended');
    await timers.advance(1_000);
    state.sessions = 1;
    const ticks = state.ticks;
    assert.equal(activator.noteActivity('started'), true);
    await timers.advance(10_000);
    assert.equal(state.executed.length, 0);
    assert.equal(state.ticks, ticks, 'the debounced check was cancelled, not just refused');
    activator.stop();
});

test('S5: a turn that starts and ends inside the debounce restarts it from its end', async () => {
    const { activator, timers, state } = await startBusy();
    state.sessions = 0;
    activator.noteActivity('ended');
    await timers.advance(1_000);
    activator.noteActivity('started');
    await timers.advance(1_000);
    activator.noteActivity('ended');
    await timers.advance(AUTO_ACTIVATE_IDLE_DEBOUNCE_MS - 1);
    assert.equal(state.executed.length, 0, 'the node was not idle for a whole debounce yet');
    await timers.advance(1);
    assert.equal(state.executed.length, 1);
    activator.stop();
});

test('S5: the contention backoff is unchanged by idle wakes', async () => {
    assert.equal(CONTENTION_BACKOFF_BASE_MS, 30_000);
    assert.equal(contentionBackoffMs(1), 30_000);
    const { activator, timers, state } = await startBusy({
        reply: { status: 200, body: { status: 'deferred', reasonCode: 'update_lock_contended' } },
    });
    state.sessions = 0;
    activator.noteActivity('ended');
    await timers.advance(AUTO_ACTIVATE_IDLE_DEBOUNCE_MS);
    assert.equal(state.executed.length, 1, 'first attempt contended');
    const retryAt = activator.statusFor('job-1').retryAt;
    assert.equal(retryAt - state.executed[0].at, 30_000);
    activator.noteActivity('ended');
    await timers.advance(AUTO_ACTIVATE_IDLE_DEBOUNCE_MS);
    assert.equal(state.executed.length, 1, 'an idle wake inside the backoff window does not attempt');
    await timers.advance(30_000);
    activator.noteActivity('ended');
    await timers.advance(AUTO_ACTIVATE_IDLE_DEBOUNCE_MS);
    assert.equal(state.executed.length, 2, 'after the window the next wake attempts');
    assert.equal(activator.statusFor('job-1').retryAt - state.executed[1].at, 60_000, 'the backoff still doubles');
    activator.stop();
});

test('S5: a missed event is still caught by the fallback poll', async () => {
    const { activator, state } = await startBusy({ intervalMs: 20 });
    state.sessions = 0; // the session ended but no event arrived
    await new Promise((resolve) => setTimeout(resolve, 120));
    await turns();
    assert.ok(state.executed.length >= 1, 'the poll attempted');
    assert.equal('idleAtMs' in state.executed[0], false, 'a poll attempt has no debounced T0');
    activator.stop();
});

test('S5: the poll does not jump a pending debounce', async () => {
    const { activator, state } = await startBusy({ intervalMs: 20 });
    state.sessions = 0;
    activator.noteActivity('ended'); // the fake debounce timer never fires in this test
    await new Promise((resolve) => setTimeout(resolve, 120));
    await turns();
    assert.equal(state.executed.length, 0, 'the debounce owns the next attempt');
    activator.stop();
});

test('S5: a lapsing scheduled-message hold wakes the activator without waiting for the poll', async () => {
    const { activator, timers, state } = await startBusy({
        sessions: 0, scheduledDueSoon: () => ({ count: 1, earliestAt: null }), scheduledCapMs: 10_000,
    });
    assert.equal(activator.statusFor('job-1').state, 'waiting_scheduled');
    await timers.advance(10_000 + AUTO_ACTIVATE_IDLE_DEBOUNCE_MS);
    assert.equal(state.executed.length, 1, 'the capped hold lapsed and the attempt followed the debounce');
    activator.stop();
});

test('S5: events before start() or after stop() do nothing', async () => {
    const { activator, timers, state } = harness({ sessions: 0 });
    assert.equal(activator.noteActivity('ended'), false);
    await timers.advance(10_000);
    assert.equal(state.ticks, 0);
    activator.start();
    await turns();
    activator.stop();
    assert.equal(activator.noteActivity('ended'), false);
    assert.equal(timers.pendingCount(), 0, 'stop clears pending timers');
});

test('S6: the job endpoint can read T0 of the attempt in flight, for the dialog clock', async () => {
    const { activator, clock, timers, state } = await startBusy();
    assert.equal(activator.activationIdleAtFor('job-1'), null, 'no attempt yet, no T0');
    state.sessions = 0;
    const endedAt = clock.now;
    activator.noteActivity('ended');
    await timers.advance(AUTO_ACTIVATE_IDLE_DEBOUNCE_MS);
    assert.equal(state.executed.length, 1);
    assert.equal(activator.activationIdleAtFor('job-1'), endedAt + AUTO_ACTIVATE_IDLE_DEBOUNCE_MS);
    assert.equal(activator.activationIdleAtFor('job-2'), null, 'another job has no T0');
    activator.stop();
});

test('S6: a poll attempt reports no T0 for the dialog clock', async () => {
    const { activator, state } = await startBusy({ intervalMs: 20 });
    state.sessions = 0;
    await new Promise((resolve) => setTimeout(resolve, 120));
    await turns();
    assert.ok(state.executed.length >= 1, 'the poll attempted');
    assert.equal(activator.activationIdleAtFor('job-1'), null);
    activator.stop();
});
