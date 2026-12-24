import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bundleOidControlCapsule } from './lib/oid-control-bundle.mjs';
import { verifyOidCapsuleModuleClosure } from './server-build-atomic.mjs';

const installed = path.resolve(import.meta.dirname, '..');

function check(cwd) {
    return spawnSync(process.execPath, [path.join(import.meta.dirname, 'release-check-capsule.mjs'), installed],
        { cwd, encoding: 'utf8' });
}

test('B-2220: only the candidate source and sealed bytes may pass the installed updater', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-check-capsule-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'scripts'));
    const entry = path.join(root, 'scripts/oid-control-capsule.source.mjs');
    const sealed = path.join(root, 'scripts/oid-control-capsule.mjs');
    fs.writeFileSync(entry, 'export const candidate = 1;');
    fs.writeFileSync(sealed, bundleOidControlCapsule(root, verifyOidCapsuleModuleClosure).bytes);
    fs.copyFileSync(path.join(installed, 'scripts/preview-oid-capsule-launcher.mjs'),
        path.join(root, 'scripts/preview-oid-capsule-launcher.mjs'));
    const good = check(root);
    assert.equal(good.status, 0, good.stderr);
    fs.writeFileSync(entry, 'export const candidate = 2;');
    assert.match(check(root).stderr, /capsule is stale/);
    fs.writeFileSync(entry, "export { candidate } from './unknown.mjs';");
    fs.writeFileSync(path.join(root, 'scripts/unknown.mjs'), 'export const candidate = 1;');
    assert.match(check(root).stderr, /unreviewed module/);
    fs.unlinkSync(entry);
    assert.match(check(root).stderr, /capsule source missing/);
    assert.match(check(installed).stderr, /distinct roots/);
});
