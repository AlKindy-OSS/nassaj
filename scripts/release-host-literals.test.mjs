/**
 * ADR-265 D3 guard: no Debian-only Node, Python, global npm or library-directory literal in a non-test file under
 * scripts/ or server/, except the reviewed allowlist (D3 + amendment A1). Adding a file needs review.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { bundleOidControlCapsule, OID_CONTROL_COMPAT_ENTRY } from './lib/oid-control-bundle.mjs';
import { verifyOidCapsuleModuleClosure } from './server-build-atomic.mjs';

const root = path.resolve(import.meta.dirname, '..');
// A1.3: `/usr/lib/node_modules` (Debian's global npm root; fedora's is /usr/local/lib or user-owned) too.
const LITERAL = /\/usr\/bin\/node|\/usr\/bin\/python3\.13|\/usr\/lib\/python3\.13|x86_64-linux-gnu|\/usr\/lib\/node_modules/;

const DUAL_USE = 'dual-use production default; release callers pass the Node explicitly (A1.1)';
const HOOK_ITEM = 'production-only agent hook command, pinned by claude-hook-bundle-pin.js (A1.3)';

/** The D3 allowlist plus the A1.1 dual-use and A1.3 allowlist rows of ADR-265. Additions need review. */
const ALLOWLIST = Object.freeze({
    'scripts/lib/release-host-profile.mjs': 'the per-distro tables (D2)',
    'scripts/materialize-ci-pinned-node.sh': 'CI runner install of D1 candidate 2',
    'scripts/lib/release-runtime-recovery-installer.mjs': 'production-only systemd units',
    'scripts/release-runtime-cutover-recovery.mjs': 'production-only',
    'scripts/safe-restart.sh': 'production-only',
    'scripts/preview-safe-restart.sh': 'production-only',
    'scripts/operator-gate/export-allow-paths.mjs': 'production-only, comment',
    'scripts/lib/client-publication-isolation.mjs': DUAL_USE,
    'scripts/lib/pm2-singleton-observer.mjs': DUAL_USE,
    'scripts/run-release-database-rehearsal.sh': DUAL_USE,
    'server/assets/claude-hooks/model-secret-redact/native-entries.json': HOOK_ITEM,
    'server/assets/claude-hooks/model-secret-redact/settings-entry.json': HOOK_ITEM,
    'server/assets/claude-hooks/model-secret-redact/write-guard-entry.json': HOOK_ITEM,
    'server/services/model-redaction/claude-hook-bundle-pin.js': HOOK_ITEM,
    'server/services/model-redaction/claude-hook-drift.js': HOOK_ITEM,
    'server/services/isolation/codex-hook-trust.js': 'production-only hook wrapper format, incl. legacy V2334 matcher (A1.3)',
    'server/modules/providers/harness-update/claude-preflight.ts': 'production-only multi-path candidate list (A1.3)',
    'server/modules/workflow-supervisor/workflow-supervisor.service.template': 'production-only comment; @@NODE@@ substituted (A1.3)',
    'scripts/fixtures/initial-arm-fixture.mjs': 'fixture data: a descriptor string, never executed (A1.3)',
    'scripts/lib/release-build-isolation.c': 'in-namespace path by design; S4 maps the host Node to it (A1.3)',
    'server/services/isolation/provider-cage.js': 'production-only bwrap fallback in the global @openai/codex install (A1.3)',
    'scripts/update-lab/triple-namespace.sh': 'lab, under its own review: host npm check and in-namespace bind target (A1.3)',
});

/**
 * Not an allowlist: files a later ADR-265 stage converts (A1.4). Shrink-only: an entry that no longer
 * carries a literal fails, so it is removed when its stage lands; an entry outside A1_PENDING fails, so
 * the list cannot grow. It must be empty when S7 closes.
 */
