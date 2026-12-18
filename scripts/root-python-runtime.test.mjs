/**
 * ADR-265 A1.1: the dual-use PM2 transport discovers Python without the release host profile. Debian
 * output stays byte-equal to 8ae99a4e9; no user-namespace, distro or architecture gate is reachable
 * from any dual-use module; the capsule runtime path never calls the profile.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { discoverRootPython, PYTHON_CANDIDATE } from './lib/root-python-runtime.mjs';
import { capturePm2PeerCredentialReader } from './lib/pm2-existing-transport.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASE = '8ae99a4e9';
const TEMP = process.env.TMPDIR || '/var/tmp';
const source = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const isDebian = () => /^ID=debian$/m.test(fs.readFileSync('/etc/os-release', 'utf8'));

/** Modules that ship to every node (A1.1) and so must never reach the profile. */
const DUAL_USE = Object.freeze([
    'scripts/lib/pm2-existing-transport.mjs', 'scripts/lib/pm2-readonly-observer.mjs',
    'scripts/lib/pm2-singleton-observer.mjs', 'scripts/lib/release-database-contract.mjs',
    'scripts/client-preview-from-oid.mjs',
    ...fs.readdirSync(path.join(ROOT, 'scripts/lib'))
        .filter(name => /^client-publication-.+\.mjs$/.test(name) && !/\.test\./.test(name))
        .map(name => `scripts/lib/${name}`),
]);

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

/** A root-owned fake host for the helper: files, directories and links by absolute path. */
function fakeHost({ files = {}, dirs = {}, links = {}, sysPath } = {}) {
    const spawned = [];
    const dirStat = ({ uid = 0, mode = 0o40755 } = {}) => ({ isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, uid, mode, nlink: 2 });
    const fileStat = ({ uid = 0, mode = 0o100755, nlink = 1 } = {}) => ({ isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, uid, mode, nlink });
    const linkStat = () => ({ isDirectory: () => false, isFile: () => false, isSymbolicLink: () => true, uid: 0, mode: 0o120777, nlink: 1 });
    return {
        spawned,
        deps: {
            lstat(file) {
                if (Object.hasOwn(links, file)) return linkStat();
                if (Object.hasOwn(files, file)) return fileStat(files[file]);
                if (Object.hasOwn(dirs, file) || ['/', '/usr', '/usr/bin', '/usr/lib', '/usr/lib64'].includes(file)) return dirStat(dirs[file]);
                throw Object.assign(Error(`ENOENT: ${file}`), { code: 'ENOENT' });
            },
            realpath: file => links[file] ?? file,
            runPython(file) { spawned.push(file); return sysPath ?? ['/usr/lib/python313.zip', '/usr/lib/python3.13', '/usr/lib/python3.13/lib-dynload']; },
        },
    };
}

test('helper: discovers the root-owned interpreter and stdlib; refuses before execution otherwise', () => {
    const debian = fakeHost({ files: { '/usr/bin/python3.13': {} }, links: { [PYTHON_CANDIDATE]: '/usr/bin/python3.13' },
        dirs: { '/usr/lib/python3.13': {} } });
    assert.deepEqual({ ...discoverRootPython(debian.deps) }, { path: '/usr/bin/python3.13', stdlib: '/usr/lib/python3.13',
        zip: '/usr/lib/python313.zip', searchPath: ['/usr/lib/python313.zip', '/usr/lib/python3.13', '/usr/lib/python3.13/lib-dynload'] });
    for (const [reason, files] of [['owner', { uid: 1000 }], ['mode', { mode: 0o100775 }]]) {
        const host = fakeHost({ files: { '/usr/bin/python3.13': files }, links: { [PYTHON_CANDIDATE]: '/usr/bin/python3.13' } });
        assert.throws(() => discoverRootPython(host.deps), new RegExp(`^Error: release_python_untrusted:/usr/bin/python3.13:${reason}$`));
        assert.deepEqual(host.spawned, [], 'refused before it is run');
    }
    const ancestor = fakeHost({ files: { '/usr/bin/python3.13': {} }, links: { [PYTHON_CANDIDATE]: '/usr/bin/python3.13' },
        dirs: { '/usr/bin': { uid: 1000 } } });
    assert.throws(() => discoverRootPython(ancestor.deps), /release_python_untrusted:\/usr\/bin\/python3\.13:ancestor$/);
    assert.deepEqual(ancestor.spawned, []);
});

