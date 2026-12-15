/**
 * ADR-257 S7 (D1): the dependency key the candidate builder seals into its
 * manifest, and the server tree's `dependency-carry/v1` declaration. Nothing
 * decides on either yet (S8), so a `null` key here only means "never carried".
 *
 * Known limit (ADR-257 D1): a lifecycle script that reads another tracked file
 * through `fs` is not seen by the key. Such a file must be imported statically
 * by the lifecycle script, or added to an explicit extra-inputs list here and in
 * dependency-key.mjs. Today's two postinstall scripts read no tracked file.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    DEPENDENCY_KEY_SCHEMA, INSTALL_RECIPE, NPM_INSTALL_CONFIG_DEFAULTS, computeDependencyKey, dependencyKeyInputs,
    readNpmInstallConfig, sealDependencyKey,
} from './dependency-key.mjs';
import { oidPairDependencyContract } from '../oid-control-capsule.mjs';
import { SERVER_UPDATE_CAPABILITIES, serverReleaseProvenance } from '../server-build-atomic.mjs';
import { buildSourceUpdateCandidate } from '../source-update-candidate.mjs';

const REPO = path.resolve(import.meta.dirname, '../..');
const LIFECYCLE_FILES = ['scripts/fix-node-pty.js', 'scripts/patch-codex-sdk-image-only.mjs'];
const RUNTIME = Object.freeze({
    nodeVersion: 'v22.12.0', nodeModuleAbi: '127', napi: '9', platform: 'linux', arch: 'x64',
    npmVersion: '11.16.0', nodeBinarySha256: 'a'.repeat(64), npmCliSha256: 'b'.repeat(64),
});
const LIBC = '2.41';
const NPM_CONFIG = Object.freeze({ ...NPM_INSTALL_CONFIG_DEFAULTS });
const roots = [];

test.after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** A source root holding the given repo-relative files. */
function sourceRoot(files) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'nassaj-dependency-key-'));
    roots.push(root);
    for (const [name, bytes] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        writeFileSync(path.join(root, name), bytes);
    }
    return root;
}

/** The install inputs of the working tree, with optional per-file overrides. */
function currentInputs(overrides = {}) {
    const files = Object.fromEntries(['package.json', 'package-lock.json', ...LIFECYCLE_FILES]
        .map(name => [name, readFileSync(path.join(REPO, name))]));
    return sourceRoot({ ...files, ...overrides });
}

function gitShow(ref, name) {
    const result = spawnSync('git', ['show', `${ref}:${name}`], { cwd: REPO, maxBuffer: 64 * 1024 * 1024 });
    return result.status === 0 ? result.stdout : null;
}

const tagMissing = tag => spawnSync('git', ['rev-parse', '--verify', '--quiet', `${tag}^{commit}`], { cwd: REPO }).status !== 0;

function tagInputs(tag) {
    return sourceRoot(Object.fromEntries(['package.json', 'package-lock.json', ...LIFECYCLE_FILES]
        .map(name => [name, gitShow(tag, name)])));
}

const key = (root, runtime = RUNTIME, libc = LIBC, npmConfig = NPM_CONFIG) => computeDependencyKey({
    sourceRoot: root, installRuntime: runtime, libc, npmConfig,
});

function editJson(text, edit) {
    const value = JSON.parse(text);
    edit(value);
    return `${JSON.stringify(value, null, 2)}\n`;
}

const packageText = () => readFileSync(path.join(REPO, 'package.json'), 'utf8');
const lockText = () => readFileSync(path.join(REPO, 'package-lock.json'), 'utf8');

test('the current package.json is fully recognized and its lifecycle files are covered', () => {
    const result = key(currentInputs());
    assert.equal(result.schema, DEPENDENCY_KEY_SCHEMA);
    assert.match(result.sha256, /^[0-9a-f]{64}$/);
    const inputs = dependencyKeyInputs({ sourceRoot: REPO, installRuntime: RUNTIME, libc: LIBC, npmConfig: NPM_CONFIG });
    assert.deepEqual(inputs.lifecycle.map(([file]) => file), LIFECYCLE_FILES);
    assert.equal(inputs.recipe, INSTALL_RECIPE.id);
    assert.equal(inputs.npmrc, null);
});

