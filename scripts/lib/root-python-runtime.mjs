/**
 * ADR-265 A1.1: root-owned Python discovery shared by the release host profile and the dual-use PM2
 * transport (which ships to every node through the update bundle). Builtin-only and profile-free: no
 * distro table, no architecture key and no user-namespace gate, so a node the profile does not cover
 * keeps the transport's prior behaviour. The interpreter is never run before its realpath and every
 * ancestor pass the root-only checks.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** The interpreter name every supported distro ships; its realpath is what gets pinned. */
export const PYTHON_CANDIDATE = '/usr/bin/python3';
export const ROOT_RUN_ENV = Object.freeze({ PATH: '/usr/bin:/bin', LC_ALL: 'C' });
const SEARCH_PATH_SOURCE = 'import json,sys\nprint(json.dumps(sys.path))';

/** `sys.path` of `file` run isolated (-I -S -B) with a fixed environment. */
export function runPythonSearchPath(file) {
    return JSON.parse(execFileSync(file, ['-I', '-S', '-B', '-c', SEARCH_PATH_SOURCE],
        { env: ROOT_RUN_ENV, encoding: 'utf8', timeout: 5000, maxBuffer: 4096 }));
}

const PRODUCTION_DEPS = Object.freeze({
    lstat: file => fs.lstatSync(file),
    realpath: file => fs.realpathSync(file),
    runPython: runPythonSearchPath,
});

const writableByOthers = stat => (stat.mode & 0o022) !== 0;

/** Every ancestor of `file` is a root-owned, non-symlink directory without group/other write. */
export function rootAncestorsTrusted(file, deps = PRODUCTION_DEPS) {
    for (let parent = path.dirname(file); ; parent = path.dirname(parent)) {
        const stat = deps.lstat(parent);
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== 0 || writableByOthers(stat)) return false;
        if (parent === path.dirname(parent)) return true;
    }
}

/** Root-only file check (D1 minus the version rule); returns the failing reason or null. */
export function rootFileReason(file, deps = PRODUCTION_DEPS) {
    const stat = deps.lstat(file);
    if (stat.isSymbolicLink()) return 'symlink';
    if (!stat.isFile()) return 'type';
    if (stat.nlink !== 1) return 'nlink';
    if (stat.uid !== 0) return 'owner';
    if (writableByOthers(stat)) return 'mode';
    const real = deps.realpath(file);
    if (!real.startsWith('/usr/')) return 'prefix';
    if (real !== file) return 'realpath';
    return rootAncestorsTrusted(file, deps) ? null : 'ancestor';
}

/** lstat-based existence: ENOENT is false, any other error is thrown. */
export function pathExists(file, deps = PRODUCTION_DEPS) {
    try { deps.lstat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function validSearchPath(searchPath) {
    if (!Array.isArray(searchPath) || searchPath.length !== 3) return false;
    const [zip, stdlib, dynload] = searchPath;
    return [zip, stdlib].every(entry => typeof entry === 'string' && entry.startsWith('/usr/') && path.normalize(entry) === entry)
        && zip.endsWith('.zip') && dynload === `${stdlib}/lib-dynload`;
}

/**
 * Discover the root-owned Python: `{ path, stdlib, zip, searchPath }`, frozen. `deps` (lstat,
 * realpath, runPython) is a test seam; `candidate` defaults to PYTHON_CANDIDATE.
 * Errors: release_python_unavailable, release_python_untrusted:<realpath>:<reason>,
 * release_python_search_path, release_python_zip_present, release_python_stdlib.
 */
export function discoverRootPython({ candidate = PYTHON_CANDIDATE, ...overrides } = {}) {
    const deps = { ...PRODUCTION_DEPS, ...overrides };
    if (!pathExists(candidate, deps)) throw Error('release_python_unavailable');
    const real = deps.realpath(candidate);
    const reason = real.startsWith('/usr/') ? rootFileReason(real, deps) : 'prefix';
    if (reason) throw Error(`release_python_untrusted:${real}:${reason}`);
    const searchPath = deps.runPython(real);
    if (!validSearchPath(searchPath)) throw Error('release_python_search_path');
    const [zip, stdlib, dynload] = searchPath;
    if (pathExists(zip, deps)) throw Error('release_python_zip_present');
    const stat = deps.lstat(stdlib);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== 0 || writableByOthers(stat)
        || !rootAncestorsTrusted(stdlib, deps)) throw Error('release_python_stdlib');
    return Object.freeze({ path: real, stdlib, zip, searchPath: Object.freeze([zip, stdlib, dynload]) });
}
