/**
 * ADR-252 S6 (T-2193, review ref M1). The job snapshot tells the dialog to poll
 * again in about 1 s while the update is actually moving, so "done" shows
 * within about a second instead of after the client's 10 s backoff. A job that
 * is parked (awaiting sessions, waiting for the owner) or finished carries no
 * hint, so the client keeps its own backoff. The snapshot also carries T0, the
 * activator's idle mark, so the elapsed time counts from idle, not the click.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
    UPDATE_JOB_ACTIVE_RETRY_AFTER_MS, deriveUpdateJobActivationIdleAt, deriveUpdateJobPollHint,
} from './update-job-snapshot.js';

const auto = (state, extra = {}) => ({ state, code: null, liveSessions: null, ...extra });

test('S6: the active retry hint is about 1 s', () => {
    assert.equal(UPDATE_JOB_ACTIVE_RETRY_AFTER_MS, 1_000);
});

test('S6: retryAfterMs is present while the job is moving', () => {
    for (const state of ['accepted', 'resolving', 'resolved', 'staging', 'candidate_sealed',
        'activating', 'runtime_verifying', 'rollback_pending']) {
        assert.deepEqual(deriveUpdateJobPollHint({ state, auto_activate: 0 }, null), { retryAfterMs: 1_000 }, state);
    }
});

test('S6: a restart_queued job the activator will run by itself polls fast', () => {
    for (const status of [null, auto('waiting_sessions', { liveSessions: 2 }), auto('waiting_terminals'),
        auto('waiting_scheduled'), auto('waiting_row'), auto('restarting'), auto('refused')]) {
        assert.deepEqual(
            deriveUpdateJobPollHint({ state: 'restart_queued', auto_activate: 1 }, status),
            { retryAfterMs: 1_000 },
            status?.state ?? 'no status yet',
        );
    }
});

test('S6: no hint when the job is terminal, parked, or waits for a person', () => {
    for (const state of ['activated', 'failed', 'rolled_back', 'superseded', 'cancelled',
        'manual_recovery_required', 'awaiting_sessions']) {
        assert.deepEqual(deriveUpdateJobPollHint({ state, auto_activate: 1 }, null), {}, state);
    }
    assert.deepEqual(deriveUpdateJobPollHint({ state: 'restart_queued', auto_activate: 0 }, null), {},
        'the owner must confirm: nothing happens by itself');
    assert.deepEqual(deriveUpdateJobPollHint({ state: 'restart_queued', auto_activate: 1 }, auto('expired')), {});
    assert.deepEqual(
        deriveUpdateJobPollHint({ state: 'restart_queued', auto_activate: 1 }, auto('refused', { terminal: true })),
        {},
        'a terminal refusal needs the owner again',
    );
    assert.deepEqual(deriveUpdateJobPollHint(null, null), {});
});

test('S6: activationIdleAtMs is reported only for an activation in flight', () => {
    const t0 = Date.UTC(2026, 11, 12, 9, 0, 0);
    for (const state of ['restart_queued', 'activating', 'runtime_verifying']) {
        assert.equal(deriveUpdateJobActivationIdleAt({ state }, t0), t0, state);
    }
    for (const state of ['staging', 'awaiting_sessions', 'activated', 'failed']) {
        assert.equal(deriveUpdateJobActivationIdleAt({ state }, t0), null, state);
    }
    for (const bad of [null, undefined, -1, 1.5, Number.NaN, '1700000000000']) {
        assert.equal(deriveUpdateJobActivationIdleAt({ state: 'activating' }, bad), null, String(bad));
    }
});