test('contract is exactly oidPairDependencyContract over package.json and the lock', () => {
    const inputs = dependencyKeyInputs({ sourceRoot: REPO, installRuntime: RUNTIME, libc: LIBC, npmConfig: NPM_CONFIG });
    assert.equal(inputs.contract, oidPairDependencyContract(packageText(), lockText()));
});

test('a version-only bump keeps the key', () => {
    const bump = text => editJson(text, value => { value.version = '9.9.9.9'; });
    const lock = editJson(lockText(), value => { value.version = '9.9.9.9'; value.packages[''].version = '9.9.9.9'; });
    assert.deepEqual(key(currentInputs({ 'package.json': bump(packageText()), 'package-lock.json': lock })),
        key(currentInputs()));
});

test('v2.3.3.17 and v2.3.3.18 share a key; v2.3.3.19 does not', { skip: ['v2.3.3.17', 'v2.3.3.18', 'v2.3.3.19']
    .some(tagMissing) && 'release tags are not available in this clone' }, () => {
    const [v17, v18, v19] = ['v2.3.3.17', 'v2.3.3.18', 'v2.3.3.19'].map(tag => key(tagInputs(tag)));
    assert.ok(v17 && v18 && v19);
    assert.deepEqual(v17, v18);
    assert.notDeepEqual(v18, v19);
});

test('each changed dependency input changes the key', () => {
    const base = key(currentInputs());
    const changedPackage = edit => key(currentInputs({ 'package.json': editJson(packageText(), edit) }));
    const variants = {
        override: changedPackage(value => { value.overrides = { ...value.overrides, 'left-pad': '1.3.0' }; }),
        allowScripts: changedPackage(value => { value.allowScripts = { ...value.allowScripts, 'x@1.0.0': false }; }),
        lockfile: key(currentInputs({ 'package-lock.json': editJson(lockText(), value => { value.lockfileVersion += 1; }) })),
        scriptBytes: key(currentInputs({ [LIFECYCLE_FILES[0]]: `${readFileSync(path.join(REPO, LIFECYCLE_FILES[0]))}\n` })),
        npmrc: key(currentInputs({ '.npmrc': 'engine-strict=true\n' })),
        node: key(currentInputs(), { ...RUNTIME, nodeVersion: 'v22.13.0', nodeBinarySha256: 'c'.repeat(64) }),
        abi: key(currentInputs(), { ...RUNTIME, nodeModuleAbi: '131' }),
        npm: key(currentInputs(), { ...RUNTIME, npmVersion: '11.17.0', npmCliSha256: 'd'.repeat(64) }),
        libc: key(currentInputs(), RUNTIME, '2.42'),
        noLibc: key(currentInputs(), RUNTIME, null),
    };
    const digests = new Set([base.sha256]);
    for (const [name, value] of Object.entries(variants)) {
        assert.ok(value, `${name} is keyed`);
        assert.ok(!digests.has(value.sha256), `${name} changes the key`);
        digests.add(value.sha256);
    }
});

test('a statically imported helper of a lifecycle script is covered', () => {
    const files = {
        'package.json': JSON.stringify({ name: 'x', version: '1.0.0', scripts: { postinstall: 'node scripts/a.mjs --apply' } }),
        'package-lock.json': '{"lockfileVersion":3,"packages":{"":{"version":"1.0.0"}}}',
        'scripts/a.mjs': "import fs from 'node:fs';\nimport { b } from './lib/b.mjs';\nexport default b;\n",
        'scripts/lib/b.mjs': "export const b = require('../c.cjs');\n",
        'scripts/c.cjs': 'module.exports = 1;\n',
    };
    const inputs = dependencyKeyInputs({ sourceRoot: sourceRoot(files), installRuntime: RUNTIME, libc: LIBC, npmConfig: NPM_CONFIG });
    assert.deepEqual(inputs.lifecycle.map(([file]) => file), ['scripts/a.mjs', 'scripts/c.cjs', 'scripts/lib/b.mjs']);
    const changed = key(sourceRoot({ ...files, 'scripts/c.cjs': 'module.exports = 2;\n' }));
    assert.notEqual(changed.sha256, key(sourceRoot(files)).sha256);
});

