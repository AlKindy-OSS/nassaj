/** T-2255 S3 (ADR-276 D3): every control that Windows lacks refuses by its own name. */
// FIRST import: HOME becomes a sandbox before anything reads it.
import { SANDBOX_HOME } from '../shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { initializeDatabase } from '../modules/database/index.js';
import { availabilityRefusal, readAvailability } from '../modules/harness-availability/index.js';
import { openActorSource } from '../modules/providers/list/codex/codex-actor-source.js';
import { acquireHarnessLease, releaseHarnessLease } from '../modules/providers/harness-update/lease.js';
import { openFileNoFollow, openPinned, openPinnedSync } from '../modules/providers/shared/pinned-fd.js';
import { acquireSingleOwnerLock } from '../modules/workflow-supervisor/supervisor-lock.js';
import { resolveProviderEnv } from '../services/isolation/resolve-provider-env.js';
import { acquirePublicPageLock } from '../services/public-page-publisher-lock.mjs';

import { onSimulatedWindows } from './__tests__/simulated-windows.js';
import { platformHealthFields, requirePlatformCapability, unsupportedCapabilities } from './capabilities.js';

const NAMES = ['pinned-file-read', 'advisory-file-lock', 'process-identity', 'harness-home-isolation',
    'harness-unverified', 'harness-update', 'service-manager', 'provider-cage'];
const file = path.join(SANDBOX_HOME, 'file.txt');
fs.writeFileSync(file, 'text');
await initializeDatabase();

test('Linux supports everything and /health keeps its shape', () => {
    for (const name of NAMES) requirePlatformCapability(name);
    assert.deepEqual(unsupportedCapabilities(), []);
    assert.deepEqual(platformHealthFields(), {});
    assert.throws(() => requirePlatformCapability('no-such-control'), /platform_capability_unknown/);
});

test('Windows lists every missing control with a reason, and how the kept checks work', async () => {
    const { platform } = await onSimulatedWindows(() => platformHealthFields());
    assert.deepEqual(platform.unsupported.map(({ capability }) => capability).sort(), [...NAMES].sort());
    assert.ok(platform.unsupported.every(({ reason }) => reason.length > 10));
    assert.deepEqual(platform.fileTrust, { everydayReads: 'path-checked', ownerOnlyFiles: 'profile-acl' });
});

test('pinned reads of features that are off refuse by name', async () => {
    const refusal = /platform_feature_unsupported: pinned-file-read/;
    await onSimulatedWindows(async () => {
        await assert.rejects(openPinned(file, 'file'), refusal);
        await assert.rejects(openFileNoFollow(file), refusal);
        assert.throws(() => openPinnedSync(file), refusal);
        await assert.rejects(openActorSource(SANDBOX_HOME, file), refusal);
    });
});

test('file locks, harness updates and HOME-steered harnesses refuse by name', async () => {
    const lock = path.join(SANDBOX_HOME, 'supervisor.lock');
    await onSimulatedWindows(async () => {
        assert.throws(() => acquireSingleOwnerLock(lock), /platform_feature_unsupported: advisory-file-lock/);
        await assert.rejects(acquirePublicPageLock(SANDBOX_HOME, 'site-one'), /platform_feature_unsupported: advisory-file-lock/);
        assert.throws(() => acquireHarnessLease('claude', 'job', 'harness-update'), /platform_feature_unsupported: harness-update/);
        assert.throws(() => acquireHarnessLease('claude', 'job'), /platform_capability_unknown/, 'no caller can forget it');
        assert.ok('lease' in acquireHarnessLease('claude', 'job', 'harness-install'), 'installing works on Windows');
        releaseHarnessLease('claude', 'job');
        assert.throws(() => resolveProviderEnv(1, 'qwen', {}), { code: 'provider_removed' });
        for (const provider of ['agy', 'dsh']) {
            assert.throws(() => resolveProviderEnv(1, provider, {}), /platform_feature_unsupported: harness-home-isolation/, provider);
        }
    });
    assert.equal(fs.existsSync(lock), false);
});

test('only the proven harnesses can start work', async () => {
    const linux = readAvailability();
    assert.ok(linux.enabled.length > 1);
    await onSimulatedWindows(() => {
        assert.deepEqual(readAvailability().enabled, ['claude', 'opencode']);
        assert.equal(readAvailability().default, 'claude');
        assert.equal(availabilityRefusal('claude'), null);
        assert.equal(availabilityRefusal('codex')?.code, 'harness_not_ready_on_windows');
    });
    assert.deepEqual(readAvailability(), linux);
});
