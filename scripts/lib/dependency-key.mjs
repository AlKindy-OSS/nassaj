/**
 * ADR-257 D1: the dependency key, a digest over every input of `npm ci` that can change the
 * installed `node_modules`, with the project version neutralized. Only the candidate builder
 * computes it and seals it into `candidate-manifest.json`; nothing computes one after the fact.
 *
 * Why not `computeDependencyContractV2` (oid-dependency-candidate.mjs): it includes
 * `nodeModulesTreeSha256`, which differs between two installs of one lock, and it does not cover
 * the bytes of the lifecycle scripts. This key reuses its two reusable parts instead: the
 * version-neutral `oidPairDependencyContract` and the `installRuntime` shape.
 *
 * ADR-257 L2: the npm settings that change what `npm ci` installs are read from the builder's npm
 * (env, project, user and global npmrc). They are not digested: any non-default value, or one that
 * cannot be read, yields no key, so keys sealed before L2 still compare equal.
 *
 * Known limit: a lifecycle script that reads another tracked file through `fs` is not seen.
 * Such a file must be imported statically by the lifecycle script.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { oidPairDependencyContract } from '../oid-control-capsule.mjs';
import { readInstallRuntime } from './candidate-install-policy.mjs';
import { canonicalTripleJson } from './oid-triple-target.mjs';

export const DEPENDENCY_KEY_SCHEMA = 'nassaj-dependency-key/v1';
/** The install recipe; a test pins `args` to what `installAndBuildCandidate` runs. */
export const INSTALL_RECIPE = Object.freeze({
    id: 'npm-ci-include-dev/v1', args: Object.freeze(['ci', '--include=dev', '--no-audit', '--no-fund']),
});