test('an unrecognized lifecycle makes the key null', () => {
    const lock = '{"lockfileVersion":3,"packages":{"":{}}}';
    const withScripts = (scripts, extra = {}) => key(sourceRoot({
        'package.json': JSON.stringify({ name: 'x', scripts }), 'package-lock.json': lock,
        'scripts/a.mjs': 'export {};\n', ...extra,
    }));
    assert.ok(withScripts({ postinstall: 'node scripts/a.mjs', prepare: 'husky' }));
    for (const scripts of [
        { postinstall: 'node-gyp rebuild' },
        { install: 'node scripts/a.mjs; curl x' },
        { preinstall: 'node scripts/a.mjs || true' },
        { prepare: 'husky install && sh -c x' },
        { postinstall: 'node ../outside.mjs' },
        { postinstall: 'node /etc/passwd' },
        { postinstall: 'node scripts/missing.mjs' },
        { postinstall: 'node scripts/a.mjs $HOME' },
    ]) assert.equal(withScripts(scripts), null, JSON.stringify(scripts));
    for (const body of ["await import(name);\n", "require(name);\n", "import x from '/abs/x.mjs';\n",
        "import x from '../../outside.mjs';\n", "import x from './missing.mjs';\n"]) {
        assert.equal(withScripts({ postinstall: 'node scripts/a.mjs' }, { 'scripts/a.mjs': body }), null, body);
    }
});

test('ADR-257 L3: a root `dependencies` lifecycle script makes the key null', () => {
    const files = {
        'package.json': JSON.stringify({ name: 'x', scripts: { dependencies: 'node scripts/a.mjs' } }),
        'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}', 'scripts/a.mjs': 'export {};\n',
    };
    assert.equal(key(sourceRoot(files)), null);
});

test('ADR-257 L2: a non-default or unread install setting makes the key null; defaults leave it as before', () => {
    const root = currentInputs();
    const base = key(root);
    assert.ok(base);
    assert.deepEqual(Object.keys(dependencyKeyInputs({ sourceRoot: root, installRuntime: RUNTIME, libc: LIBC,
        npmConfig: NPM_CONFIG })), ['contract', 'installRuntime', 'libc', 'lifecycle', 'npmrc', 'recipe'],
    'the default settings add no input, so keys sealed before L2 still compare equal');
    assert.deepEqual(NPM_CONFIG, { 'ignore-scripts': 'false', 'install-links': 'false', 'install-strategy': 'hoisted',
        'legacy-peer-deps': 'false' });
    for (const [name, value] of [['ignore-scripts', 'true'], ['install-links', 'true'], ['install-strategy', 'nested'],
        ['install-strategy', 'shallow'], ['legacy-peer-deps', 'true']]) {
        assert.equal(key(root, RUNTIME, LIBC, { ...NPM_CONFIG, [name]: value }), null, `${name}=${value}`);
    }
    const missing = { ...NPM_CONFIG };
    delete missing['legacy-peer-deps'];
    for (const npmConfig of [undefined, null, {}, missing]) {
        assert.equal(computeDependencyKey({ sourceRoot: root, installRuntime: RUNTIME, libc: LIBC, npmConfig }), null);
    }
});

/** Run the real npm (`config get` reads files and env only; no network) in an isolated HOME. */
function npmConfigIn(userNpmrc) {
    const home = sourceRoot({ '.npmrc': userNpmrc, 'global-npmrc': '' });
    const env = { PATH: process.env.PATH, HOME: home, NPM_CONFIG_GLOBALCONFIG: path.join(home, 'global-npmrc') };
    const calls = [];
    const run = (executable, args, options) => {
        calls.push(options);
        const result = spawnSync(executable, args, { encoding: 'utf8', ...options });
        if (result.status !== 0) throw new Error('npm config failed');
        return result;
    };
    return { npmConfig: readNpmInstallConfig('npm', home, run, env), calls };
}

test('ADR-257 L2: the builder\'s npm reads each setting from the user npmrc under HOME, bounded in time', () => {
    const root = currentInputs();
    const clean = npmConfigIn('');
    assert.deepEqual(clean.npmConfig, NPM_CONFIG);
    assert.ok(clean.calls.every(options => Number.isSafeInteger(options.timeout) && options.timeout <= 30_000));
    assert.deepEqual(key(root, RUNTIME, LIBC, clean.npmConfig), key(root));
    for (const line of ['ignore-scripts=true', 'install-links=true', 'install-strategy=nested', 'legacy-peer-deps=true']) {
        assert.equal(key(root, RUNTIME, LIBC, npmConfigIn(`${line}\n`).npmConfig), null, line);
    }
    const garbage = readNpmInstallConfig('npm', root, () => ({ stdout: 'not a config listing' }), {});
    assert.equal(key(root, RUNTIME, LIBC, garbage), null, 'an unparseable listing is no key');
});

