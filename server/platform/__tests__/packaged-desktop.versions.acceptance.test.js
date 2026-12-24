/** T-2255 (ADR-276 D1/D2): first owner, update and rollback of the packaged server, as the launcher sees them. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import {
    buildPackagedLayout, createProfile, freePort, launcherEnvironment, sandboxUnavailable, signIn, startPackagedServer, waitForHealth,
} from './packaged-desktop.fixture.mjs';

const skip = sandboxUnavailable() || false;
let layout;

before(() => { if (!skip) layout = buildPackagedLayout(); });
after(() => layout?.remove());

function installVersion(version) {
    const file = path.join(layout.app, 'package.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), version }));
}

async function start(t, profile, overrides = {}) {
    const server = startPackagedServer(layout, launcherEnvironment(profile, await freePort(), overrides));
    t.after(() => server.kill());
    return server;
}

async function stop(server) {
    server.child.send({ type: 'shutdown' });
    assert.equal((await server.exited).code, 0);
}

async function assertRefused(server, code) {
    assert.deepEqual(await server.message(), { type: 'refused', code });
    assert.equal((await server.exited).code, 1);
}

test('no owner and no credentials: the launcher is asked for them, no password is invented', { skip }, async (t) => {
    const profile = createProfile(layout.scratch, 'first-run');
    const nobody = { BOOTSTRAP_OWNER_USERNAME: undefined, BOOTSTRAP_OWNER_PASSWORD: undefined };
    const asked = await start(t, profile, nobody);
    await assertRefused(asked, 'desktop_owner_required');
    assert.doesNotMatch(asked.output(), /password:/i);
    const first = await start(t, profile);
    await waitForHealth(first);
    assert.match(first.output(), new RegExp(`http://127\\.0\\.0\\.1:${first.port}`));
    assert.doesNotMatch(first.output(), new RegExp(`localhost:${first.port}`), 'the Host check refuses that address');
    await stop(first);
    await stop(await waitForHealthOf(await start(t, profile, nobody)));
});

async function waitForHealthOf(server) {
    await waitForHealth(server);
    return server;
}

test('an update backs the database up; the older app refuses it, then restores its own copy', { skip }, async (t) => {
    const profile = createProfile(layout.scratch, 'versions');
    installVersion('2.4.0.6');
    await stop(await waitForHealthOf(await start(t, profile)));

    installVersion('2.4.0.7');
    const updated = await waitForHealthOf(await start(t, profile));
    const { call } = await signIn(updated, profile);
    assert.equal((await call('/api/projects/create-project', { method: 'POST', body: { path: profile.project } })).status, 200);
    await stop(updated);

    installVersion('2.4.0.6');
    await assertRefused(await start(t, profile), 'desktop_database_newer_schema');
    const restored = await waitForHealthOf(await start(t, profile, { NASSAJ_DESKTOP_RESTORE_DATABASE: '1' }));
    const again = await signIn(restored, profile);
    assert.doesNotMatch(await (await again.call('/api/projects')).text(), /projects\/demo/);
    await stop(restored);
    const [newer] = fs.readdirSync(path.dirname(profile.database)).filter((name) => name.includes('.from-2.4.0.7-'));
    assert.ok(newer, 'the newer database must be kept');
});
