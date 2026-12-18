/**
 * ADR-265 S3 + A1: release callers hand the verified release Node to dual-use code explicitly; with no
 * Node argument every dual-use site keeps its pre-S3 (8ae99a4e9) production command.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { releaseHostProfile, verifiedReleaseNode } from './lib/release-host-profile.mjs';
import { rehearsalNodeArguments } from './lib/release-database-contract.mjs';
import { clientBuildSandboxInvocation, clientTypecheckCommand, runIsolatedClientBuild } from './lib/client-publication-isolation.mjs';
import { leaseHolderArguments } from './lib/pm2-singleton-observer.mjs';
import { oidNativeProbeNodeAccepted } from './oid-control-capsule.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASE = '8ae99a4e9';
const HELPER = path.join(ROOT, 'scripts/run-release-database-rehearsal.sh');
const TEMP = process.env.TMPDIR || '/var/tmp';
const releaseNode = verifiedReleaseNode();
const profileNode = releaseNode.path, nodeSha = releaseNode.sha256;
const onDebian = releaseHostProfile().key === 'debian-x86_64';
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const nodeVersion = execFileSync(profileNode, ['-v'], { encoding: 'utf8' }).trim();
const baseSource = file => execFileSync('/usr/bin/git', ['-C', ROOT, 'show', `${BASE}:${file}`], { encoding: 'utf8' });
const source = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** The dual-use modules A1.1 names; they ship to every node and must not reach the profile. */
const DUAL_USE = ['scripts/lib/client-publication-executor.mjs', 'scripts/client-preview-from-oid.mjs',
    'scripts/lib/client-publication-isolation.mjs', 'scripts/lib/pm2-singleton-observer.mjs',
    'scripts/lib/release-database-contract.mjs'];
