/** T-2255: Nassaj's own read-only OpenCode files can be rewritten on Windows, where 0444 refuses a rename. */
// FIRST import: HOME becomes a sandbox before anything reads it.
import { SANDBOX_HOME } from '../shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';

import { materializeOpenCodeConfig } from '../services/isolation/opencode-config-material.js';

import { onSimulatedWindows } from './__tests__/simulated-windows.js';
import { renameOverReadOnly } from './replace-read-only.js';
import { refreshReadOnlyCopy } from './shared-entry.js';

const folder = path.join(SANDBOX_HOME, '.nassaj-users', '1', '.config', 'opencode');
const config = path.join(folder, 'opencode.json');

/** The rename of Windows: EPERM over a file with the read-only mark. */
beforeEach(() => {
    fs.rmSync(folder, { recursive: true, force: true });
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const rename = fs.renameSync.bind(fs);
    mock.method(fs, 'renameSync', (from, to) => {
        const old = fs.lstatSync(to, { throwIfNoEntry: false });
        if (old?.isFile() && !(old.mode & 0o200)) throw Object.assign(new Error('EPERM: rename'), { code: 'EPERM' });
        rename(from, to);
    });
});
afterEach(() => mock.restoreAll());

test('opencode.json is rewritten when its content changes', () => onSimulatedWindows(() => {
    const errors = [];
    const write = (mcp) => materializeOpenCodeConfig(folder, { mcp, callerId: 1, onError: (error) => errors.push(error.message) });
    assert.equal(write({}), true, String(errors));
    assert.equal(write({ notes: { type: 'remote', url: 'https://mcp.example/notes', enabled: true } }), true, String(errors));
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(config, 'utf8')).mcp), ['notes']);
    assert.equal(fs.statSync(config).mode & 0o222, 0, 'read-only again');
    assert.deepEqual(fs.readdirSync(folder), ['opencode.json']);
}));

test('a link at the place is replaced, and the file behind it keeps its mode', async () => {
    const [source, shared, link] = ['new', 'shared', 'link'].map((name) => path.join(folder, name));
    fs.writeFileSync(source, 'new');
    fs.writeFileSync(shared, 'shared', { mode: 0o444 });
    fs.symlinkSync(shared, link);
    await onSimulatedWindows(() => renameOverReadOnly(source, link));
    assert.equal(fs.lstatSync(link).isFile(), true);
    assert.deepEqual([fs.readFileSync(shared, 'utf8'), fs.statSync(shared).mode & 0o777], ['shared', 0o444]);
});

test('a file that is held for a moment only delays the rename; one that stays held is reported', () => onSimulatedWindows(() => {
    const [source, target] = ['new', 'target'].map((name) => path.join(folder, name));
    const refuse = (times) => {
        const rename = fs.renameSync;
        let left = times;
        mock.method(fs, 'renameSync', (from, to) => {
            if (left-- > 0) throw Object.assign(new Error('held'), { code: 'EBUSY' });
            rename(from, to);
        });
    };
    fs.writeFileSync(source, 'new');
    refuse(2);
    renameOverReadOnly(source, target);
    assert.equal(fs.readFileSync(target, 'utf8'), 'new');
    fs.writeFileSync(source, 'newer');
    refuse(1000);
    assert.throws(() => renameOverReadOnly(source, target), { code: 'EBUSY' });
    assert.equal(fs.readFileSync(target, 'utf8'), 'new');
}));

test('a refused rename leaves the old file read-only, so it still counts as our copy', () => onSimulatedWindows(() => {
    const [source, target] = ['rules', 'copy'].map((name) => path.join(folder, name));
    fs.writeFileSync(source, 'old');
    refreshReadOnlyCopy(source, target);
    fs.writeFileSync(source, 'new');
    const rename = mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('held'), { code: 'EBUSY' }); });
    assert.throws(() => refreshReadOnlyCopy(source, target), { code: 'EBUSY' });
    assert.deepEqual([fs.readFileSync(target, 'utf8'), fs.statSync(target).mode & 0o222], ['old', 0]);
    rename.mock.restore();
    refreshReadOnlyCopy(source, target);
    assert.equal(fs.readFileSync(target, 'utf8'), 'new');
}));