const NOT_YET_CONVERTED = Object.freeze({});
/** The A1 snapshot; NOT_YET_CONVERTED may only be a subset of it. */
const A1_PENDING = Object.freeze(['scripts/lib/release-build-workspace.mjs', 'scripts/lib/release-green-record.fixture.mjs',
    'scripts/fixtures/pm2-supervisor-reconciliation-fixture.mjs', 'scripts/update-lab/provision-node.mjs',
    'scripts/update-lab/triple-rehearsal.mjs', 'scripts/update-lab/service-owner-probe.mjs',
    'scripts/update-lab/triple-namespace.sh', 'scripts/update-lab/bridge-namespace.sh',
    'scripts/update-lab/service-owner-root-lab.py', 'scripts/update-lab/service-owner-current-source-integrity.py']);

const isTestPath = file => /\.test\.[^/]+$/.test(file) || /(^|\/)__(tests|fixtures)__\//.test(file);

function walk(relative) {
    const found = [];
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
        const file = `${relative}/${entry.name}`;
        if (entry.isDirectory() && entry.name !== 'node_modules') found.push(...walk(file));
        else if (entry.isFile()) found.push(file);
    }
    return found;
}

/** Non-test files under scripts/ and server/ that carry a literal; the compiled capsule is checked through its sources. */
function literalFiles() {
    return [...walk('scripts'), ...walk('server')]
        .filter(file => !isTestPath(file) && file !== OID_CONTROL_COMPAT_ENTRY)
        .filter(file => LITERAL.test(fs.readFileSync(path.join(root, file), 'latin1')))
        .sort();
}

test('no Debian-only literal outside the allowlist and the shrink-only stage list', () => {
    const offenders = literalFiles().filter(file => !Object.hasOwn(ALLOWLIST, file) && !Object.hasOwn(NOT_YET_CONVERTED, file));
    assert.deepEqual(offenders, []);
});

test('every not-yet-converted entry still carries a literal (remove it when its stage lands)', () => {
    const found = new Set(literalFiles());
    assert.deepEqual(Object.keys(NOT_YET_CONVERTED).filter(file => !found.has(file)), []);
});

test('the allowlist is D3 plus A1 and every entry exists', () => {
    assert.equal(Object.keys(ALLOWLIST).length, 22);
    for (const file of Object.keys(ALLOWLIST)) assert.ok(fs.existsSync(path.join(root, file)), file);
});

test('the not-yet-converted list names a stage per entry and cannot grow past A1', () => {
    for (const [file, stage] of Object.entries(NOT_YET_CONVERTED)) {
        assert.match(stage, /^S[4-7]$/, file);
        assert.ok(A1_PENDING.includes(file), `${file} was not pending at A1; the list cannot grow`);
        assert.equal(Object.hasOwn(ALLOWLIST, file), false, file);
    }
});

test('dual-use callers name no literal; the default lives in the allowlisted dual-use modules only', () => {
    const found = new Set(literalFiles());
    for (const file of ['scripts/lib/release-database-contract.mjs', 'scripts/lib/client-publication-executor.mjs',
        'scripts/client-preview-from-oid.mjs', 'scripts/oid-control-capsule.source.mjs']) assert.equal(found.has(file), false, file);
});

test('the compiled capsule is exactly its scanned sources, so the source scan covers it', () => {
    const bundle = bundleOidControlCapsule(root, verifyOidCapsuleModuleClosure);
    assert.ok(bundle.bytes.equals(fs.readFileSync(path.join(root, OID_CONTROL_COMPAT_ENTRY))), 'capsule is stale');
    for (const source of bundle.sources) assert.ok(source.path.startsWith('scripts/'), source.path);
});

test('A1.3: the guard catches a /usr/lib/node_modules literal, and only the reviewed files carry one', () => {
    assert.match("const BWRAP = '/usr/lib/node_modules/@openai/codex/x';", LITERAL);
    const carriers = literalFiles().filter(file => /\/usr\/lib\/node_modules/.test(fs.readFileSync(path.join(root, file), 'latin1')));
    assert.deepEqual(carriers, ['scripts/update-lab/triple-namespace.sh', 'server/services/isolation/provider-cage.js']);
});
