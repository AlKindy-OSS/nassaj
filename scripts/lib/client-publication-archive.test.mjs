/**
 * ADR-257 §4 (S3′): the capacity check accounts retained generations from their
 * manifests instead of hashing every retained file. The verdict must equal the
 * hashing reference (unique asset bytes from a full inventory); a generation
 * without a readable manifest is counted by lstat sizes, which can only over-count.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assertClientPublicationCapacity } from './client-publication-archive.mjs';
import { CLIENT_ASSET_MANIFEST, createClientAssetManifest, inspectClientPublicationTree } from './client-publication-artifacts.mjs';

const GIB = 1024 ** 3;
const RESERVE = 2 * GIB;
const ARCHIVE = '.nassaj-local-preview/client-assets/generations';
const hex = (n) => String(n).repeat(64);

/** A sealed generation; `shared` is byte-identical across generations (deduplicated by both checks). */
function sealedGeneration(root, n) {
    const directory = path.join(root, ARCHIVE, hex(n));
    fs.mkdirSync(path.join(directory, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'BUILD_PROVENANCE.json'), JSON.stringify({ buildId: hex(n) }));
    fs.writeFileSync(path.join(directory, 'index.html'), `<p>${n}</p>`);
    fs.writeFileSync(path.join(directory, 'assets/shared.js'), 'console.log("shared")');
    fs.writeFileSync(path.join(directory, `assets/own-${n}.js`), `console.log(${n})`.repeat(n));
    createClientAssetManifest(directory, { generationId: hex(n), buildId: hex(n), sourceOid: String(n).repeat(40) }, () => {});
    return directory;
}

function archiveFixture(t, count = 3) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-capacity-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const generations = Array.from({ length: count }, (_, index) => sealedGeneration(root, index + 1));
    return { root, generations };
}

/** The pre-S3′ hashing reference: unique asset bytes from a full inventory of each generation. */
function hashedReferenceBytes(generations) {
    const unique = new Map();
    for (const generation of generations) {
        for (const asset of inspectClientPublicationTree(generation).entries) unique.set(`${asset.sha256}:${asset.size}`, asset.size);
    }
    return [...unique.values()].reduce((sum, size) => sum + size, 0);
}

const diskWithFree = (bytes) => () => ({ bsize: 1, bavail: bytes });

test('manifest accounting equals the hashing reference and keeps its verdict at the limits', (t) => {
    const { root, generations } = archiveFixture(t);
    const bytes = hashedReferenceBytes(generations);
    const plenty = { reserveBytes: RESERVE, statfs: diskWithFree(100 * GIB) };
    assert.equal(assertClientPublicationCapacity(root, 0, plenty).uniqueAssetBytes, bytes);
    // Asset budget: at the limit passes, one byte over refuses.
    assert.equal(assertClientPublicationCapacity(root, GIB - bytes, plenty).incomingBytes, GIB - bytes);
    assert.throws(() => assertClientPublicationCapacity(root, GIB - bytes + 1, plenty), /capacity_exceeded/);
    // Disk reserve: exactly reserve + 3 × incoming free passes, one byte less refuses.
    const incoming = 1000;
    assert.equal(assertClientPublicationCapacity(root, incoming, { reserveBytes: RESERVE, statfs: diskWithFree(RESERVE + 3 * incoming) })
        .uniqueAssetBytes, bytes);
    assert.throws(() => assertClientPublicationCapacity(root, incoming,
        { reserveBytes: RESERVE, statfs: diskWithFree(RESERVE + 3 * incoming - 1) }), /capacity_exceeded/);
});

test('no retained asset file is opened; only manifests are read', (t) => {
    const { root } = archiveFixture(t);
    const opened = [];
    const original = fs.openSync;
    fs.openSync = (file, ...rest) => { opened.push(String(file)); return original(file, ...rest); };
    try {
        assertClientPublicationCapacity(root, 0, { reserveBytes: RESERVE, statfs: diskWithFree(100 * GIB) });
    } finally { fs.openSync = original; }
    assert.equal(opened.length, 3);
    assert.ok(opened.every((file) => path.basename(file) === CLIENT_ASSET_MANIFEST), opened.join(', '));
});

test('a missing or unreadable manifest is counted by lstat sizes and can only over-count', (t) => {
    const { root, generations } = archiveFixture(t);
    const options = { reserveBytes: RESERVE, statfs: diskWithFree(100 * GIB) };
    const reference = hashedReferenceBytes(generations);
    fs.rmSync(path.join(generations[0], CLIENT_ASSET_MANIFEST));
    fs.chmodSync(path.join(generations[1], CLIENT_ASSET_MANIFEST), 0o644);
    fs.writeFileSync(path.join(generations[1], CLIENT_ASSET_MANIFEST), '{not json');
    const counted = assertClientPublicationCapacity(root, 0, options).uniqueAssetBytes;
    assert.ok(counted >= reference, `${counted} >= ${reference}`);
    // A staging leftover without a manifest and a stray file are counted too, never refused.
    fs.mkdirSync(path.join(root, ARCHIVE, `.${hex(9)}-1`, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(root, ARCHIVE, `.${hex(9)}-1`, 'assets/x.js'), 'x'.repeat(50));
    fs.writeFileSync(path.join(root, ARCHIVE, 'stray'), 'y'.repeat(7));
    assert.equal(assertClientPublicationCapacity(root, 0, options).uniqueAssetBytes, counted + 57);
});

test('an absent archive counts zero; invalid arguments still refuse', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-capacity-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const options = { reserveBytes: RESERVE, statfs: diskWithFree(100 * GIB) };
    assert.equal(assertClientPublicationCapacity(root, 0, options).uniqueAssetBytes, 0);
    assert.throws(() => assertClientPublicationCapacity(root, -1, options), /capacity_exceeded/);
    assert.throws(() => assertClientPublicationCapacity(root, 0, { reserveBytes: GIB }), /reserve_invalid/);
});
