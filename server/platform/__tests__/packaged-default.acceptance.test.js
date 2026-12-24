/** T-2255 S2 (ADR-276 C1): without the build-time constant the launcher variable changes nothing. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import {
    buildPackagedLayout, createProfile, freePort, launcherEnvironment, requestWithHost, sandboxUnavailable, signIn,
    startPackagedServer, waitForHealth,
} from './packaged-desktop.fixture.mjs';

const skip = sandboxUnavailable() || false;
const IGNORED_LINE = '{"component":"bootstrap","event":"desktop_variable_ignored"}\n';
/** Per-process facts of /health; everything else must be equal between the two runs. */
const VOLATILE = ['timestamp', 'pid', 'serverPid', 'serverProcessStartTicks', 'serverBootNonce', 'dbBackup'];
let layout;

before(() => { if (!skip) layout = buildPackagedLayout({ profileId: 'default' }); });
after(() => layout?.remove());

/** Run one server and record everything the desktop profile could have changed. */
async function observe(name, variable) {
    const profile = createProfile(layout.scratch, name);
    const env = launcherEnvironment(profile, await freePort(), { NASSAJ_DESKTOP: variable, HOST: undefined });
    const server = startPackagedServer(layout, env, { writableApp: true });
    try {
        const health = await waitForHealth(server);
        const replies = [];
        server.child.on('message', (message) => replies.push(message));
        server.child.send({ type: 'identity', nonce: randomBytes(32).toString('base64url') });
        server.child.send({ type: 'shutdown' });
        const { call } = await signIn(server, profile);
        const created = await call('/api/projects/create-project', { method: 'POST', body: { path: profile.project } });
        const { projectId } = (await created.json()).project;
        const saved = await call(`/api/projects/${projectId}/file`, {
            method: 'PUT', body: { filePath: path.join(profile.project, 'note.txt'), content: 'saved' },
        });
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return {
            health: Object.fromEntries(Object.entries(health).filter(([key]) => !VOLATILE.includes(key))),
            otherHost: (await requestWithHost(server.port, 'nassaj.example')).status,
            saved: saved.status, replies,
            stillServing: (await waitForHealth(server)).status,
            dataFiles: fs.readdirSync(path.dirname(profile.database)).sort(),
            ignoredLines: server.output().split(IGNORED_LINE).length - 1,
        };
    } finally { await server.kill(); }
}

test('outside git the ordinary build still refuses, with one extra log line', { skip }, async () => {
    const profile = createProfile(layout.scratch, 'no-git');
    const refusal = async (variable) => {
        const server = startPackagedServer(layout, launcherEnvironment(profile, await freePort(), { NASSAJ_DESKTOP: variable }));
        assert.equal((await server.exited).code, 1);
        return server.output();
    };
    assert.equal(await refusal(undefined), '[BOOTSTRAP] update_common_dir_unavailable\n');
    assert.equal(await refusal('1'), `${IGNORED_LINE}[BOOTSTRAP] update_common_dir_unavailable\n`);
});

test('in a git checkout the ordinary server behaves the same with and without the variable', { skip }, async () => {
    execFileSync('git', ['init', '-q', layout.app]);
    const without = await observe('without', undefined);
    const withVariable = await observe('with', '1');
    assert.equal(without.health.updateMode, 'release');
    assert.equal('desktopIdentitySha256' in without.health, false);
    assert.deepEqual([without.otherHost, without.saved, without.replies, without.stillServing], [200, 200, [], 'ok']);
    assert.equal(without.dataFiles.includes('desktop-instance.lock'), false);
    assert.ok(fs.existsSync(path.join(layout.app, '.git/nassaj-source-update/journal.json')), 'the server gate is in charge');
    assert.deepEqual([without.ignoredLines, withVariable.ignoredLines], [0, 1]);
    assert.deepEqual({ ...withVariable, ignoredLines: 0 }, without);
});
