/**
 * ADR-257 S5 (D2): the stat fingerprint of a tree. It must notice every ordinary
 * write below the root, ignore a rename of the root itself, carry the kernel
 * boot id, and come out of `hashTree(dir, { withStat: true })` without changing
 * the content digest by a single byte.
 */
import assert from 'node:assert/strict';
import {
    chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { TREE_STAT_SCHEMA, hashTree, hashTreesInParallel, readBootId, statTree } from './source-update-tree-identity.mjs';

/** A small tree with a nested directory, an executable and an in-tree link; mutations wait one tick. */
async function sampleTree() {
    const parent = mkdtempSync(path.join(os.tmpdir(), 'nassaj-tree-stat-'));
    const root = path.join(parent, 'node_modules');
    mkdirSync(path.join(root, 'pkg', 'lib'), { recursive: true });
    writeFileSync(path.join(root, 'pkg', 'index.js'), 'module.exports = 1;\n');
    writeFileSync(path.join(root, 'pkg', 'lib', 'a.js'), 'a');
    writeFileSync(path.join(root, 'pkg', 'lib', 'b.js'), 'b');
    writeFileSync(path.join(root, 'ملف.txt'), 'arabic name');
    symlinkSync('pkg/lib/a.js', path.join(root, 'link'));
    // Coarse kernel clocks tick every few ms: a mutation in the same tick could keep every timestamp.
    await sleep(30);
    return { parent, root, cleanup: () => rmSync(parent, { recursive: true, force: true }) };
}

const MUTATIONS = {
    'a same-size edit': (root) => writeFileSync(path.join(root, 'pkg', 'lib', 'a.js'), 'z'),
    'a back-dated mtime': (root) => {
        const file = path.join(root, 'pkg', 'index.js');
        writeFileSync(file, 'module.exports = 2;\n');
        utimesSync(file, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    },
    'an added file': (root) => writeFileSync(path.join(root, 'pkg', 'lib', 'c.js'), 'c'),
    'a removed file': (root) => unlinkSync(path.join(root, 'pkg', 'lib', 'b.js')),
    'a replaced file (rename over)': (root) => {
        writeFileSync(path.join(root, 'pkg', 'replacement'), 'b');
        renameSync(path.join(root, 'pkg', 'replacement'), path.join(root, 'pkg', 'lib', 'b.js'));
    },
    'a chmod': (root) => chmodSync(path.join(root, 'pkg', 'index.js'), 0o755),
    'a retargeted link': (root) => {
        unlinkSync(path.join(root, 'link'));
        symlinkSync('pkg/lib/b.js', path.join(root, 'link'));
    },
};

for (const [name, mutate] of Object.entries(MUTATIONS)) {
    test(`ADR-257 S5: the fingerprint detects ${name}`, async () => {
        const tree = await sampleTree();
        try {
            const before = statTree(tree.root);
            mutate(tree.root);
            const after = statTree(tree.root);
            assert.notEqual(after.sha256, before.sha256, `${name} left the fingerprint unchanged`);
        } finally { tree.cleanup(); }
    });
}

test('ADR-257 S5: the fingerprint ignores a rename of the root (finding 8)', async () => {
    const tree = await sampleTree();
    try {
        const before = statTree(tree.root);
        const moved = path.join(tree.parent, 'node_modules.previous');
        renameSync(tree.root, moved);
        const after = statTree(moved);
        assert.equal(after.sha256, before.sha256);
        assert.equal(after.entries, before.entries);
    } finally { tree.cleanup(); }
});

test('ADR-257 S5: the fingerprint shape — schema, entries below the root, max change time, boot id', async () => {
    const tree = await sampleTree();
    try {
        const fingerprint = statTree(tree.root);
        assert.equal(fingerprint.schema, TREE_STAT_SCHEMA);
        assert.equal(fingerprint.schema, 'nassaj-tree-stat/v1');
        assert.match(fingerprint.sha256, /^[0-9a-f]{64}$/);
        // pkg, pkg/index.js, pkg/lib, pkg/lib/a.js, pkg/lib/b.js, ملف.txt, link — the root itself is left out.
        assert.equal(fingerprint.entries, 7);
        assert.match(fingerprint.maxCtimeNs, /^[1-9][0-9]*$/, 'nanoseconds as a decimal string');
        assert.equal(fingerprint.bootId, readBootId());
        assert.match(fingerprint.bootId, /^[0-9a-f-]{36}$/);
    } finally { tree.cleanup(); }
});

test('ADR-257 S5: an unreadable boot id is carried as null, never invented', async () => {
    const tree = await sampleTree();
    try {
        assert.equal(readBootId(path.join(tree.parent, 'no-such-boot-id')), null);
        assert.equal(statTree(tree.root, { bootIdFile: path.join(tree.parent, 'no-such-boot-id') }).bootId, null);
    } finally { tree.cleanup(); }
});

test('ADR-257 S5: hashTree withStat keeps the digest byte-identical and yields the stat-walk fingerprint', async () => {
    const tree = await sampleTree();
    try {
        const plain = hashTree(tree.root);
        const withStat = hashTree(tree.root, { withStat: true });
        assert.deepEqual({ sha256: withStat.sha256, files: withStat.files }, plain);
        assert.deepEqual(Object.keys(plain).sort(), ['files', 'sha256'], 'without the option the shape is unchanged');
        assert.deepEqual(withStat.fingerprint, statTree(tree.root), 'one pass gives what a second stat-only walk gives');
    } finally { tree.cleanup(); }
});

test('ADR-257 S5: the parallel hash returns the fingerprint only for the trees that ask for it', async () => {
    const tree = await sampleTree();
    try {
        const digests = await hashTreesInParallel({ nodeModules: tree.root, other: tree.root },
            { withStat: ['nodeModules'] });
        assert.deepEqual(digests.other, hashTree(tree.root));
        assert.deepEqual(digests.nodeModules, hashTree(tree.root, { withStat: true }));
    } finally { tree.cleanup(); }
});
