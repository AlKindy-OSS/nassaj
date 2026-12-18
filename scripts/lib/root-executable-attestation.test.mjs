// ADR-265 D4: one shared execute-only attestation for the sudo key. The runner is not root, so
// root ownership and an EACCES open are simulated on the real /usr/bin/sudo through the fs seam.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { EXECUTE_ONLY_ATTESTATION, attestExecuteOnlyExecutable, openOrAttestRootFile } from './root-executable-attestation.mjs';

const SUDO = '/usr/bin/sudo';
const ERRORS = Object.freeze({ unsafe: 'fixture_unsafe', notSetuid: 'fixture_not_setuid', changed: 'fixture_changed' });

/** Simulate an execute-only root sudo: root-owned metadata, setuid, and an open refused with `code`. */
function simulate(t, { mode = 0o104111, uid = 0, code = 'EACCES', change = null, parentMode = null } = {}) {
    const lstat = fs.lstatSync, open = fs.openSync;
    let sudoLstats = 0;
    fs.lstatSync = (file, ...args) => {
        const info = lstat(file, ...args);
        if (file === SUDO) {
            info.uid = uid; info.mode = mode;
            if (++sudoLstats > 1 && change) change(info);
        } else if (SUDO.startsWith(`${file === '/' ? '' : file}/`)) {
            info.uid = 0; info.mode = parentMode && file === '/usr/bin' ? parentMode : info.mode & ~0o022;
        }
        return info;
    };
    fs.openSync = (file, ...args) => {
        if (file === SUDO) throw Object.assign(Error(`${code}: fixture refused open`), { code });
        return open(file, ...args);
    };
    t.after(() => { fs.lstatSync = lstat; fs.openSync = open; });
}

test('an execute-only setuid sudo is attested by its root-only metadata', t => {
    simulate(t);
    const before = fs.lstatSync(SUDO);
    const result = openOrAttestRootFile(SUDO, before, ERRORS);
    assert.equal(result.fd, null);
    assert.equal(result.attested.attestation, EXECUTE_ONLY_ATTESTATION);
    assert.equal(EXECUTE_ONLY_ATTESTATION, 'execute-only-metadata/v1');
    assert.deepEqual(Object.keys(result.attested), ['attestation', 'metadata']);
    assert.deepEqual(Object.keys(result.attested.metadata), ['ctimeMs', 'dev', 'gid', 'ino', 'mode', 'mtimeMs', 'size', 'uid']);
    for (const key of Object.keys(result.attested.metadata)) assert.equal(result.attested.metadata[key], before[key]);
    assert.ok(Object.isFrozen(result.attested) && Object.isFrozen(result.attested.metadata));
});

test('a readable file is opened, never attested', t => {
    const before = fs.lstatSync(process.execPath);
    const result = openOrAttestRootFile(process.execPath, before, ERRORS);
    t.after(() => fs.closeSync(result.fd));
    assert.equal(typeof result.fd, 'number');
    assert.equal(result.attested, undefined);
});

test('without the sudo attestation an EACCES open is refused (node, dispatcher)', t => {
    simulate(t);
    const before = fs.lstatSync(SUDO);
    assert.throws(() => openOrAttestRootFile(SUDO, before, null), /EACCES: fixture refused open/);
    assert.throws(() => openOrAttestRootFile(SUDO, before, null, 'fixture_unreadable'), /^Error: fixture_unreadable$/);
});

for (const code of ['ENOENT', 'EPERM', 'ELOOP']) {
    test(`an open failing with ${code} surfaces as itself, never attested`, t => {
        simulate(t, { code });
        assert.throws(() => openOrAttestRootFile(SUDO, fs.lstatSync(SUDO), ERRORS, 'fixture_unreadable'), new RegExp(`${code}: fixture refused open`));
    });
}

for (const [name, options, reason] of [
    ['not setuid', { mode: 0o100111 }, /fixture_not_setuid/],
    ['not root-owned', { uid: 1000 }, /fixture_unsafe/],
    ['group-writable', { mode: 0o104131 }, /fixture_unsafe/],
    ['not executable', { mode: 0o104000 }, /fixture_unsafe/],
    ['under a writable parent', { parentMode: 0o40777 }, /fixture_unsafe/],
    ['changed inode between the two lstats', { change: info => { info.ino += 1; } }, /fixture_changed/],
    ['changed ctime between the two lstats', { change: info => { info.ctimeMs += 1; } }, /fixture_changed/],
    ['changed mode between the two lstats', { change: info => { info.mode |= 0o020; } }, /fixture_changed/],
    ['changed size between the two lstats', { change: info => { info.size += 1; } }, /fixture_changed/],
]) {
    test(`an execute-only sudo that is ${name} is refused`, t => {
        simulate(t, options);
        assert.throws(() => openOrAttestRootFile(SUDO, fs.lstatSync(SUDO), ERRORS), reason);
    });
}

test('a symlinked path is refused before attestation', t => {
    simulate(t);
    const realpath = fs.realpathSync;
    fs.realpathSync = file => file === SUDO ? '/usr/bin/sudo.real' : realpath(file);
    t.after(() => { fs.realpathSync = realpath; });
    assert.throws(() => attestExecuteOnlyExecutable(SUDO, fs.lstatSync(SUDO), ERRORS), /fixture_unsafe/);
});

test('the helper stays builtin-only so the bootstrap startup closure can import it', () => {
    const source = fs.readFileSync(new URL('./root-executable-attestation.mjs', import.meta.url), 'utf8');
    const imports = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map(match => match[1]);
    assert.ok(imports.length > 0 && imports.every(name => name.startsWith('node:')), imports.join(','));
});