const ORCHESTRATORS = ['scripts/release.mjs', 'scripts/release-green-worker.mjs', 'scripts/lib/release-remote.mjs'];
const DUAL_USE_CALL = /\b(publishDevClient|buildClientPreviewFromOid|runIsolatedClientBuild|clientBuildSandboxInvocation|withPm2SingletonLease|runOidTripleNativeProbe|rehearseIsolatedRuntimeMigration)\s*\(/g;

function scratch(t, prefix) {
    const root = fs.mkdtempSync(path.join(TEMP, prefix));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

/** Relative ESM import closure of a module (the walker the update bundle uses). */
function importClosure(entry) {
    const pattern = /(?:\b(?:import|export)\s+(?:[^'";]*?\s+from\s+)?|\bimport\s*\()(['"])(\.\.?\/[^'"]+)\1/g;
    const seen = new Set(), pending = [path.join(ROOT, entry)];
    while (pending.length) {
        const file = pending.pop();
        if (seen.has(file) || !fs.existsSync(file)) continue;
        seen.add(file);
        for (const match of fs.readFileSync(file, 'utf8').matchAll(pattern)) pending.push(path.resolve(path.dirname(file), match[2]));
    }
    return [...seen].map(file => path.relative(ROOT, file));
}

/** A runtime, database directory, migration entry and node_modules the helper accepts. */
function rehearsalFixture(t) {
    const root = scratch(t, 'rehearsal-node-');
    const runtime = path.join(root, 'runtime'), databaseDirectory = path.join(root, 'rehearsal');
    const nodeModules = path.join(root, 'node_modules');
    for (const directory of [runtime, databaseDirectory, nodeModules]) fs.mkdirSync(directory, { mode: 0o700 });
    const database = path.join(databaseDirectory, 'database.sqlite');
    fs.writeFileSync(database, '', { mode: 0o600 });
    const entry = path.join(runtime, 'migration.mjs');
    fs.writeFileSync(entry, "console.log(JSON.stringify({ execPath: process.execPath, version: process.version }));\n", { mode: 0o600 });
    return { root, args: [runtime, databaseDirectory, entry, database, nodeModules] };
}

/** Run the helper traced (bash -x) in the same user and mount namespace the contract uses. */
function runHelper(args) {
    return spawnSync('/usr/bin/unshare', ['--user', '--map-root-user', '--mount', '--net', '--fork', '--',
        '/usr/bin/bash', '-x', HELPER, ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
}
const mounted = result => /(^|\n)\+* *\/usr\/bin\/mount /.test(result.stderr);
const execTrace = node => new RegExp(`\\+ exec ${node.replaceAll('/', '\\/')} --permission --allow-addons `);

test('rehearsal helper: no Node pair keeps the pre-S3 exec of /usr/bin/node', t => {
    assert.match(baseSource('scripts/run-release-database-rehearsal.sh'), /^exec \/usr\/bin\/node --permission --allow-addons \\$/m);
    const result = runHelper(rehearsalFixture(t).args);
    assert.match(result.stderr, execTrace('/usr/bin/node'));
    if (onDebian) assert.equal(result.status, 0, result.stderr);
});

test('rehearsal helper: a verified Node pair is exec-ed (Debian: /usr/bin/node)', t => {
    const result = runHelper([...rehearsalFixture(t).args, profileNode, nodeSha]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(mounted(result), 'a valid call reaches the mounts');
    const observed = JSON.parse(result.stdout.trim().split('\n').at(-1));
    assert.equal(observed.execPath, profileNode);
    assert.equal(observed.version, nodeVersion);
    assert.match(result.stderr, execTrace(profileNode));
    if (onDebian) assert.equal(profileNode, '/usr/bin/node');
});

test('rehearsal helper refuses a bad or half 6th/7th pair before any mount', t => {
    const { root, args } = rehearsalFixture(t);
    const userCopy = path.join(root, 'node-user');
    fs.copyFileSync(profileNode, userCopy); fs.chmodSync(userCopy, 0o755);
    const groupWritable = path.join(root, 'node-group-writable');
    fs.copyFileSync(profileNode, groupWritable); fs.chmodSync(groupWritable, 0o775);
    const link = path.join(root, 'node-link');
    fs.symlinkSync(profileNode, link);
    const cases = [
        ['path without hash', [profileNode]],
        ['hash without path', ['', nodeSha]],
        ['relative', [profileNode.slice(1), nodeSha]],
        ['symlinked', [link, nodeSha]],
        // Under --map-root-user this user-owned copy shows as uid 0; the uid_map translation refuses it.
        ['non-root', [userCopy, sha(userCopy)]],
        ['group-writable', [groupWritable, sha(groupWritable)]],
        ['wrong-hash', [profileNode, 'a'.repeat(64)]],
        ['malformed hash', [profileNode, nodeSha.toUpperCase()]],
    ];
    const reasons = {};
    for (const [name, extra] of cases) {
        const result = runHelper([...args, ...extra]);
        assert.notEqual(result.status, 0, `${name} must exit non-zero`);
        assert.equal(mounted(result), false, `${name} must fail before any mount`);
        reasons[name] = /rehearsal_node_invalid:([a-z0-9]+)/.exec(result.stderr)?.[1] ?? null;
    }
    assert.deepEqual(reasons, { 'path without hash': 'argument', 'hash without path': 'argument', relative: 'argument',
        symlinked: 'symlink', 'non-root': 'owner', 'group-writable': 'mode', 'wrong-hash': 'sha256', 'malformed hash': 'argument' });
});

test('contract: no Node options keep the pre-S3 helper argv; a pair is passed; one alone is refused', () => {
    assert.match(baseSource('scripts/lib/release-database-contract.mjs'), /isolationHelper, runtimeRoot, databaseDirectory, entryReal, database, nodeModulesRoot\], \{/);
    assert.deepEqual(rehearsalNodeArguments({}), []);
    assert.deepEqual(rehearsalNodeArguments({ nodeExecutable: profileNode, nodeSha256: nodeSha }), [profileNode, nodeSha]);
    assert.throws(() => rehearsalNodeArguments({ nodeExecutable: profileNode }), /database_migration_node_invalid/);
    assert.throws(() => rehearsalNodeArguments({ nodeSha256: nodeSha }), /database_migration_node_invalid/);
});

test('tsc step: the default is the pre-S3 command in the executor and the OID preview', () => {
    const expected = { command: '/usr/bin/node', args: [path.join('/r', 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', path.join('/s', 'tsconfig.preview.json')] };
    assert.match(baseSource('scripts/lib/client-publication-executor.mjs'),
        /commands: \[\{ command: '\/usr\/bin\/node', args: \[path\.join\(root, 'node_modules\/typescript\/bin\/tsc'\), '--noEmit', '-p', path\.join\(sourceRoot, 'tsconfig\.preview\.json'\)\] \}/);
    assert.match(baseSource('scripts/client-preview-from-oid.mjs'),
        /commands: \[\{ command: '\/usr\/bin\/node', args: \[path\.join\(root, 'node_modules\/typescript\/bin\/tsc'\), '--noEmit', '-p', path\.join\(options\.sourceRoot, 'tsconfig\.preview\.json'\)\] \}/);
    assert.deepEqual(clientTypecheckCommand('/r', '/s'), expected);
    assert.deepEqual(clientTypecheckCommand('/r', '/s', profileNode), { ...expected, command: profileNode });
    assert.match(source('scripts/lib/client-publication-executor.mjs'), /nodeExecutable: options\.nodeExecutable, commands: \[clientTypecheckCommand\(root, sourceRoot, options\.nodeExecutable\)/);
    assert.match(source('scripts/client-preview-from-oid.mjs'), /nodeExecutable: options\.nodeExecutable,\s+commands: \[clientTypecheckCommand\(root, options\.sourceRoot, options\.nodeExecutable\)/);
});

test('lease holder: the default is the pre-S3 flock argv', () => {
    assert.match(baseSource('scripts/lib/pm2-singleton-observer.mjs'), /\['-x', '-n', '-E', '75', '-F', '\/proc\/self\/fd\/3', '\/usr\/bin\/node', '-e', holderProgram\]/);
    assert.deepEqual(leaseHolderArguments('P'), ['-x', '-n', '-E', '75', '-F', '/proc/self/fd/3', '/usr/bin/node', '-e', 'P']);
    assert.deepEqual(leaseHolderArguments('P', profileNode), ['-x', '-n', '-E', '75', '-F', '/proc/self/fd/3', profileNode, '-e', 'P']);
});

test('capsule native probe: the default is the pre-S3 /usr/ rule (no major check); explicit means equality', () => {
    assert.match(baseSource('scripts/oid-control-capsule.source.mjs'), /if \(!nodeBinary\.startsWith\('\/usr\/'\) \|\| realpathSync\(dependencies\)/);
    assert.equal(oidNativeProbeNodeAccepted('/usr/bin/node'), true);
    assert.equal(oidNativeProbeNodeAccepted('/usr/lib/node-22/bin/node'), true);
    assert.equal(oidNativeProbeNodeAccepted('/home/user/.local/opt/node24/bin/node'), false);
    assert.equal(oidNativeProbeNodeAccepted(profileNode, profileNode), true);
    assert.equal(oidNativeProbeNodeAccepted('/usr/bin/node-22', profileNode), false);
});

test('client build sandbox: the default bwrap argv is byte-identical to pre-S3; Node inside reports the given version', async t => {
    const root = scratch(t, 'client-node-flow-');
    const [src, dependencies, output, work] = ['source', 'dependencies', 'output', 'scratch'].map(name => {
        const directory = path.join(root, name); fs.mkdirSync(directory); return directory;
    });
    const options = { sourceRoot: src, dependenciesRoot: dependencies, outputRoot: output, scratchRoot: work, timeoutMs: 20000 };
    const program = `require('fs').writeFileSync(${JSON.stringify(path.join(output, 'version'))}, process.version)`;
    const commands = [{ command: profileNode, args: ['-e', program] }];
    assert.match(baseSource('scripts/lib/client-publication-isolation.mjs'), /args\.push\('--chdir', source, '--', '\/usr\/bin\/node', '--input-type=module', '-e', SUPERVISOR, JSON\.stringify\(commands\)\);/);
    const fallback = clientBuildSandboxInvocation({ ...options, commands });
    assert.deepEqual(fallback.args, ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--cap-drop', 'ALL',
        '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
        '--symlink', 'usr/lib64', '/lib64', '--dev', '/dev', '--proc', '/proc',
        '--ro-bind', src, src, '--ro-bind', dependencies, dependencies,
        '--bind', output, output, '--bind', work, '/tmp', '--dir', '/empty-home',
        '--chdir', src, '--', '/usr/bin/node', '--input-type=module', '-e', fallback.args.at(-2), fallback.args.at(-1)]);
    const explicit = clientBuildSandboxInvocation({ ...options, commands, nodeExecutable: profileNode });
    assert.deepEqual(explicit.args, fallback.args.map(value => (value === '/usr/bin/node' ? profileNode : value)));
    assert.throws(() => clientBuildSandboxInvocation({ ...options, commands, nodeExecutable: 'usr/bin/node' }), /client_build_node_invalid/);
    await runIsolatedClientBuild({ ...options, commands, nodeExecutable: profileNode });
    assert.equal(fs.readFileSync(path.join(output, 'version'), 'utf8'), nodeVersion);
    assert.equal(Number(/^v(\d+)\./.exec(nodeVersion)[1]), 24);
});

test('dual-use modules do not reach release-host-profile.mjs through their import closure', () => {
    for (const entry of DUAL_USE) {
        assert.deepEqual(importClosure(entry).filter(file => file.endsWith('release-host-profile.mjs')), [], entry);
    }
    // The capsule re-exports the profile for the packaged lab probe (S2); the native probe never calls it.
    const capsule = source('scripts/oid-control-capsule.source.mjs');
    const probe = capsule.slice(capsule.indexOf('export function oidNativeProbeNodeAccepted'), capsule.indexOf('export function inspectOidTripleGenerationPlan'));
    assert.ok(probe.length > 0);
    assert.doesNotMatch(probe, /releaseHostProfile/);
    assert.doesNotMatch(capsule, /^import \{[^}]*releaseHostProfile/m);
});

test('release orchestrators never reach a dual-use entry without an explicit Node', () => {
    const calls = [];
    for (const file of new Set(ORCHESTRATORS.flatMap(importClosure))) {
        if (DUAL_USE.includes(file)) continue;
        const text = source(file);
        for (const match of text.matchAll(DUAL_USE_CALL)) {
            if (/function\s*$/.test(text.slice(0, match.index))) continue;
            calls.push({ file, call: match[1], explicit: /nodeExecutable/.test(text.slice(match.index, match.index + 600)) });
        }
    }
    assert.deepEqual(calls.filter(call => !call.explicit), []);
});
