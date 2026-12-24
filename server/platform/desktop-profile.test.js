/** T-2255 S2/S2b (ADR-276): the desktop profile in units; the packaged runs live in __tests__. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

import { createUpdateMaintenanceGate } from '../services/update-maintenance-gate.js';
import { resolveHostUpdateMode } from '../services/local-preview-server-control.js';

import { lockDataDirectory } from './desktop-launch.js';
import {
    activateDesktopProfile, boundDesktopDrain, desktopHealthFields, isDesktopBuild, isDesktopHostAccepted,
} from './desktop-profile.js';
import { createDesktopUpdateGate } from './desktop-update-gate.js';

const REFUSED = ['acquireExclusiveSourceRefLease', 'beginUpdate', 'claimBootstrapOwnership',
    'reopenOnPreviousGeneration', 'completeSourceRollback', 'inspectOidBootstrapAdmission'];

function scratch(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-profile-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

test('the desktop gate offers the whole server gate surface', (t) => {
    const root = scratch(t);
    execFileSync('git', ['init', '-q', root]);
    const server = createUpdateMaintenanceGate({ projectPath: root });
    const desktop = createDesktopUpdateGate({ projectPath: root });
    assert.deepEqual(Object.keys(desktop).sort(), Object.keys(server).sort());
    assert.deepEqual(Object.keys(desktop.readPublicStatus()).sort(), Object.keys(server.readPublicStatus()).sort());
    assert.equal(desktop.readPublicStatus().gateClosed, false);
});

test('the desktop gate grants writers in process and refuses every update by name', async () => {
    const gate = createDesktopUpdateGate({ projectPath: '/opt/nassaj' });
    const leases = await Promise.all([gate.acquireWriterLease({ kind: 'file-save' }), gate.acquireWriterLease({ kind: 'file-save' })]);
    for (const lease of leases) { lease.release(); lease.release(); }
    await assert.rejects(gate.acquireWriterLease({ kind: 'Not A Kind' }), /update_writer_kind_invalid/);
    for (const operation of REFUSED) await assert.rejects(gate[operation]({}), /desktop_update_managed/, operation);
});

test('a second process cannot take a held data directory; a killed holder frees it', async (t) => {
    const directory = scratch(t);
    const holder = spawn(process.execPath, ['--input-type=module', '--import', 'tsx', '-e',
        `const { lockDataDirectory } = await import(${JSON.stringify(new URL('./desktop-launch.js', import.meta.url).href)});
        globalThis.lock = lockDataDirectory(${JSON.stringify(directory)}); console.log('held'); setInterval(() => {}, 1000);`],
    { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => holder.kill('SIGKILL'));
    await once(holder.stdout, 'data');
    assert.throws(() => lockDataDirectory(directory, { waitMs: 50 }), /desktop_data_directory_locked/);
    holder.kill('SIGKILL');
    await once(holder, 'exit');
    lockDataDirectory(directory, { waitMs: 50 }).close();
});

test('a desktop build refuses the gate until its profile is active', async () => {
    const profile = mock.module('../bootstrap-release-profile.js', {
        namedExports: { ROOT_ADMISSION_REQUIRED: false, PROFILE_ID: 'desktop' },
    });
    try {
        const fresh = await import('./desktop-profile.js?desktop-build');
        assert.equal(fresh.isDesktopBuild(), true);
        const env = { HOST: '127.0.0.1' };
        assert.throws(() => fresh.requireDesktopProfile(env), /desktop_profile_not_activated/);
        fresh.activateDesktopProfile({ dataLock: {} });
        fresh.requireDesktopProfile(env);
        assert.throws(() => fresh.requireDesktopProfile({ ...env, NASSAJ_UPDATE_MODE: 'release' }), /desktop_update_environment_refused/);
    } finally { profile.restore(); }
});

test('activation switches the update mode, the Host check and the drain bound; nothing else can', () => {
    const request = { headers: { host: 'nassaj.example' } };
    assert.equal(isDesktopBuild(), false);
    assert.throws(() => resolveHostUpdateMode({ NASSAJ_UPDATE_MODE: 'desktop' }), /local_update_mode_invalid/);
    assert.equal(resolveHostUpdateMode({}), 'release');
    assert.equal(isDesktopHostAccepted(request, 4000), true);
    assert.equal(boundDesktopDrain(0), 0);
    assert.deepEqual(desktopHealthFields(), {});

    activateDesktopProfile({ dataLock: {} });
    assert.equal(resolveHostUpdateMode({}), 'desktop');
    assert.equal(isDesktopHostAccepted(request, 4000), false);
    assert.equal(isDesktopHostAccepted({ headers: { host: '127.0.0.1:4000' } }, 4000), true);
    assert.equal(isDesktopHostAccepted({ headers: {} }, 4000), false);
    assert.ok(boundDesktopDrain(0) > 0);
    assert.equal(boundDesktopDrain(1_500), 1_500);
});