test('helper: no user-namespace, distro or architecture gate (unlike the profile)', () => {
    const helper = source('scripts/lib/root-python-runtime.mjs');
    assert.doesNotMatch(helper, /uid_map|os-release|machine\(|HOST_LAYOUTS|release_host_profile/);
    const imports = [...helper.matchAll(/^import\s.*?from\s+'([^']+)'/gm)].map(match => match[1]);
    assert.deepEqual(imports.filter(name => !name.startsWith('node:')), [], 'builtin-only');
    // A fedora-style /usr/lib64 layout works through the same helper with no layout key.
    const fedora = fakeHost({ files: { '/usr/bin/python3.15': {} }, links: { [PYTHON_CANDIDATE]: '/usr/bin/python3.15' },
        dirs: { '/usr/lib64/python3.15': {} },
        sysPath: ['/usr/lib64/python315.zip', '/usr/lib64/python3.15', '/usr/lib64/python3.15/lib-dynload'] });
    assert.equal(discoverRootPython(fedora.deps).stdlib, '/usr/lib64/python3.15');
});

test('dual-use modules never reach release-host-profile.mjs through their import closure', () => {
    assert.ok(DUAL_USE.length >= 8, DUAL_USE.join());
    for (const entry of DUAL_USE) {
        assert.ok(fs.existsSync(path.join(ROOT, entry)), entry);
        assert.deepEqual(importClosure(entry).filter(file => file.endsWith('release-host-profile.mjs')), [], entry);
    }
    assert.ok(importClosure('scripts/lib/pm2-existing-transport.mjs').includes('scripts/lib/root-python-runtime.mjs'));
});

test('compiled capsule: outside the bundled profile module nothing calls or reads the profile', () => {
    const capsule = source('scripts/oid-control-capsule.mjs');
    const sections = capsule.split(/^(?=\/\/ scripts\/)/m);
    const profile = sections.filter(section => section.startsWith('// scripts/lib/release-host-profile.mjs'));
    assert.equal(profile.length, 1, 'the lab re-export keeps exactly one bundled profile module');
    const outside = sections.filter(section => !profile.includes(section)).join('');
    assert.doesNotMatch(outside, /releaseHostProfile\s*\(|createReleaseHostProfile|verifiedReleaseNode|HOST_LAYOUTS|\.osPaths\b/);
    // The only remaining mention is the lab export list (service-owner-probe imports it from the capsule).
    assert.deepEqual([...outside.matchAll(/releaseHostProfile/g)].length, 1);
    assert.match(outside, /^\s+releaseHostProfile,?$/m);
    assert.match(outside, /python_discovery:/);
});

test('Debian: the captured reader record is byte-equal to the one 8ae99a4e9 captures', { skip: !isDebian() && 'Debian only' }, async t => {
    const base = fs.mkdtempSync(path.join(TEMP, 'python-reader-base-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    for (const name of ['pm2-existing-transport.mjs', 'release-runtime-forward-child-protocol.mjs']) {
        fs.writeFileSync(path.join(base, name), execFileSync('/usr/bin/git', ['-C', ROOT, 'show', `${BASE}:scripts/lib/${name}`]));
    }
    const baseline = await import(path.join(base, 'pm2-existing-transport.mjs'));
    const before = JSON.stringify(baseline.capturePm2PeerCredentialReader());
    const after = JSON.stringify(capturePm2PeerCredentialReader());
    assert.equal(after, before);
    assert.equal(JSON.parse(after).path, '/usr/bin/python3.13');
});
