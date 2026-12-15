/**
 * ADR-257 §1 "Readers of the live `node_modules` identity" (S8).
 *
 * INVENTORY GUARD. The exact search rule, applied by `readerFiles()` below:
 *   files = `git ls-files -- scripts server shared`, extension .js/.mjs/.cjs/.ts,
 *           minus tests (a `.test.` name, or a `tests/` or `__tests__/` directory);
 *   a file is a reader when its text
 *     (a) contains `runtimeDependenciesSha256`, or
 *     (b) calls one of hashTree, hashTreesInParallel, hashActivationTrees,
 *         hashOidPairDependencyTree, hashDependencyTreeV2, hashCandidateTrees,
 *         proveCarriedByHash — the regex `\b<name>\s*\(` — AND contains
 *         `node_modules` or `nodeModules`.
 * The found set must equal READERS exactly, in both directions: a new reader
 * fails until it is classified here (and in the ADR table), and a classified
 * file that stops matching fails until it is removed. The rule must also find
 * the ADR's anchor readers, so an empty or broken search cannot pass.
 *
 * The local-source readers are excluded by condition 2 (a `localSource`
 * manifest never carries); the tests below show that a carried state given to
 * them fails closed.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { planDependencyCarry } from './dependency-carry.mjs';
import { hashTree } from './source-update-tree-identity.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HASH_CALL = /\b(hashTree|hashTreesInParallel|hashActivationTrees|hashOidPairDependencyTree|hashDependencyTreeV2|hashCandidateTrees|proveCarriedByHash)\s*\(/;
const NOT_A_TEST = (file) => !/\.test\.|(^|\/)(tests|__tests__)\//.test(file);

const CHANGED_S8 = 'changed (S8): carried name checked by the carry proofs';
const CHANGED_S10 = 'changed (S10): upgrade-path gate legs for a carried receipt';
const EXCLUDED = 'unchanged, excluded: condition 2 refuses carry for a localSource candidate';
const SEAL = 'unchanged: the seal means "built against"; the live-generation record means "installed"';
const OID_FAIL_CLOSED = 'unchanged, fail closed: OID/local-main flow; local-main never carries (condition 2)';
const CANDIDATE_ONLY = 'unaffected: hashes a candidate it builds or adopts, never the live tree';
const LAB = 'lab or fixture tooling, not a production reader';

/** Every file the rule finds, with its ADR-257 decision. */
const READERS = Object.freeze({
    'scripts/lib/source-update-activation.mjs': CHANGED_S8,
    'scripts/lib/dependency-carry.mjs': CHANGED_S8,
    'server/routes/system.js': CHANGED_S8,
    'server/services/update-maintenance-gate.js': CHANGED_S8,
    'scripts/lib/upgrade-path-probe.mjs': CHANGED_S10,
    'scripts/lib/local-source-recovery-mode.mjs': EXCLUDED,
    'scripts/local-source-manual-rollback.mjs': EXCLUDED,
    'scripts/local-source-recovery-reconcile.mjs': EXCLUDED,
    'scripts/local-source-recovery-operator.mjs': 'unaffected: captures actualTrees from the live trees, no receipt',
    'scripts/local-source-recovery-candidate.mjs': EXCLUDED,
    'scripts/lib/local-source-bootstrap-ticket.mjs': 'unchanged: needs the dependency-seal-mismatch exception after a carry',
    'scripts/lib/local-recovery-consumer-verification.mjs': 'unaffected: hashes the live server tree only',
    'scripts/server-build-atomic.mjs': SEAL,
    'server/services/local-preview-server-control.js': OID_FAIL_CLOSED,
    'scripts/oid-control-capsule.source.mjs': OID_FAIL_CLOSED,
    'scripts/oid-control-capsule.mjs': OID_FAIL_CLOSED,
    'scripts/lib/oid-dependency-candidate.mjs': OID_FAIL_CLOSED,
    'scripts/oid-update-candidate.mjs': OID_FAIL_CLOSED,
    'scripts/source-update-candidate.mjs': CANDIDATE_ONLY,
    'server/services/update-prestage-tree-hasher.js': CANDIDATE_ONLY,
    'scripts/fixtures/client-publication-connected-runner.mjs': LAB,
    'scripts/update-lab/activation-timing-lab.mjs': LAB,
    'scripts/update-lab/bootstrap-qualification.fixture.mjs': LAB,
    'scripts/update-lab/bootstrap-old-admission-child.mjs': LAB,
    'scripts/update-lab/bridge-rehearsal.mjs': LAB,
    'scripts/update-lab/local-source-recovery-child.mjs': LAB,
    'scripts/update-lab/local-source-recovery-fixture.mjs': LAB,
    'scripts/update-lab/local-source-recovery-rehearsal.mjs': LAB,
    'scripts/update-lab/triple-native-probe.mjs': LAB,
    'scripts/update-lab/triple-rehearsal.mjs': LAB,
});

/** The rule in the header, verbatim. */
function readerFiles() {
    const tracked = execFileSync('git', ['ls-files', '-z', '--', 'scripts', 'server', 'shared'], { cwd: REPO, encoding: 'utf8' })
        .split('\0').filter((file) => /\.(m?js|cjs|ts)$/.test(file) && NOT_A_TEST(file));
    return tracked.filter((file) => {
        const text = readFileSync(path.join(REPO, file), 'utf8');
        return text.includes('runtimeDependenciesSha256') || (HASH_CALL.test(text) && /node_modules|nodeModules/.test(text));
    }).sort();
}