const ROOT_INSTALL_LIFECYCLE = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];
/** ADR-257 L3: root scripts npm runs on an install that this key does not model; any one makes the key null. */
const UNMODELLED_ROOT_LIFECYCLE = ['dependencies'];
/** ADR-257 L2: npm settings that change what `npm ci` installs, with the only values a key is sealed under. */
export const NPM_INSTALL_CONFIG_DEFAULTS = Object.freeze({
    'ignore-scripts': 'false', 'install-links': 'false', 'install-strategy': 'hoisted', 'legacy-peer-deps': 'false',
});
const NPM_CONFIG_TIMEOUT_MS = 15_000;
const NO_OP_COMMANDS = new Set(['husky']);
const NODE_COMMAND = /^node\s+([A-Za-z0-9._/-]+)((?:\s+[A-Za-z0-9._/=:@+-]+)*)$/;
const STATIC_SPECIFIER = /(?:\bfrom\s*|\bimport\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)(['"])([^'"]+)\1/g;
const NON_LITERAL_LOADER = /\b(?:import|require)\s*\((?!\s*(['"])[^'"]*\1\s*\))/;
const RUNTIME_FIELDS = ['nodeVersion', 'nodeModuleAbi', 'napi', 'platform', 'arch', 'npmVersion', 'nodeBinarySha256', 'npmCliSha256'];
const LIBC_PROGRAM = 'JSON.stringify(process.report?.getReport?.().header?.glibcVersionRuntime ?? null)';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = code => { throw Object.assign(new Error(code), { code }); };

/** Files the root lifecycle scripts run, or null when any command is not `node <file> [args]` or a no-op. */
function lifecycleEntryFiles(manifest) {
    const scripts = manifest.scripts ?? {};
    if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return null;
    if (UNMODELLED_ROOT_LIFECYCLE.some(name => Object.hasOwn(scripts, name))) return null;
    const files = [];
    for (const name of ROOT_INSTALL_LIFECYCLE.filter(entry => Object.hasOwn(scripts, entry))) {
        if (typeof scripts[name] !== 'string') return null;
        for (const segment of scripts[name].split('&&').map(part => part.trim())) {
            const match = NODE_COMMAND.exec(segment);
            if (!match && !NO_OP_COMMANDS.has(segment)) return null;
            if (match) files.push(match[1]);
        }
    }
    return files;
}

/** Repository-relative path of a regular file inside `root`, or null. */
function insideRoot(root, file) {
    let real;
    try { real = realpathSync(file); } catch { return null; }
    const relative = path.relative(root, real);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    return lstatSync(real).isFile() ? relative.split(path.sep).join('/') : null;
}

/** Relative static specifiers of one module, or null when it loads anything non-literally or absolutely. */
function relativeImports(source) {
    if (NON_LITERAL_LOADER.test(source)) return null;
    const specifiers = [...source.matchAll(STATIC_SPECIFIER)].map(match => match[2]);
    if (specifiers.some(specifier => path.isAbsolute(specifier) || specifier.startsWith('file:'))) return null;
    return specifiers.filter(specifier => specifier.startsWith('./') || specifier.startsWith('../'));
}

/** Sorted `[path, sha256]` of the lifecycle files and their static relative imports, or null. */
function lifecycleInputs(root, manifest) {
    const entries = lifecycleEntryFiles(manifest);
    if (!entries) return null;
    const seen = new Map(), queue = entries.map(entry => path.resolve(root, entry));
    while (queue.length) {
        const file = queue.pop(), relative = insideRoot(root, file);
        if (relative === null) return null;
        if (seen.has(relative)) continue;
        const bytes = readFileSync(path.join(root, relative)), specifiers = relativeImports(bytes.toString('utf8'));
        if (!specifiers) return null;
        seen.set(relative, sha256(bytes));
        queue.push(...specifiers.map(specifier => path.resolve(path.dirname(path.join(root, relative)), specifier)));
    }
    return [...seen].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** SHA-256 of a regular `.npmrc`, null when absent, undefined when it is not a regular file. */
function npmrcDigest(root) {
    const file = path.join(root, '.npmrc');
    let metadata;
    try { metadata = lstatSync(file); } catch (error) { return error.code === 'ENOENT' ? null : undefined; }
    return metadata.isFile() ? sha256(readFileSync(file)) : undefined;
}

function pickInstallRuntime(runtime) {
    if (!runtime || RUNTIME_FIELDS.some(field => typeof runtime[field] !== 'string' || !runtime[field])) {
        fail('dependency_key_runtime_invalid');
    }
    return Object.fromEntries(RUNTIME_FIELDS.map(field => [field, runtime[field]]));
}

/** Whether every install setting the key depends on was read and holds its default. */
function defaultNpmInstallConfig(npmConfig) {
    if (!npmConfig || typeof npmConfig !== 'object') return false;
    return Object.entries(NPM_INSTALL_CONFIG_DEFAULTS).every(([name, value]) => npmConfig[name] === value);
}

/**
 * ADR-257 L2: the effective values of the NPM_INSTALL_CONFIG_DEFAULTS settings as `npmCli` sees them
 * with `env` (so a user npmrc under its HOME counts). `npm config get` reads files and env only; the
 * call is bounded by a timeout. A setting missing from the listing is absent from the result.
 */
export function readNpmInstallConfig(npmCli, sourceRoot, run, env) {
    const names = Object.keys(NPM_INSTALL_CONFIG_DEFAULTS);
    const { stdout } = run(npmCli, ['config', 'get', ...names], { cwd: sourceRoot, env, timeout: NPM_CONFIG_TIMEOUT_MS });
    const values = {};
    for (const line of String(stdout).split('\n')) {
        const at = line.indexOf('='), name = line.slice(0, at).trim();
        if (at > 0 && names.includes(name)) values[name] = line.slice(at + 1).trim();
    }
    return values;
}

/**
 * The canonical D1 inputs (`contract`, `installRuntime`, `libc`, `lifecycle`, `npmrc`, `recipe`)
 * of a source tree, or null when its lifecycle, `.npmrc` or npm install settings cannot be fully
 * recognized (L2: `npmConfig` must hold every NPM_INSTALL_CONFIG_DEFAULTS value).
 */
export function dependencyKeyInputs({ sourceRoot, installRuntime, libc, npmConfig }) {
    if (libc !== null && (typeof libc !== 'string' || !libc)) fail('dependency_key_libc_invalid');
    if (!defaultNpmInstallConfig(npmConfig)) return null;
    const root = realpathSync(sourceRoot);
    const packageText = readFileSync(path.join(root, 'package.json'), 'utf8');
    const lockText = readFileSync(path.join(root, 'package-lock.json'), 'utf8');
    const lifecycle = lifecycleInputs(root, JSON.parse(packageText));
    const npmrc = npmrcDigest(root);
    if (!lifecycle || npmrc === undefined) return null;
    return { contract: oidPairDependencyContract(packageText, lockText), installRuntime: pickInstallRuntime(installRuntime),
        libc, lifecycle, npmrc, recipe: INSTALL_RECIPE.id };
}

/** `{ schema, sha256 }` over the D1 inputs, or null when they cannot be fully recognized. */
export function computeDependencyKey(options) {
    const inputs = dependencyKeyInputs(options);
    return inputs && { schema: DEPENDENCY_KEY_SCHEMA, sha256: sha256(canonicalTripleJson(inputs)) };
}

/** The `installRuntime`, glibc runtime version and install settings of the Node and npm that `env.PATH` resolves. */
export function readDependencyRuntime(sourceRoot, run, env) {
    const { installRuntime, executablePaths } = readInstallRuntime(sourceRoot, run, env);
    const libc = JSON.parse(run(executablePaths.node, ['-p', LIBC_PROGRAM], { cwd: sourceRoot, env }).stdout);
    return { installRuntime, libc, npmConfig: readNpmInstallConfig(executablePaths.npmCli, sourceRoot, run, env) };
}

/**
 * The key the candidate builder seals into its manifest. Any failure yields null: a tree without
 * a key is never carried, so the update exchanges `node_modules` exactly as before.
 */
export function sealDependencyKey(sourceRoot, run, env, read = readDependencyRuntime) {
    try {
        return computeDependencyKey({ sourceRoot, ...read(sourceRoot, run, env) });
    } catch {
        return null;
    }
}
