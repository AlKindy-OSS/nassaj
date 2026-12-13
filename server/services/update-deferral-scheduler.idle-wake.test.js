/**
 * ADR-252 S5 (T-2193, option E): a job that the owner asked to activate when
 * idle (`auto_activate = 1`) and that is parked in awaiting_sessions is promoted
 * on session end / terminal close after the short configurable debounce
 * (default 3 s), not the ADR-156 30 s two-sample rule. The manual path keeps
 * 30 s. Real CAS repository, injected clock, counters and timers.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import {
    hashSourceUpdateIdempotencyKey,
    sourceUpdateJobsDb,
    sourceUpdateRequestFingerprint,
} from '@/modules/database/repositories/source-update-jobs.db.js';

import { createUpdateDeferralScheduler } from './update-deferral-scheduler.js';

const DEBOUNCE = 3_000;
const turns = async (count = 6) => { for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve)); };

async function withDb(run) {
    const previous = process.env.DATABASE_PATH;
    const dir = await mkdtemp(path.join(process.env.NASSAJ_TEST_TMP || tmpdir(), 'defer-wake-'));
    const databasePath = path.join(dir, 'auth.db');
    await writeFile(databasePath, '');
    closeConnection();
    process.env.DATABASE_PATH = databasePath;
    await initializeDatabase();
    const owner = getConnection().prepare(
        "INSERT INTO users(username, password_hash, role) VALUES ('wake-owner', 'x', 'owner')",
    ).run();
    try {
        await run(Number(owner.lastInsertRowid));
    } finally {
        closeConnection();
        if (previous === undefined) delete process.env.DATABASE_PATH;
        else process.env.DATABASE_PATH = previous;
        await rm(dir, { recursive: true, force: true });
    }
}

let seq = 0;
function park(ownerId, autoActivate, deadlineAt) {
    seq += 1;
    const strategy = 'git-checkout-v2';
    const version = '1.47.0.18';
    return sourceUpdateJobsDb.createDeferred({
        id: `wake-job-${seq}`, ownerId, expectedVersion: version, strategy, autoActivate,
        idempotencyKeyHash: hashSourceUpdateIdempotencyKey(`wake-${seq}`),
        requestFingerprint: sourceUpdateRequestFingerprint(ownerId, version, strategy, autoActivate, true),
        deferralDeadlineAt: deadlineAt,
    }, 'awaiting_sessions').job;
}

/** Fake clock + timers; `advance` fires each due timer at its own time. */
function rig(ownerId, { autoActivate = true, sessions = 1 } = {}) {
    const clock = { now: 1_000_000 };
    const pending = new Map();
    let sequence = 0;
    const state = { sessions, woken: 0 };
    const job = park(ownerId, autoActivate, clock.now + 3_600_000);
    const scheduler = createUpdateDeferralScheduler({
        jobs: sourceUpdateJobsDb,
        countGovernedActiveSessions: () => state.sessions,
        readGateSessionCount: async () => ({ count: 0, reason: null }),
        wakeWorker: () => { state.woken += 1; },
        now: () => clock.now,
        intervalMs: 24 * 60 * 60 * 1000,
        autoActivateIdleDebounceMs: DEBOUNCE,
        setTimer: (fn, ms) => { sequence += 1; pending.set(sequence, { at: clock.now + ms, fn }); return sequence; },
        clearTimer: (id) => { pending.delete(id); },
    });
    const advance = async (ms) => {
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
    };
    const stateOf = () => sourceUpdateJobsDb.getById(job.id).state;
    return { scheduler, state, advance, stateOf, pending };
}

test('S5: an auto-activate job is promoted right after the debounce once the last session ends', async () => {
    await withDb(async (ownerId) => {
        const { scheduler, state, advance, stateOf } = rig(ownerId);
        scheduler.start();
        await turns();
        assert.equal(stateOf(), 'awaiting_sessions');
        state.sessions = 0;
        assert.equal(scheduler.noteActivity('ended'), true);
        await advance(DEBOUNCE - 1);
        assert.equal(stateOf(), 'awaiting_sessions', 'not inside the debounce');
        await advance(1);
        assert.equal(stateOf(), 'accepted', 'promoted at the end of the debounce');
        assert.equal(state.woken, 1);
        scheduler.stop();
    });
});

test('S5: a session ends and a new turn starts inside the debounce → no promotion', async () => {
    await withDb(async (ownerId) => {
        const { scheduler, state, advance, stateOf } = rig(ownerId);
        scheduler.start();
        await turns();
        state.sessions = 0;
        scheduler.noteActivity('ended');
        await advance(1_000);
        state.sessions = 1;
        scheduler.noteActivity('started');
        await advance(10_000);
        assert.equal(stateOf(), 'awaiting_sessions');
        scheduler.stop();
    });
});

test('S5: a turn that starts and ends inside the debounce restarts it from its end', async () => {
    await withDb(async (ownerId) => {
        const { scheduler, state, advance, stateOf } = rig(ownerId);
        scheduler.start();
        await turns();
        state.sessions = 0;
        scheduler.noteActivity('ended');
        await advance(1_000);
        scheduler.noteActivity('started'); // a side query the session counter does not see
        await advance(1_000);
        scheduler.noteActivity('ended');
        await advance(DEBOUNCE - 1);
        assert.equal(stateOf(), 'awaiting_sessions', 'idle for less than a whole debounce');
        await advance(1);
        assert.equal(stateOf(), 'accepted');
        scheduler.stop();
    });
});

test('S5: the manual path keeps the 30 s two-sample rule', async () => {
    await withDb(async (ownerId) => {
        const { scheduler, state, advance, stateOf } = rig(ownerId, { autoActivate: false });
        scheduler.start();
        await turns();
        state.sessions = 0;
        scheduler.noteActivity('ended');
        await advance(DEBOUNCE + 10_000);
        await scheduler.tick();
        assert.equal(stateOf(), 'awaiting_sessions', 'no 3 s promotion for a manual job');
        await advance(30_000);
        await scheduler.tick();
        assert.equal(stateOf(), 'accepted', 'the 30 s rule still promotes it');
        scheduler.stop();
    });
});

test('S5: a missed event is still caught by the poll, after the short debounce', async () => {
    await withDb(async (ownerId) => {
        const { scheduler, state, advance, stateOf } = rig(ownerId);
        state.sessions = 0; // no event arrives
        await scheduler.tick();
        assert.equal(stateOf(), 'awaiting_sessions', 'first sample only stamps');
        await advance(DEBOUNCE);
        await scheduler.tick();
        assert.equal(stateOf(), 'accepted');
    });
});

test('S5: events before start() do nothing', async () => {
    await withDb(async (ownerId) => {
        const { scheduler, state, pending } = rig(ownerId);
        state.sessions = 0;
        assert.equal(scheduler.noteActivity('ended'), false);
        assert.equal(pending.size, 0);
    });
});
