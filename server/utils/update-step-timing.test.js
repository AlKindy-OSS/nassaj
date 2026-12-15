import assert from 'node:assert/strict';
import test from 'node:test';

import { createStepTimer } from './update-step-timing.js';

function harness() {
    const records = [];
    const steps = [];
    let clock = 1_000;
    const timer = createStepTimer('update-activation', {
        log: (record) => records.push(record),
        now: () => clock,
        onStep: (name) => steps.push(name),
    });
    return { timer, records, steps, advance: (ms) => { clock += ms; } };
}

test('a synchronous step logs start and end with its duration and returns its value', () => {
    const { timer, records, steps, advance } = harness();
    const value = timer.step('validate_candidate', () => { advance(250); return 42; });
    assert.equal(value, 42);
    assert.deepEqual(steps, ['validate_candidate']);
    assert.deepEqual(records.map((r) => [r.component, r.scope, r.step, r.event]), [
        ['update-timing', 'update-activation', 'validate_candidate', 'start'],
        ['update-timing', 'update-activation', 'validate_candidate', 'end'],
    ]);
    assert.equal(records[1].durationMs, 250);
    assert.equal(records[1].ok, true);
    assert.match(records[0].at, /^\d{4}-\d{2}-\d{2}T/);
});

test('an asynchronous step is timed until it settles', async () => {
    const { timer, records, advance } = harness();
    const value = await timer.step('db_snapshot', async () => { await Promise.resolve(); advance(3_000); return 'ok'; });
    assert.equal(value, 'ok');
    assert.equal(records.at(-1).durationMs, 3_000);
});

test('a failing step logs a bounded error code only and rethrows the same error', async () => {
    const { timer, records, advance } = harness();
    const secret = new Error('/var/example/private/path leaked');
    await assert.rejects(timer.step('gate', async () => { advance(5); throw secret; }), (error) => error === secret);
    assert.equal(records.at(-1).ok, false);
    assert.equal(records.at(-1).error, 'error');
    assert.equal(JSON.stringify(records).includes('/var/example'), false);
    const coded = Object.assign(new Error('x'), { code: 'update_lock_contended' });
    assert.throws(() => timer.step('begin_update', () => { throw coded; }), (error) => error === coded);
    assert.equal(records.at(-1).error, 'update_lock_contended');
    assert.throws(() => timer.step('exchange', () => { throw new Error('source_update_activation_job_fenced'); }));
    assert.equal(records.at(-1).error, 'source_update_activation_job_fenced');
});

test('a step name outside the bounded vocabulary is refused', () => {
    const { timer } = harness();
    assert.throws(() => timer.step('/etc/passwd', () => 1), /update_step_name_invalid/);
});

test('a throwing logger or progress hook never changes the step outcome', () => {
    const timer = createStepTimer('boot', {
        log: () => { throw new Error('disk full'); },
        onStep: () => { throw new Error('marker failed'); },
    });
    assert.equal(timer.step('listen', () => 'served'), 'served');
});

test('ADR-257 S0: a note is one bounded line; unbounded values never reach the log', () => {
    const { timer, records } = harness();
    timer.note('verdict', { state: 'waiting_sessions', code: 'live_sessions', liveSessions: 2, terminal: true,
        reason: '/srv/private/secret path', nested: { a: 1 }, huge: 2 ** 60 });
    assert.equal(records.length, 1);
    const { at, ...rest } = records[0];
    assert.match(at, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(rest, { component: 'update-timing', scope: 'update-activation', step: 'verdict', event: 'note',
        state: 'waiting_sessions', code: 'live_sessions', liveSessions: 2, terminal: true });
    assert.throws(() => timer.note('Bad Name', {}), /update_step_name_invalid/);
    const quiet = createStepTimer('boot', { log: () => { throw new Error('disk full'); } });
    assert.doesNotThrow(() => quiet.note('verdict', { state: 'restarting' }));
});
