/**
 * ADR-257 §6 (S2′): the post-listen queue. Nothing runs before `start()` and
 * its delay (listen and activation come first), tasks run one per loop turn in
 * order, each timed under `server-post-listen`, and a failing task never stops
 * the queue. The structural tests pin what server/index.js may defer.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';

import { createPostListenTasks, POST_LISTEN_DELAY_MS } from './post-listen-tasks.js';

/** A manual clock: `schedule` parks the delayed start, `yieldTurn` queues loop turns. */
function manualLoop() {
    const delayed = [];
    const turns = [];
    return {
        delayed, turns,
        schedule: (fn, ms) => delayed.push({ fn, ms }),
        yieldTurn: (fn) => turns.push(fn),
        async drain() {
            while (turns.length) { turns.shift()(); await new Promise((resolve) => setImmediate(resolve)); }
        },
    };
}

function recordingTimer() {
    const records = [];
    return {
        records,
        step: (name, fn) => {
            records.push(`${name}:start`);
            try {
                const value = fn();
                if (typeof value?.then === 'function') {
                    return value.then((result) => { records.push(`${name}:ok`); return result; },
                        (error) => { records.push(`${name}:error`); throw error; });
                }
                records.push(`${name}:ok`);
                return value;
            } catch (error) { records.push(`${name}:error`); throw error; }
        },
    };
}

test('nothing runs before start() and its delay; then tasks run in order, one per loop turn', async () => {
    const loop = manualLoop();
    const timer = recordingTimer();
    const ran = [];
    const queue = createPostListenTasks({ timer, schedule: loop.schedule, yieldTurn: loop.yieldTurn });
    queue.add('first_task', () => { ran.push('first'); });
    queue.add('second_task', async () => { ran.push('second'); });
    await loop.drain();
    assert.deepEqual(ran, [], 'added before listen: nothing runs');
    queue.start();
    queue.start();
    assert.equal(loop.delayed.length, 1, 'start schedules once');
    assert.equal(loop.delayed[0].ms, POST_LISTEN_DELAY_MS);
    assert.equal(POST_LISTEN_DELAY_MS, 3_000);
    await loop.drain();
    assert.deepEqual(ran, [], 'started but the delay has not elapsed');
    loop.delayed[0].fn();
    assert.equal(loop.turns.length, 1, 'the first task waits for its own loop turn');
    await loop.drain();
    assert.deepEqual(ran, ['first', 'second']);
    assert.deepEqual(timer.records, ['first_task:start', 'first_task:ok', 'second_task:start', 'second_task:ok']);
});

test('a throwing or rejecting task does not stop the queue', async () => {
    const loop = manualLoop();
    const timer = recordingTimer();
    const ran = [];
    const queue = createPostListenTasks({ timer, schedule: loop.schedule, yieldTurn: loop.yieldTurn });
    queue.add('throws_task', () => { throw new Error('boom'); });
    queue.add('rejects_task', async () => { throw new Error('later'); });
    queue.add('last_task', () => { ran.push('last'); });
    queue.start();
    loop.delayed[0].fn();
    await loop.drain();
    assert.deepEqual(ran, ['last']);
    assert.deepEqual(timer.records.filter((record) => record.endsWith(':error')), ['throws_task:error', 'rejects_task:error']);
});

test('a task added after the queue drained still runs on a later turn', async () => {
    const loop = manualLoop();
    const ran = [];
    const queue = createPostListenTasks({ timer: recordingTimer(), schedule: loop.schedule, yieldTurn: loop.yieldTurn });
    queue.start();
    loop.delayed[0].fn();
    await loop.drain();
    queue.add('late_task', () => { ran.push('late'); });
    await loop.drain();
    assert.deepEqual(ran, ['late']);
});

test('the default timer logs under scope server-post-listen; the default delay does not hold the process', () => {
    const moduleUrl = new URL('./post-listen-tasks.js', import.meta.url).href;
    const source = `const { createPostListenTasks } = await import(${JSON.stringify(moduleUrl)});
const idle = createPostListenTasks(); idle.add('never_task', () => {}); idle.start();
const queue = createPostListenTasks({ delayMs: 0 }); queue.add('probe_task', () => {}); queue.start();
setTimeout(() => {}, 200); // the only referenced handle: exits long before the idle queue's 3 s`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', timeout: 2_000 });
    assert.equal(child.status, 0, child.stderr);
    const lines = child.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((line) => `${line.scope}:${line.step}:${line.event}`),
        ['server-post-listen:probe_task:start', 'server-post-listen:probe_task:end']);
});

const INDEX = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
/** ADR-257 §6: what may run after listen; `prune_orphan_session_refs` is never on this list. */
const DEFERRABLE = new Set([
    'prewarm_codex_identity', 'record_live_generation', 'prune_audit_log', 'audit_participant_ownership',
    // Every agy launch does the same work itself: ADR-275 S7 (the policy proof), ADR-278 (the member plugin).
    'prewarm_agy_policy', 'sync_agy_plugins',
]);

test('server/index.js defers only work activation does not need, and starts the queue after normal admission', () => {
    const deferred = [...INDEX.matchAll(/postListenTasks\.add\('([a-z_]+)'/g)].map((match) => match[1]);
    assert.deepEqual(deferred.sort(), ['prewarm_agy_policy', 'prewarm_codex_identity', 'record_live_generation', 'sync_agy_plugins']);
    assert.ok(deferred.every((name) => DEFERRABLE.has(name)));
    assert.doesNotMatch(INDEX, /startupTimer\.step\('prewarm_codex_identity'/, 'the prewarm is no longer a pre-listen step');
    assert.doesNotMatch(INDEX, /LIVE_GENERATION_RECORD_DELAY_MS/, 'the record has no timer of its own');
    const admission = INDEX.indexOf('normalAdmissionReady = true;');
    const start = INDEX.indexOf('postListenTasks.start()');
    assert.ok(admission > 0 && start > admission, 'the queue starts after normal admission');
    assert.ok(INDEX.indexOf("startupTimer.step('listen'") < start, 'and after listen');
});
