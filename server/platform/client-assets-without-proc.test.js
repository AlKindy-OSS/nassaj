/** T-2255: the interface itself must load on Windows, where neither /proc nor directory descriptors exist. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createClientAssetManifest } from '../../scripts/lib/client-publication-artifacts.mjs';
import { SERVED_CLIENT_GENERATIONS, seedServedClientGeneration } from '../../scripts/lib/release-generation/generation-build-steps.mjs';
import { readArchivedClientAsset, readServedClientManifest } from '../services/client-publication-static.js';

import { onSimulatedWindows } from './__tests__/simulated-windows.js';

const identity = { generationId: 'a'.repeat(64), buildId: 'b'.repeat(64), sourceOid: 'c'.repeat(40) };
const files = {
    'index.html': '<script type="module" src="/assets/app.js"></script>',
    'BUILD_PROVENANCE.json': '{}',
    'manifest.json': '{"icons":[{"src":"/icons/icon.png?v=1"}]}',
    'icons/icon.png': 'icon',
    'assets/app.js': 'console.log(1);\n',
};

function installedClient(t, { sealed = true } = {}) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'client-assets-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, 'dist', name)), { recursive: true });
        fs.writeFileSync(path.join(root, 'dist', name), content);
    }
    if (sealed) {
        createClientAssetManifest(path.join(root, 'dist'), identity, () => {});
        seedServedClientGeneration(root, identity);
    }
    return { root, script: path.join(root, SERVED_CLIENT_GENERATIONS, identity.generationId, 'assets', 'app.js') };
}
const readScript = (root) => readArchivedClientAsset(root, identity.generationId, 'assets/app.js');

test('scripts and the web manifest are served without /proc', async (t) => {
    const { root } = installedClient(t);
    await onSimulatedWindows(() => {
        assert.equal(readScript(root).bytes.toString(), files['assets/app.js']);
        assert.equal(readServedClientManifest(root).icons[0].src, `/assets/generations/${identity.generationId}/icons/icon.png?v=1`);
    });
});

test('an installation folder reached through a link still serves its files', async (t) => {
    const { root } = installedClient(t);
    const linked = `${root}-linked`;
    fs.symlinkSync(root, linked);
    t.after(() => fs.rmSync(linked));
    await onSimulatedWindows(() => {
        assert.equal(readScript(linked).bytes.toString(), files['assets/app.js']);
    });
});

test('a client without a sealed list keeps its own web manifest', async (t) => {
    const { root } = installedClient(t, { sealed: false });
    await onSimulatedWindows(() => {
        assert.equal(readServedClientManifest(root).icons[0].src, '/icons/icon.png?v=1');
    });
});

test('changed, linked and unlisted files are still refused', async (t) => {
    const { root, script } = installedClient(t);
    await onSimulatedWindows(() => {
        assert.throws(() => readArchivedClientAsset(root, identity.generationId, 'index.html'), /not_found/);
        assert.throws(() => readArchivedClientAsset(root, identity.generationId, '../secret'), /path_invalid/);
        fs.writeFileSync(script, 'console.log(2);\n');
        assert.throws(() => readScript(root), /identity_invalid/);
    });
    fs.rmSync(script);
    fs.symlinkSync(path.join(root, 'dist', 'assets', 'app.js'), script);
    await onSimulatedWindows(() => assert.throws(() => readScript(root), (error) => error.reason === 'symlink'));
});