/** A governed candidate plan (as the release route writes it) whose source passes the git checks. */
function releaseCandidatePlan(root) {
    const commonDir = path.join(root, 'common');
    const candidateRoot = path.join(commonDir, 'nassaj-source-update', 'candidates', 'tx-recipe');
    const sourceRoot = path.join(candidateRoot, 'source');
    mkdirSync(sourceRoot, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(sourceRoot, 'package.json'), '{"version":"1.0.0.1"}\n');
    const outputs = { client: path.join(candidateRoot, 'client'), server: path.join(candidateRoot, 'server'),
        nodeModules: path.join(candidateRoot, 'node_modules'), manifest: path.join(candidateRoot, 'candidate-manifest.json') };
    const planFile = path.join(commonDir, 'nassaj-source-update', 'candidate-plan.json');
    writeFileSync(planFile, JSON.stringify({ schemaVersion: 1, txId: 'tx-recipe', sourceRoot, candidateRoot,
        releaseCommit: 'a'.repeat(40), version: '1.0.0.1', outputs }), { mode: 0o600 });
    return { commonDir, sourceRoot, planFile };
}

test('the recipe is pinned to the install arguments the release candidate builder runs', async (t) => {
    const root = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'nassaj-dependency-recipe-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { commonDir, sourceRoot, planFile } = releaseCandidatePlan(root);
    const installs = [];
    const run = (executable, args) => {
        if (executable === 'git' && args.includes('--show-toplevel')) return { stdout: `${sourceRoot}\n` };
        if (executable === 'git' && args.includes('HEAD^{commit}')) return { stdout: `${'a'.repeat(40)}\n` };
        if (executable === 'git' && args[0] === 'status') return { stdout: '' };
        if (executable === 'npm' && args[0] === 'ci') {
            installs.push(args);
            throw new Error('recipe_recorded'); // the install arguments are all this test needs
        }
        throw new Error(`unexpected command: ${executable} ${args.join(' ')}`);
    };
    await assert.rejects(buildSourceUpdateCandidate(planFile, { commonDir, env: {}, run }), /recipe_recorded/);
    assert.deepEqual(installs, [INSTALL_RECIPE.args]);
    assert.equal(INSTALL_RECIPE.id, 'npm-ci-include-dev/v1');
});

test('sealing reads the runtime that runs the install and yields null when it cannot', () => {
    const root = currentInputs();
    const read = extra => () => ({ installRuntime: RUNTIME, libc: LIBC, npmConfig: NPM_CONFIG, ...extra });
    assert.deepEqual(sealDependencyKey(root, null, {}, read()), key(root));
    assert.equal(sealDependencyKey(root, null, {}, () => { throw new Error('npm missing'); }), null);
    assert.equal(sealDependencyKey(root, null, {}, read({ installRuntime: { ...RUNTIME, npmVersion: 11 } })), null);
    assert.equal(sealDependencyKey(root, null, {}, read({ npmConfig: undefined })), null, 'an unread npm config is no key');
});

test('no code path outside the candidate builder computes a dependency key', () => {
    const importers = [];
    const walk = directory => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const file = path.join(directory, entry.name);
            if (entry.isDirectory() && entry.name !== 'node_modules') walk(file);
            else if (/\.(?:[cm]?js|ts)$/.test(entry.name) && !/\.test\./.test(entry.name)
                && /(?:\bfrom\s*|\bimport\s*\(?\s*)['"][^'"]*dependency-key\.mjs['"]/.test(readFileSync(file, 'utf8'))) importers.push(path.relative(REPO, file));
        }
    };
    for (const directory of ['scripts', 'server', 'shared']) walk(path.join(REPO, directory));
    assert.deepEqual(importers.sort(), ['scripts/source-update-candidate.mjs']);
});

test('the release server tree declares dependency-carry/v1 in its provenance', () => {
    assert.deepEqual(SERVER_UPDATE_CAPABILITIES, ['dependency-carry/v1']);
    const provenance = serverReleaseProvenance({ version: '2.3.3.20', releaseCommit: 'e'.repeat(40), buildId: 'f'.repeat(64) });
    assert.deepEqual(provenance.updateCapabilities, ['dependency-carry/v1']);
    assert.equal(provenance.artifact, 'server');
    assert.equal(provenance.buildId, 'f'.repeat(64));
});
