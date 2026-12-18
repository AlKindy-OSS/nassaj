/**
 * ADR-265 D5: the update lab's Node and PM2, taken from the release host profile in the initial user
 * namespace. Lab namespaces receive the Node path with its sha256 (A1.2) and a read-only bind of the PM2
 * package at `<lab>/pm2-package`; every PM2 call runs `<release Node> <package>/bin/pm2`, never the
 * shebang. Lab and fixtures only: production PM2 pins are not affected.
 *
 * Trust: Node and Python stay root-only (the profile). A PM2 file is accepted when it is owned by root
 * or by the current user and is not group- or other-writable; its ancestors likewise.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { releaseHostProfile } from '../lib/release-host-profile.mjs';

/** The explicit setting, shared with the test fixtures' PM2 lookup. */
export const LAB_PM2_ENV = 'NASSAJ_TEST_PM2_PACKAGE';
/** Where every lab namespace binds the PM2 package, relative to the lab root. */
export const LAB_PM2_MOUNT = 'pm2-package';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** `npm root -g` as the given Node's bundled npm reports it (the user's npm prefix applies), or null. */
export function npmGlobalRoot(node) {
    const cli = path.join(path.dirname(path.dirname(node)), 'lib/node_modules/npm/bin/npm-cli.js');
    if (!fs.existsSync(cli)) return null;
    const result = spawnSync(node, [cli, 'root', '-g'], { encoding: 'utf8', timeout: 15000 });
    const value = result.status === 0 ? result.stdout.trim() : '';
    return path.isAbsolute(value) ? value : null;
}

function isPm2Package(directory) {
    try {
        return JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')).name === 'pm2'
            && fs.statSync(path.join(directory, 'bin/pm2')).isFile();
    } catch {
        return false;
    }
}

/**
 * A relative link whose lexical and resolved targets are below the package root, never the root itself.
 * The namespace binds the package at another path, so an absolute target (judged here on the host path)
 * would name a different file there. Same rule as link_stays_inside in service-owner-root-lab.py.
 */
function linkStaysInside(directory, file, { readlink, realpath }) {
    const link = readlink(file);
    // Normalized from the package root, so a detour through the package's parent is refused too.
    const lexical = path.normalize(path.join(path.relative(directory, path.dirname(file)), link));
    let resolved = null;
    try { resolved = realpath(file); } catch { /* dangling: refused below */ }
    return !path.isAbsolute(link) && lexical !== '.' && lexical !== '..' && !lexical.startsWith('../')
        && typeof resolved === 'string' && resolved.startsWith(`${directory}/`);
}

/** The D5 lab rule over the package's ancestors and whole tree: `<path>:<reason>`, or null when trusted. */
export function labPm2TrustReason(directory, { lstat = fs.lstatSync, readdir = fs.readdirSync,
    readlink = fs.readlinkSync, realpath = fs.realpathSync, uid = process.getuid() } = {}) {
    const owned = stat => stat.uid === 0 || stat.uid === uid;
    const writable = stat => (stat.mode & 0o022) !== 0;
    for (let parent = path.dirname(directory); ; parent = path.dirname(parent)) {
        const stat = lstat(parent);
        if (!stat.isDirectory()) return `${parent}:type`;
        if (!owned(stat)) return `${parent}:owner`;
        if (writable(stat)) return `${parent}:mode`;
        if (parent === path.dirname(parent)) break;
    }
    const pending = [directory];
    while (pending.length) {
        const file = pending.pop(), stat = lstat(file);
        if (!owned(stat)) return `${file}:owner`;
        if (stat.isSymbolicLink()) {
            if (!linkStaysInside(directory, file, { readlink, realpath })) return `${file}:link`;
        } else if (writable(stat)) return `${file}:mode`;
        else if (stat.isDirectory()) pending.push(...readdir(file).map(name => path.join(file, name)));
        else if (!stat.isFile()) return `${file}:type`;
    }
    return null;
}

/**
 * Resolve the PM2 package directory in a fixed order: the explicit setting, `<npm root -g>/pm2` of the
 * release Node, the repo's node_modules/pm2. Returns its real path after the trust rule; an explicit
 * setting that is not a PM2 package is an error, not a fallback.
 */
export function resolveLabPm2({ explicit = null, node, repoRoot = REPO_ROOT, globalRoot = npmGlobalRoot, trust = {} } = {}) {
    let directory;
    if (explicit) {
        if (!path.isAbsolute(explicit) || !isPm2Package(explicit)) throw Error(`lab_pm2_explicit_invalid:${explicit}`);
        directory = explicit;
    } else {
        const global = globalRoot(node);
        directory = [global && path.join(global, 'pm2'), path.join(repoRoot, 'node_modules/pm2')]
            .find(candidate => candidate && isPm2Package(candidate));
        if (!directory) throw Error('lab_pm2_unavailable');
    }
    const real = fs.realpathSync(directory);
    const reason = labPm2TrustReason(real, trust);
    if (reason) throw Error(`lab_pm2_untrusted:${reason}`);
    return real;
}

/**
 * A namespace sees only the bound package, so every PM2 dependency must sit inside it, as in a global
 * install. A repo dependency with hoisted modules is refused here, before any lab starts; point the
 * explicit setting at a global install (on fedora the user-installed ~/.local/lib/node_modules/pm2).
 */
export function assertSelfContainedPm2(directory) {
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
    const missing = Object.keys(manifest.dependencies ?? {})
        .filter(name => !fs.existsSync(path.join(directory, 'node_modules', name, 'package.json')));
    if (missing.length) throw Error(`lab_pm2_not_self_contained:${directory}:${missing.length} dependencies outside; set ${LAB_PM2_ENV}`);
    return directory;
}

/** sha256 of a file read through O_NOFOLLOW. */
function fileSha256(file) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { return createHash('sha256').update(fs.readFileSync(fd)).digest('hex'); } finally { fs.closeSync(fd); }
}

/**
 * The lab runtime from one profile: Node (path, sha256) and the PM2 package. Python is read too, so a
 * Python the namespaces would execute is refused before any lab starts. Tests pass a factory profile.
 */
export function labRuntimeFrom(profile, { env = process.env, sha256 = fileSha256, resolve = resolveLabPm2 } = {}) {
    const node = profile.node;
    // Not dead code: reading `profile.python` runs the profile's lazy discovery, which throws for an
    // untrusted Python. Removing this line lets the lab start with a Python the namespaces would execute.
    const verifiedPython = profile.python;
    return Object.freeze({
        node: Object.freeze({ path: node, sha256: sha256(node) }),
        pm2: resolve({ explicit: env[LAB_PM2_ENV] || null, node }),
    });
}

let current = null;
/** The production lab runtime, resolved once per process in the initial user namespace. */
export function labRuntime() {
    current ||= labRuntimeFrom(releaseHostProfile());
    return current;
}

/** Program and argv for one PM2 call: the given Node runs the package's bin/pm2 explicitly. */
export function pm2Invocation(runtime, args) {
    return { program: runtime.node.path, args: [path.join(runtime.pm2, 'bin/pm2'), ...args] };
}
