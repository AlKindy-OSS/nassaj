/**
 * ADR-265 release host profile: the only place that knows per-distro OS paths. Builtin-only.
 * A checked-in layout table (data, not trust) plus discovery of the root-owned release Node and
 * Python; every value passes the root-ownership checks before it is used or executed.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

// A1.1: the root-owned Python discovery is shared with the dual-use PM2 transport (profile-free).
import { ROOT_RUN_ENV, discoverRootPython, pathExists, rootFileReason, runPythonSearchPath } from './root-python-runtime.mjs';

/** Mirrors .nvmrc (a test keeps them equal); read as a constant so bundled copies need no file. */
export const RELEASE_NODE_MAJOR = 24;
const NODE_CANDIDATES = Object.freeze(['/usr/local/lib/nassaj-node/bin/node', '/usr/bin/node']);
const NAMESPACE_NODE = '/usr/bin/node';
const IDENTITY_UID_MAP = '0 0 4294967295';

const same = file => Object.freeze({ namespacePath: file, hostPath: file });
const freezeLayout = layout => Object.freeze({ ...layout, os: Object.freeze(layout.os) });
const DEBIAN_LIBS = ['libdl.so.2', 'libstdc++.so.6', 'libm.so.6', 'libgcc_s.so.1', 'libpthread.so.0', 'libc.so.6',
    'ld-linux-x86-64.so.2', 'libacl.so.1', 'libselinux.so.1', 'libresolv.so.2', 'libutil.so.1', 'librt.so.1', 'libpcre2-8.so.0'];
const FEDORA_LIBS = ['libc.so.6', 'libdl.so.2', 'libm.so.6', 'libpthread.so.0', 'libstdc++.so.6', 'libgcc_s.so.1',
    'libacl.so.1', 'libselinux.so.1', 'libpcre2-8.so.0', 'libtinfo.so.6', 'libresolv.so.2', 'libutil.so.1', 'librt.so.1'];

/** Reviewed per-family layouts; the build-namespace Node entry is added from discovery. */
export const HOST_LAYOUTS = Object.freeze({
    'debian-x86_64': freezeLayout({
        libraryDirectory: '/lib/x86_64-linux-gnu', shell: '/bin/sh', pythonCandidate: '/usr/bin/python3',
        os: ['/usr/bin/env', '/usr/bin/tar', '/usr/bin/gzip', '/bin/sh', '/lib64/ld-linux-x86-64.so.2',
            ...DEBIAN_LIBS.map(name => `/lib/x86_64-linux-gnu/${name}`)].map(same),
    }),
    'fedora-x86_64': freezeLayout({
        libraryDirectory: '/usr/lib64', shell: '/bin/sh', pythonCandidate: '/usr/bin/python3',
        os: [same('/usr/bin/env'), same('/usr/bin/tar'), same('/usr/bin/gzip'),
            Object.freeze({ namespacePath: '/bin/sh', hostPath: '/usr/bin/bash' }), same('/lib64/ld-linux-x86-64.so.2'),
            ...FEDORA_LIBS.map(name => same(`/lib64/${name}`))],
    }),
});

const PRODUCTION_DEPS = Object.freeze({
    arch: () => os.machine(),
    readOsRelease() {
        for (const file of ['/etc/os-release', '/usr/lib/os-release']) {
            try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        return '';
    },
    readUidMap: () => fs.readFileSync('/proc/self/uid_map', 'utf8'),
    lstat: file => fs.lstatSync(file),
    realpath: file => fs.realpathSync(file),
    runPython: runPythonSearchPath,
    nodeVersion: file => execFileSync(file, ['--version'], { env: ROOT_RUN_ENV, encoding: 'utf8', timeout: 5000, maxBuffer: 256 }).trim(),
});

function osReleaseIds(text) {
    const value = key => (text.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1] ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');
    return [value('ID'), ...value('ID_LIKE').split(/\s+/)].filter(Boolean);
}
function selectLayout(deps) {
    const ids = osReleaseIds(deps.readOsRelease()), arch = deps.arch();
    const key = ids.map(id => `${id}-${arch}`).find(candidate => Object.hasOwn(HOST_LAYOUTS, candidate));
    if (!key) throw Error(`release_host_profile_unsupported:${ids[0] || 'unknown'}-${arch}`);
    return key;
}
/** `<os-release ID>-<machine>` of this host, for the --suggest helper; not a layout lookup. */
export function observedHostKey() {
    return `${osReleaseIds(PRODUCTION_DEPS.readOsRelease())[0] || 'unknown'}-${PRODUCTION_DEPS.arch()}`;
}
function discoverNode(deps) {
    for (const candidate of NODE_CANDIDATES) {
        if (!pathExists(candidate, deps)) continue;
        const reason = rootFileReason(candidate, deps)
            ?? (Number(/^v(\d+)\./.exec(deps.nodeVersion(candidate))?.[1]) === RELEASE_NODE_MAJOR ? null : 'major');
        if (reason) throw Error(`release_node_untrusted:${candidate}:${reason}`);
        return candidate;
    }
    throw Error('release_node_unavailable');
}

function discoverPython(layout, deps) {
    return discoverRootPython({ candidate: layout.pythonCandidate, lstat: deps.lstat, realpath: deps.realpath, runPython: deps.runPython });
}

/** Evaluate once on first read and replay the same value or error afterwards. */
function once(compute) {
    let state = null;
    return () => {
        state ||= (() => { try { return { value: compute() }; } catch (error) { return { error }; } })();
        if (state.error) throw state.error;
        return state.value;
    };
}

/**
 * Test seam only (a guard test forbids non-test callers). `deps` may override arch, readOsRelease,
 * readUidMap, lstat, realpath, runPython and nodeVersion. Node and Python are discovered lazily, so a consumer of
 * one is not blocked by the other.
 */
export function createReleaseHostProfile(deps = {}) {
    const resolved = { ...PRODUCTION_DEPS, ...deps };
    // ADR-265 A1.2: ownership means nothing under remapped credentials; resolve only in the initial
    // user namespace and hand the path and sha256 inward.
    if (resolved.readUidMap().trim().split(/\s+/).join(' ') !== IDENTITY_UID_MAP) throw Error('release_host_profile_user_namespace');
    const key = selectLayout(resolved), layout = HOST_LAYOUTS[key];
    const node = once(() => discoverNode(resolved));
    const python = once(() => discoverPython(layout, resolved));
    const osPaths = once(() => Object.freeze([Object.freeze({ namespacePath: NAMESPACE_NODE, hostPath: node() }), ...layout.os]));
    return Object.freeze({
        key, layout,
        get node() { return node(); },
        get python() { return python(); },
        get osPaths() { return osPaths(); },
    });
}

let current = null;
/** The production profile: memoized per process, frozen, no environment or arguments. */
export function releaseHostProfile() {
    current ||= createReleaseHostProfile();
    return current;
}

/**
 * The release Node as a release caller hands it to dual-use code (ADR-265 A1.1/A1.2): the profile
 * path and the sha256 of its bytes, read through O_NOFOLLOW in the initial user namespace.
 */
export function verifiedReleaseNode() {
    const file = releaseHostProfile().node;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { return Object.freeze({ path: file, sha256: createHash('sha256').update(fs.readFileSync(fd)).digest('hex') }); }
    finally { fs.closeSync(fd); }
}
