/**
 * Test-only view of host executables for fixtures that simulate a root caller (ADR-265 D4).
 * The runner is not root. Where /usr/bin/sudo is execute-only (Fedora ---s--x--x) the runner cannot
 * read it, so the simulated root view of that one file is a digest of its execute-only attestation.
 * Every other file, and a readable sudo, is read as is. Production code never imports this module.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { attestExecuteOnlyExecutable } from '../lib/root-executable-attestation.mjs';

export const SUDO = '/usr/bin/sudo';
const ERRORS = Object.freeze({ unsafe: 'fixture_sudo_unsafe', notSetuid: 'fixture_sudo_not_setuid', changed: 'fixture_sudo_changed' });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function attestedSudo(file) {
    return file === SUDO ? attestExecuteOnlyExecutable(file, fs.lstatSync(file), ERRORS) : null;
}

/** Bytes a root caller would hash; an execute-only sudo yields a stand-in bound to its attestation. */
export function fixtureRootBytes(file) {
    try { return fs.readFileSync(file); } catch (error) {
        const attested = error.code === 'EACCES' && attestedSudo(file);
        if (!attested) throw error;
        return Buffer.from(`nassaj-fixture-execute-only-sudo/v1\n${JSON.stringify(attested)}\n`);
    }
}

/** A `{ path, sha256 }` pin as a simulated root caller records it. */
export function fixturePin(file) {
    return { path: fs.realpathSync(file), sha256: sha(fixtureRootBytes(file)) };
}

/** The host-identity row production measurement must produce for `file`. */
export function expectedHostIdentityRow(file) {
    const size = fs.lstatSync(file).size;
    try { return { path: file, sha256: sha(fs.readFileSync(file)), size }; } catch (error) {
        const attested = error.code === 'EACCES' && attestedSudo(file);
        if (!attested) throw error;
        return { ...attested, path: file, sha256: null, size };
    }
}

/**
 * Make /usr/bin/sudo behave as Fedora ships it on any host: every open of it fails with EACCES.
 * Once `arm()` is called, `variant` 'no-setuid' clears the setuid bit and 'changed' moves ctime on
 * every later lstat. `deny` lists other paths whose open also fails with EACCES; `deny(path)` adds one.
 */
export function simulateExecuteOnlySudo(t, { variant = null, deny = [] } = {}) {
    const lstat = fs.lstatSync, open = fs.openSync, denied = new Set([SUDO, ...deny]);
    // Inert once the test ends: a later t.mock wrapper may reinstate these functions on its own restore.
    let active = true, armed = false, lstats = 0;
    fs.lstatSync = (file, ...args) => {
        const info = lstat(file, ...args);
        if (active && file === SUDO) {
            if (armed && variant === 'no-setuid') info.mode &= ~0o4000;
            if (armed && variant === 'changed') info.ctimeMs += lstats++;
        }
        return info;
    };
    fs.openSync = (file, ...args) => {
        if (active && denied.has(file)) throw Object.assign(Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES' });
        return open(file, ...args);
    };
    syncBuiltinESMExports();
    t.after(() => { active = false; fs.lstatSync = lstat; fs.openSync = open; syncBuiltinESMExports(); });
    return { arm() { armed = true; lstats = 0; }, deny(file) { denied.add(file); } };
}