test('S8 inventory guard: the readers of the live node_modules identity are exactly the classified set', () => {
    const found = readerFiles();
    for (const anchor of ['scripts/lib/source-update-activation.mjs', 'server/services/update-maintenance-gate.js',
        'scripts/server-build-atomic.mjs', 'scripts/lib/local-source-recovery-mode.mjs']) {
        assert.ok(found.includes(anchor), `the rule must find the ADR anchor reader ${anchor}`);
    }
    assert.deepEqual(found.filter((file) => !Object.hasOwn(READERS, file)), [], 'unclassified reader: classify it in ADR-257 §1 and here');
    assert.deepEqual(Object.keys(READERS).filter((file) => !found.includes(file)).sort(), [], 'classified file no longer matches');
});

/** Load a module's text with its relative imports pinned to absolute URLs, plus extra exports. */
async function loadWithExports(relative, imports, exported) {
    const file = path.join(REPO, relative);
    let source = readFileSync(file, 'utf8');
    for (const specifier of imports) {
        source = source.replace(`'${specifier}'`, JSON.stringify(pathToFileURL(path.resolve(path.dirname(file), specifier)).href));
    }
    source = source.replace('if (process.argv[1] && fileURLToPath(import.meta.url)', 'if (false && fileURLToPath(import.meta.url)');
    return import(`data:text/javascript;base64,${Buffer.from(`${source}\nexport { ${exported.join(', ')} };\n`).toString('base64')}`);
}

/** A live root in the state a carry leaves: server and client at target, node_modules still the previous tree. */
function carriedLiveRoot(t) {
    const root = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'nassaj-carry-readers-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const [directory, content] of [['dist', 'client'], ['dist-server', 'server'], ['node_modules', 'carried']]) {
        mkdirSync(path.join(root, directory));
        writeFileSync(path.join(root, directory, 'marker.txt'), content);
    }
    const trees = { client: hashTree(path.join(root, 'dist')), server: hashTree(path.join(root, 'dist-server')),
        nodeModules: { sha256: 'e'.repeat(64), files: 1 } }; // the candidate's own, never installed
    return { root, trees, carried: hashTree(path.join(root, 'node_modules')) };
}

test('S8 local-source readers: condition 2 refuses carry for a localSource candidate (manual rollback, reconcile, recovery)', () => {
    const plan = planDependencyCarry({ env: {}, updateMode: 'release', manifest: { localSource: { oid: 'a'.repeat(40) } } });
    assert.deepEqual(plan, { carry: false, reason: 'local_source' });
});

test('S8 local-source recovery verifyTrees: a carried live node_modules fails closed (runtime_tree_changed)', async (t) => {
    const { verifyTrees } = await loadWithExports('scripts/lib/local-source-recovery-mode.mjs',
        ['./source-update-tree-identity.mjs'], ['verifyTrees']);
    const live = carriedLiveRoot(t);
    assert.throws(() => verifyTrees(live.root, { trees: live.trees, releaseCommit: 'a'.repeat(40) }),
        /local_recovery_mode_runtime_tree_changed/);
});

test('S8 local-source reconcile: a carried activation receipt fails closed (rollback_receipt_changed)', async (t) => {
    const { rollbackEvidence } = await loadWithExports('scripts/local-source-recovery-reconcile.mjs',
        ['./lib/source-update-tree-identity.mjs', './local-source-recovery-operator.mjs'], ['rollbackEvidence']);
    const live = carriedLiveRoot(t);
    const transactionId = 'update-local-carry';
    const control = path.join(live.root, '.git', 'nassaj-source-update');
    const candidate = path.join(control, 'candidates', transactionId);
    mkdirSync(candidate, { recursive: true });
    const sha = (value) => createHash('sha256').update(value).digest('hex');
    const actualTrees = { client: live.trees.client, server: live.trees.server, nodeModules: live.carried };
    const journal = '{}';
    writeFileSync(path.join(control, 'journal.json'), journal, { mode: 0o600 });
    const receipt = JSON.stringify({ schemaVersion: 1, txId: transactionId, state: 'rolled_back',
        previous: { client: actualTrees.client, server: actualTrees.server },
        steps: { client: { state: 'rolled_back', previous: actualTrees.client }, server: { state: 'rolled_back', previous: actualTrees.server } },
        carried: { nodeModules: { ...live.carried } } });
    writeFileSync(path.join(candidate, 'activation-receipt.json'), receipt, { mode: 0o600 });
    const context = { root: live.root, packet: { journalSha256: sha(journal), rollbackReceiptSha256: sha(receipt) },
        original: { packet: { operationBinding: { transactionId, previousRuntime: { actualTrees } } } } };
    const readGate = () => ({ state: 'OPEN', gateClosed: false, degraded: null, databaseState: 'PRE_CANDIDATE',
        recovery: 'ROLLED_BACK', phase: null, oidAdmissionIntentPending: false, transactionId: null });
    assert.throws(() => rollbackEvidence(context, readGate), /local_recovery_reconcile_rollback_receipt_changed/);
});
