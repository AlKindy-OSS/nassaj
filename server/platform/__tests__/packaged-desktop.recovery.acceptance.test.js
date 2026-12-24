/** T-2255 S2b (ADR-276 C3): a crash in the middle of a turn never blocks a later start. */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import Database from 'better-sqlite3';

import {
    BOOT_ID_UNAVAILABLE, claimPermissionLease, createPermissionAdmission,
} from '../../modules/database/repositories/permission-execution.js';

import {
    becomeWindows, buildPackagedLayout, createProfile, freePort, launcherEnvironment, sandboxUnavailable, signIn,
    startPackagedServer, waitForHealth, windowsSwitch,
} from './packaged-desktop.fixture.mjs';

const skip = sandboxUnavailable() || false;
let layout;

before(() => { if (!skip) layout = buildPackagedLayout(); });
after(() => layout?.remove());

/** An active lease as a Windows server records it: no boot id, so its owner can never be proven dead by pid. */
function claimLeaseWithoutProcessIdentity(databasePath, id, expiresAtMs, sessionId = `session-${id}`) {
    const database = new Database(databasePath);
    try {
        const nowMs = expiresAtMs - 1_000;
        createPermissionAdmission(database, {
            decisionId: `decision-${id}`, leaseId: `lease-${id}`, launchId: `launch-${id}`, sessionId,
            userId: 1, principalId: 'user:1', authenticationKind: 'session', authorizationGeneration: 1,
            projectId: 'project-1', workspaceDigest: 'a'.repeat(64), provider: 'claude', body: 'claude', engine: 'sdk',
            entrypoint: 'ws.chat', purpose: 'sdk_turn', requestedProfile: 'full_delegation',
            contractVersion: 'permission-parity/v1', profileDigest: 'profile', capabilityDigest: 'capability',
            releaseBuild: 'desktop', protocolGeneration: 1, ownerId: 'server:2', ownerPid: 2,
            ownerBootId: BOOT_ID_UNAVAILABLE, ownerStartTicks: 'pid:2', effectIdentity: `effect-${id}`, expiresAtMs, nowMs,
        });
        claimPermissionLease(database, `lease-${id}`, 1, nowMs + 1);
    } finally { database.close(); }
}

function readRecovery(databasePath) {
    const database = new Database(databasePath, { readonly: true });
    try {
        return {
            leases: database.prepare('SELECT lease_id AS id, status FROM permission_admission_leases ORDER BY 1').all(),
            fences: database.prepare('SELECT scope_key AS scope FROM permission_effect_fences ORDER BY 1').all(),
        };
    } finally { database.close(); }
}

test('S2b: kill the server mid-lease, then start twice', { skip }, async (t) => {
    const profile = createProfile(layout.scratch);
    const canSwitch = windowsSwitch(layout);
    const start = async () => {
        const env = launcherEnvironment(profile, await freePort(), canSwitch);
        const server = startPackagedServer(layout, env);
        t.after(() => server.kill());
        return server;
    };
    const crashed = await start();
    await waitForHealth(crashed);
    claimLeaseWithoutProcessIdentity(profile.database, 'expired', Date.now() - 1_000);
    claimLeaseWithoutProcessIdentity(profile.database, 'running', Date.now() + 3_000);
    await crashed.kill();

    const first = await start();
    assert.equal((await waitForHealth(first)).status, 'ok');
    await first.kill();
    await new Promise((resolve) => setTimeout(resolve, 3_000));

    const second = await start();
    assert.equal((await waitForHealth(second)).status, 'ok');
    assert.deepEqual(readRecovery(profile.database), {
        leases: [{ id: 'lease-expired', status: 'terminal' }, { id: 'lease-running', status: 'terminal' }],
        fences: [{ scope: 'session-expired' }, { scope: 'session-running' }],
    }, 'the dead owner is settled; what its children may have done stays fenced');

    const rival = await start();
    assert.equal((await rival.exited).code, 1);
    assert.match(rival.output(), /\[BOOTSTRAP\] desktop_data_directory_locked/);
    assert.equal((await waitForHealth(second)).status, 'ok', 'the owner of the directory keeps serving');

    const { call } = await signIn(second, profile);
    await becomeWindows(second);
    assert.throws(() => claimLeaseWithoutProcessIdentity(profile.database, 'again', Date.now() + 60_000, 'session-expired'),
        /EFFECT_SCOPE_FENCED/);
    const lifted = await call('/api/system/permission-fences/lift', {
        method: 'POST', body: { scopeKind: 'session', scopeKey: 'session-expired', reason: 'checked', acknowledgeExternalEffects: true },
    });
    assert.equal(lifted.status, 200, await lifted.clone().text());
    claimLeaseWithoutProcessIdentity(profile.database, 'again', Date.now() + 60_000, 'session-expired');
    const { recentAcknowledgementsAvailable } = await (await call('/api/system/permission-fences')).json();
    assert.equal(recentAcknowledgementsAvailable, true, 'the lift journal stays readable');
});
