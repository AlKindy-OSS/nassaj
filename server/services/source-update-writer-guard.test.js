import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    publicUpdateWriters, readUpdateWriters, startSourceUpdateWriters, startWhenUpdateWritersEnabled,
    updateWritersRefusal,
} from './source-update-writer-guard.js';
import { createUpdateMaintenanceGate } from './update-maintenance-gate.js';

/** A repository with one commit and a linked worktree shaped like a session overlay. */
function repository(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-writer-guard-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'a'], { cwd: root });
    const overlay = path.join(root, '.git', 'nassaj-session-overlays', 'instances', 'b1837', 'workspace');
    fs.mkdirSync(path.dirname(overlay), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-q', '--detach', overlay, 'HEAD'], { cwd: root });
    return { root, overlay };
}

/** A worker or prestager that only records its lifecycle calls. */
function recorder() {
    const calls = [];
    return { calls, start() { calls.push('start'); }, stop() { calls.push('stop'); } };
}

function boot(projectPath, overrides = {}) {
    const worker = recorder();
    const prestager = recorder();
    const lines = [];
    const sleeps = [];
    const logger = { warn: (...args) => lines.push(args.join(' ')), info() {} };
    const createGate = () => createUpdateMaintenanceGate({ projectPath });
    const deps = { root: projectPath, createGate, worker, prestager, logger, sleep: async (ms) => { sleeps.push(ms); } };
    return { worker, prestager, lines, sleeps, run: () => startSourceUpdateWriters({ ...deps, ...overrides }) };
}

const throwingGate = () => { throw new Error('spawnSync git EAGAIN'); };

test('B-1837: a process booted from a linked worktree (session overlay) starts neither worker nor prestager', async (t) => {
    const { overlay } = repository(t);
    const env = boot(overlay);
    const refusal = await env.run();
    assert.equal(refusal, 'not_main_worktree');
    assert.deepEqual(env.worker.calls, ['stop']);
    assert.deepEqual(env.prestager.calls, []);
    assert.deepEqual(env.sleeps, [], 'not_main_worktree is final, never retried');
    assert.equal(env.lines.length, 1);
    assert.match(env.lines[0], /not_main_worktree/);
});

test('B-1837: the main worktree (the live root shape) starts worker and prestager', async (t) => {
    const { root } = repository(t);
    const env = boot(root);
    assert.equal(await env.run(), null);
    assert.deepEqual(env.worker.calls, ['start']);
    assert.deepEqual(env.prestager.calls, ['start']);
    assert.deepEqual(env.lines, []);
});

test('B-1837: a transient git dir failure is retried and the writers then start', async (t) => {
    const { root } = repository(t);
    let calls = 0;
    const gitDir = fs.realpathSync(path.join(root, '.git'));
    const env = boot(root, { resolveGitDir: () => { calls += 1; return calls === 1 ? null : gitDir; } });
    assert.equal(await env.run(), null);
    assert.equal(calls, 2);
    assert.equal(env.sleeps.length, 1);
    assert.deepEqual(env.worker.calls, ['start']);
    assert.deepEqual(env.prestager.calls, ['start']);
});

test('B-1837: a git dir that stays unreadable starts nothing after bounded retries (fail closed)', async (t) => {
    const { root } = repository(t);
    let calls = 0;
    const env = boot(root, { resolveGitDir: () => { calls += 1; return null; } });
    assert.equal(await env.run(), 'git_dir_unavailable');
    assert.equal(calls, 3);
    assert.equal(env.sleeps.length, 2);
    assert.deepEqual(env.worker.calls, ['stop']);
    assert.deepEqual(env.prestager.calls, []);
    assert.equal(env.lines.length, 1);
});

test('B-1837: a throwing gate in a linked worktree refuses without retry (its .git is a file)', async (t) => {
    const { overlay } = repository(t);
    const env = boot(overlay, { createGate: throwingGate });
    assert.equal(await env.run(), 'not_main_worktree');
    assert.deepEqual(env.sleeps, []);
    assert.deepEqual(env.worker.calls, ['stop']);
    assert.deepEqual(env.prestager.calls, []);
});

test('B-1837: a gate that keeps throwing in a main worktree starts nothing (fail closed)', async (t) => {
    const { root } = repository(t);
    const env = boot(root, { createGate: throwingGate });
    assert.equal(await env.run(), 'gate_unavailable');
    assert.equal(env.sleeps.length, 2);
    assert.deepEqual(env.worker.calls, ['stop']);
    assert.deepEqual(env.prestager.calls, []);
});

test('B-1837: an artifact install (no git common dir) keeps starting its worker', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-writer-guard-artifact-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = boot(root, {
        createGate: () => ({ paths: { root, artifact: { layout: {} }, commonGitDir: null } }), prestager: null,
    });
    assert.equal(await env.run(), null);
    assert.deepEqual(env.worker.calls, ['start']);
});

test('B-1837: a throwing gate on a host without .git (artifact shape) keeps starting its worker', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-writer-guard-nogit-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = boot(root, { createGate: throwingGate, prestager: null });
    assert.equal(await env.run(), null);
    assert.deepEqual(env.worker.calls, ['start']);
});

test('B-1837: a held source-update ownership (no prestager) still starts the worker', async (t) => {
    const { root } = repository(t);
    const env = boot(root, { prestager: null });
    assert.equal(await env.run(), null);
    assert.deepEqual(env.worker.calls, ['start']);
});

test('B-1841: the boot verdict is kept once and read back without re-running git', async (t) => {
    const { root, overlay } = repository(t);
    let gitReads = 0;
    const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: overlay, encoding: 'utf8' }).trim();
    const counted = () => { gitReads += 1; return fs.realpathSync(gitDir); };
    assert.equal(await boot(overlay, { resolveGitDir: counted }).run(), 'not_main_worktree');
    const reads = gitReads;
    for (let i = 0; i < 3; i += 1) {
        assert.deepEqual(readUpdateWriters(), { evaluated: true, enabled: false, reason: 'not_main_worktree' });
    }
    assert.equal(gitReads, reads, 'reading the verdict never calls git');
    assert.equal(await boot(root).run(), null);
    assert.deepEqual(readUpdateWriters(), { evaluated: true, enabled: true, reason: null });
});

test('B-1842: the boot retry sleep is not unref\'d (boot awaits it)', () => {
    const source = fs.readFileSync(new URL('./source-update-writer-guard.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\.unref\?\.\(\)|\.unref\(\)/);
});

test('B-1843: a refused verdict refuses job creation, keeps the activator stopped, hides the reason publicly',
    async (t) => {
        const { root, overlay } = repository(t);
        assert.equal(await boot(overlay).run(), 'not_main_worktree');
        assert.deepEqual(updateWritersRefusal(), {
            status: 409, body: { success: false, code: 'update_writers_disabled', reason: 'not_main_worktree' },
        });
        const activator = recorder();
        assert.equal(startWhenUpdateWritersEnabled(activator), false);
        assert.deepEqual(activator.calls, []);
        assert.deepEqual(publicUpdateWriters(), { evaluated: true, enabled: false });

        assert.equal(await boot(root).run(), null);
        assert.equal(updateWritersRefusal(), null);
        assert.equal(startWhenUpdateWritersEnabled(activator), true);
        assert.deepEqual(activator.calls, ['start']);
        assert.deepEqual(publicUpdateWriters(), { evaluated: true, enabled: true });
        assert.equal(startWhenUpdateWritersEnabled(null), false, 'an absent activator is a no-op');
    });
