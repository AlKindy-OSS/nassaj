import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { hashTree, hashTreesInParallel } from './source-update-tree-identity.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Names whose localeCompare order differs from a byte sort (case, accents, digits, Arabic). */
function awkwardTree() {
    const root = mkdtempSync(path.join(os.tmpdir(), 'nassaj-tree-identity-'));
    for (const name of ['b.txt', 'B.txt', 'a.txt', 'é.txt', 'e.txt', '10.txt', '9.txt', 'ملف.txt', '_x', '.hidden']) {
        writeFileSync(path.join(root, name), name);
    }
    mkdirSync(path.join(root, 'Dir', 'nested'), { recursive: true });
    writeFileSync(path.join(root, 'Dir', 'nested', 'z'), 'z');
    writeFileSync(path.join(root, 'exec.sh'), '#!/bin/sh\n');
    chmodSync(path.join(root, 'exec.sh'), 0o755);
    symlinkSync('Dir/nested/z', path.join(root, 'link-in-tree'));
    return root;
}

test('ADR-252 S1 (L1): a worker digest equals the main-thread hashTree digest, byte for byte', async () => {
    const root = awkwardTree();
    try {
        const trees = { awkward: root, scripts: path.resolve(HERE, '..') };
        const parallel = await hashTreesInParallel(trees);
        for (const [name, directory] of Object.entries(trees)) {
            assert.deepEqual(parallel[name], hashTree(directory), `${name} worker digest differs`);
        }
        assert.deepEqual(Object.keys(parallel).sort(), ['awkward', 'scripts']);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ADR-252 S1: a worker refuses what hashTree refuses (escaping symlink), never a partial digest', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'nassaj-tree-identity-escape-'));
    try {
        symlinkSync('/etc/hostname', path.join(root, 'escape'));
        assert.throws(() => hashTree(root), /escapes its tree/);
        await assert.rejects(hashTreesInParallel({ escape: root }), /escapes its tree/);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ADR-252 S1: an empty selection hashes nothing', async () => {
    assert.deepEqual(await hashTreesInParallel({}), {});
});

// ── qa-critic S1 conditions M1, M2, L1: every child failure ends in a full hash or a throw ──

/** A child that is not the hasher, run by the same node binary. */
const fakeChild = (source) => [process.execPath, '-e', source];
function recorder() {
    const warnings = [];
    const fallbacks = [];
    return { warnings, fallbacks, options: { logger: { warn: (...args) => warnings.push(args.join(' ')) },
        onFallback: (reason) => fallbacks.push(reason) } };
}

for (const [label, childCommand, locale] of [
    ['exits 0 with no output', fakeChild(''), undefined],
    ['exits 1 with no output', fakeChild('process.exit(1)'), undefined],
    ['prints non-JSON', fakeChild('process.stdout.write("not json\\n")'), undefined],
    ['reports a collation locale mismatch', undefined, 'xx-NOT-A-LOCALE'],
]) {
    test(`M2: a hash child that ${label} falls back to a full hash, warns once and reports it (L1)`, async () => {
        const root = awkwardTree();
        try {
            const seen = recorder();
            const trees = { a: root, b: path.join(root, 'Dir') };
            const result = await hashTreesInParallel(trees, { ...seen.options, childCommand, locale });
            assert.deepEqual(result, { a: hashTree(root), b: hashTree(path.join(root, 'Dir')) }, 'never a missing digest');
            assert.equal(seen.warnings.length, 1);
            assert.equal(seen.fallbacks.length, 1);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });
}

test('M1: a hash child past its timeout is killed and the hash throws, with no fallback', async () => {
    const root = awkwardTree();
    try {
        const seen = recorder();
        const started = Date.now();
        await assert.rejects(hashTreesInParallel({ a: root }, {
            ...seen.options, childCommand: fakeChild('setTimeout(() => {}, 60000)'), timeoutMs: 300,
        }), /Tree hash child timed out/);
        assert.ok(Date.now() - started < 10_000, 'killed near its timeout, not after the child chose to exit');
        assert.deepEqual(seen.fallbacks, []);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('L1: a working child reports no fallback and logs nothing', async () => {
    const root = awkwardTree();
    try {
        const seen = recorder();
        assert.deepEqual(await hashTreesInParallel({ a: root }, seen.options), { a: hashTree(root) });
        assert.deepEqual({ warnings: seen.warnings, fallbacks: seen.fallbacks }, { warnings: [], fallbacks: [] });
    } finally { rmSync(root, { recursive: true, force: true }); }
});
