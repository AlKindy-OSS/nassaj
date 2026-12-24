/** T-2255 S0 + S2 (ADR-276): the packaged desktop server outside git, driven the way the launcher drives it. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { WebSocket } from 'ws';

import {
    buildPackagedLayout, createProfile, freePort, launcherEnvironment, requestWithHost, sandboxUnavailable, signIn,
    startPackagedServer, waitForHealth,
} from './packaged-desktop.fixture.mjs';

const skip = sandboxUnavailable() || false;
let layout;

before(() => { if (!skip) layout = buildPackagedLayout(); });
after(() => layout?.remove());

/** Boot one desktop server in its own profile; always killed when the test ends. */
async function boot(t, name, overrides = {}) {
    const profile = createProfile(layout.scratch, name);
    const server = startPackagedServer(layout, launcherEnvironment(profile, await freePort(), overrides));
    t.after(() => server.kill());
    return { profile, server };
}

test('S0: the packaged server starts outside git, and its owner saves, uploads and opens a terminal', { skip }, async (t) => {
    const { profile, server } = await boot(t, 'everyday');
    const health = await waitForHealth(server);
    assert.equal(health.status, 'ok');
    assert.equal(health.updateMode, 'desktop');
    assert.equal(health.updateReady, false);
    assert.equal(health.blockedReasonCode, 'desktop_update_managed');

    const { call } = await signIn(server, profile);
    const created = await call('/api/projects/create-project', { method: 'POST', body: { path: profile.project } });
    assert.equal(created.status, 200, await created.clone().text());
    const { projectId } = (await created.json()).project;

    const saved = await call(`/api/projects/${projectId}/file`, {
        method: 'PUT', body: { filePath: path.join(profile.project, 'note.txt'), content: 'saved from desktop' },
    });
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.equal(fs.readFileSync(path.join(profile.project, 'note.txt'), 'utf8'), 'saved from desktop');

    const form = new FormData();
    form.append('targetPath', '');
    form.append('files', new Blob(['uploaded']), 'upload.txt');
    const uploaded = await call(`/api/projects/${projectId}/files/upload`, { method: 'POST', body: form });
    assert.equal(uploaded.status, 200, await uploaded.clone().text());
    assert.equal(fs.readFileSync(path.join(profile.project, 'upload.txt'), 'utf8'), 'uploaded');

    const terminal = await call('/api/terminals', { method: 'POST', body: { projectId } });
    assert.equal(terminal.status, 201, await terminal.clone().text() + server.output().slice(-1500));

    for (const [route, method] of [['jobs', 'POST'], ['preflight', 'GET'], ['local', 'GET'], ['local/prepare', 'POST']]) {
        const update = await call(`/api/system/update/${route}`, { method, ...(method === 'POST' && { body: {} }) });
        assert.equal(update.status, 409, route);
        assert.equal((await update.json()).code, 'desktop_update_managed', route);
    }
    const restart = await call('/api/system/pending', { method: 'POST', body: { actionType: 'safe-restart' } });
    assert.equal(restart.status, 409);
    assert.equal((await restart.json()).capability, 'service-manager');
    assert.doesNotMatch(server.output(), /EROFS/, 'the server wrote inside its install directory');
});

test('S2: only the exact local Host reaches HTTP and WebSocket', { skip }, async (t) => {
    const { profile, server } = await boot(t, 'host');
    await waitForHealth(server);
    const { token } = await signIn(server, profile);
    assert.equal((await requestWithHost(server.port, `127.0.0.1:${server.port}`)).status, 200);
    for (const host of [`localhost:${server.port}`, 'evil.example', '127.0.0.1', `127.0.0.1:${server.port}.evil.example`]) {
        const refused = await requestWithHost(server.port, host);
        assert.equal(refused.status, 403, host);
        assert.equal(JSON.parse(refused.body).code, 'desktop_host_refused');
    }
    const url = `ws://127.0.0.1:${server.port}/ws?token=${token}`;
    const accepted = new WebSocket(url);
    await once(accepted, 'open');
    accepted.close();
    const [error] = await once(new WebSocket(url, { headers: { Host: 'evil.example' } }), 'error');
    assert.match(error.message, /401/);
});

test('S2: the launcher proves the server identity and stops it over IPC', { skip }, async (t) => {
    const { server } = await boot(t, 'ipc');
    const nonce = randomBytes(32).toString('base64url');
    const reply = server.message();
    server.child.send({ type: 'identity', nonce });
    assert.deepEqual(await reply, { type: 'identity', nonce });
    server.child.send({ type: 'identity', nonce: randomBytes(32).toString('base64url') });
    const health = await waitForHealth(server);
    assert.equal(health.desktopIdentitySha256, createHash('sha256').update(nonce).digest('hex'));

    server.child.send({ type: 'shutdown' });
    server.child.disconnect(); // the launcher quits right after asking: still one stop, not a forced one
    assert.deepEqual(await server.exited, { code: 0, signal: null });
    assert.match(server.output(), /launcher shutdown/);
    assert.doesNotMatch(server.output(), /second .* received/);
});

test('S2: a launcher that disappears stops the server, also during startup', { skip }, async (t) => {
    const running = await boot(t, 'gone');
    await waitForHealth(running.server);
    running.server.child.stdout.destroy();
    running.server.child.stderr.destroy();
    running.server.child.disconnect();
    assert.equal((await running.server.exited).code, 0);

    const starting = await boot(t, 'gone-early');
    starting.server.child.disconnect();
    assert.equal((await starting.server.exited).code, 0);
});

test('C1: each failed activation condition refuses the boot by its own code', { skip }, async (t) => {
    const cases = [
        ['desktop_launcher_required', { NASSAJ_DESKTOP: undefined }],
        ['desktop_host_not_loopback', { HOST: '0.0.0.0' }],
        ['desktop_host_not_loopback', { HOST: undefined }],
        ['desktop_platform_mode_refused', { VITE_IS_PLATFORM: 'true' }],
        ...['NASSAJ_DEPLOY_ROOT', 'NASSAJ_UPDATE_CONTROL_ROOT', 'NASSAJ_UPDATE_CAPABILITY_FILE', 'NASSAJ_UPDATE_MODE']
            .map((name) => ['desktop_update_environment_refused', { [name]: 'release' }]),
    ];
    for (const [code, overrides] of cases) await assertRefused(t, code, overrides);
    for (const name of ['.git', 'runtime-generation.json', 'RELEASE_ASSET_MANIFEST.json']) {
        const marker = path.join(layout.app, name);
        fs.writeFileSync(marker, '{}');
        try { await assertRefused(t, 'desktop_app_root_managed'); } finally { fs.rmSync(marker); }
    }
    const envFile = path.join(layout.app, '.env');
    for (const [code, line, overrides] of [
        ['desktop_launcher_required', 'NASSAJ_DESKTOP=1', { NASSAJ_DESKTOP: undefined }],
        ['desktop_update_environment_refused', 'NASSAJ_UPDATE_MODE=release', {}],
    ]) {
        fs.writeFileSync(envFile, `${line}\n`);
        try { await assertRefused(t, code, overrides); } finally { fs.rmSync(envFile); }
    }
});

async function assertRefused(t, code, overrides) {
    const { profile, server } = await boot(t, `refused-${randomBytes(4).toString('hex')}`, overrides);
    assert.deepEqual(await server.message(), { type: 'refused', code });
    assert.equal((await server.exited).code, 1, server.output());
    assert.match(server.output(), new RegExp(`\\[BOOTSTRAP\\] ${code}`));
    assert.equal(fs.existsSync(profile.database), false, 'a refused boot must not create a database');
}
