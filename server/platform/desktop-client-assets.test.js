/** T-2255 S11, Z4 (ADR-276 D4): the desktop edition ships one client copy and serves the page's files from it, with every check of the archive. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import express from 'express';

import { createClientAssetManifest } from '../../scripts/lib/client-publication-artifacts.mjs';
import { createClientPublicationStaticMiddleware, readServedClientManifest } from '../services/client-publication-static.js';

import { onSimulatedWindows } from './__tests__/simulated-windows.js';
import { activateDesktopProfile } from './desktop-profile.js';

const CURRENT = 'a'.repeat(64);
const identity = { generationId: CURRENT, buildId: 'b'.repeat(64), sourceOid: 'c'.repeat(40) };
const SCRIPT = 'console.log(1);\n';

/** An installation whose only client is `dist`, and a way to ask the real route for one of its files. */
async function installation(t) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'one-client-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const files = {
        'index.html': '<script src="/assets/app.js"></script>', 'BUILD_PROVENANCE.json': '{}', 'secret.txt': 'not listed',
        'manifest.json': '{"icons":[{"src":"/icons/icon.png"}]}', 'icons/icon.png': 'icon', 'assets/app.js': SCRIPT,
    };
    for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, 'dist', name)), { recursive: true });
        if (name !== 'secret.txt') fs.writeFileSync(path.join(root, 'dist', name), content);
    }
    createClientAssetManifest(path.join(root, 'dist'), identity, () => {});
    fs.writeFileSync(path.join(root, 'dist', 'secret.txt'), files['secret.txt']);
    const app = express();
    app.use('/assets/generations', createClientPublicationStaticMiddleware(root));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => { server.once('listening', resolve); });
    t.after(() => server.close());
    const get = (pathname) => fetch(`http://127.0.0.1:${server.address().port}/assets/generations/${pathname}`);
    return { root, get };
}

async function assertServedAndGuarded({ root, get }) {
    const served = await get(`${CURRENT}/assets/app.js`);
    assert.equal(served.status, 200);
    assert.equal(await served.text(), SCRIPT);
    assert.match(served.headers.get('cache-control'), /immutable/);
    assert.equal(readServedClientManifest(root).icons[0].src, `/assets/generations/${CURRENT}/icons/icon.png`);
    for (const refused of [`${'d'.repeat(64)}/assets/app.js`, `${CURRENT}/index.html`, `${CURRENT}/BUILD_PROVENANCE.json`,
        `${CURRENT}/CLIENT_ASSET_MANIFEST.json`, `${CURRENT}/secret.txt`, `${CURRENT}/assets/..%2f..%2fsecret`,
        `${CURRENT}/%2e%2e%2fpackage.json`, `${CURRENT}/assets//app.js`, 'dist/assets/app.js']) {
        assert.equal((await get(refused)).status, 404, refused);
    }
    fs.writeFileSync(path.join(root, 'dist', 'assets', 'app.js'), SCRIPT.replace('1', '2'));
    assert.equal((await get(`${CURRENT}/assets/app.js`)).status, 404, 'a changed byte');
}

test('a server that is not the desktop edition never falls back to the served copy', async (t) => {
    const { get } = await installation(t);
    assert.equal((await get(`${CURRENT}/assets/app.js`)).status, 404);
});

test('Z4: the current generation is served from the one copy, and nothing else', async (t) => {
    activateDesktopProfile({ dataLock: {} });
    await assertServedAndGuarded(await installation(t));
    const onWindows = await installation(t);
    await onSimulatedWindows(() => assertServedAndGuarded(onWindows));
});
