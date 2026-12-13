import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    activationProgressDirectory, clearActivationProgress, markActivationProgress,
} from './activation-progress.js';

function scratch() {
    return mkdtempSync(path.join(os.tmpdir(), 'nassaj-activation-progress-'));
}

test('the marker directory is the override when set, else a per-user state path', () => {
    assert.equal(activationProgressDirectory({ NASSAJ_ACTIVATION_PROGRESS_DIR: '/x/y' }, '/var/example-home'), '/x/y');
    assert.equal(activationProgressDirectory({}, '/var/example-home'), '/var/example-home/.local/state/nassaj/activation-progress');
});

test('the default ignores $HOME and uses the passwd home safe-restart.sh resolves via getent', () => {
    const passwdHome = os.userInfo().homedir;
    const previous = process.env.HOME;
    process.env.HOME = '/var/example-other-home';
    try {
        assert.equal(activationProgressDirectory({ HOME: '/var/example-other-home' }),
            path.join(passwdHome, '.local', 'state', 'nassaj', 'activation-progress'));
    } finally { process.env.HOME = previous; }
});

test('marking writes an owner-only pid-keyed record that keeps its start time across steps', () => {
    const root = scratch();
    try {
        const dir = path.join(root, 'progress');
        markActivationProgress('bootstrap_claimed', { dir, pid: 4242, now: () => 1_000 });
        markActivationProgress('verify_runtime_identities', { dir, pid: 4242, now: () => 9_000 });
        const file = path.join(dir, '4242.json');
        const record = JSON.parse(readFileSync(file, 'utf8'));
        assert.equal(record.pid, 4242);
        assert.equal(record.step, 'verify_runtime_identities');
        assert.equal(record.startedAt, new Date(1_000).toISOString());
        assert.equal(record.updatedAt, new Date(9_000).toISOString());
        assert.equal(lstatSync(file).mode & 0o777, 0o600);
        assert.equal(lstatSync(dir).mode & 0o777, 0o700);
        clearActivationProgress({ dir, pid: 4242 });
        assert.equal(existsSync(file), false);
        assert.doesNotThrow(() => clearActivationProgress({ dir, pid: 4242 }));
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('marking removes records of dead processes and never follows a symlinked directory', () => {
    const root = scratch();
    try {
        const dir = path.join(root, 'progress');
        markActivationProgress('bootstrap_claimed', { dir, pid: 4242, now: () => 1 });
        writeFileSync(path.join(dir, '999999999.json'), '{}', { mode: 0o600 });
        markActivationProgress('listen', { dir, pid: 4242, now: () => 2, isAlive: (pid) => pid === 4242 });
        assert.equal(existsSync(path.join(dir, '999999999.json')), false);
        const linked = path.join(root, 'linked');
        symlinkSync(dir, linked);
        assert.equal(markActivationProgress('listen', { dir: linked, pid: 7, now: () => 3 }), false);
        assert.equal(existsSync(path.join(dir, '7.json')), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
});
