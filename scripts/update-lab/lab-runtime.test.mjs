/** ADR-265 S6: the lab's Node, Python and PM2 come from the release host profile (D5 trust rule). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { createReleaseHostProfile, releaseHostProfile } from '../lib/release-host-profile.mjs';
import { LAB_PM2_ENV, assertSelfContainedPm2, labPm2TrustReason, labRuntime, labRuntimeFrom, pm2Invocation, resolveLabPm2 } from './lab-runtime.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const debianPm2 = (() => { try { return fs.realpathSync('/usr/bin/pm2'); } catch { return null; } })();
const onDebian = /^ID=debian$/m.test((() => { try { return fs.readFileSync('/etc/os-release', 'utf8'); } catch { return ''; } })());

/** A scratch tree inside the repo; directories above it read as root-owned 0755 to the trust rule. */
function sandbox(t) {
    fs.mkdirSync(path.join(root, '.artifacts'), { recursive: true });
    const base = fs.realpathSync(fs.mkdtempSync(path.join(root, '.artifacts/lab-runtime-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const lstat = file => {
        const stat = fs.lstatSync(file);
        if (file === base || file.startsWith(`${base}/`)) return stat;
        return { uid: 0, mode: 0o40755, isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false };
    };
    const pm2 = (directory, name = 'pm2') => {
        fs.mkdirSync(path.join(directory, 'bin'), { recursive: true, mode: 0o755 });
        fs.writeFileSync(path.join(directory, 'bin/pm2'), '', { mode: 0o644 });
        fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name }), { mode: 0o644 });
        for (let dir = directory; dir.startsWith(base); dir = path.dirname(dir)) fs.chmodSync(dir, 0o755);
        return directory;
    };
    return { base, pm2, trust: { lstat } };
}

test('Debian: the lab resolves the same Node and the same PM2 package as /usr/bin/pm2',
    { skip: (!onDebian || !debianPm2 || process.env[LAB_PM2_ENV]) && 'not a Debian host with /usr/bin/pm2' }, () => {
        const runtime = labRuntime();
        assert.equal(runtime, labRuntime(), 'resolved once per process');
        assert.equal(runtime.node.path, releaseHostProfile().node);
        assert.match(runtime.node.sha256, /^[0-9a-f]{64}$/);
        assert.equal(runtime.pm2, path.dirname(path.dirname(debianPm2)));
        assert.deepEqual(pm2Invocation(runtime, ['jlist']), { program: runtime.node.path, args: [debianPm2, 'jlist'] });
    });

test('order: explicit setting, then npm root -g of the release Node, then the repo dependency', t => {
    const { base, pm2, trust } = sandbox(t);
    const explicit = pm2(path.join(base, 'explicit'));
    const global = pm2(path.join(base, 'global/pm2'));
    const repo = pm2(path.join(base, 'repo/node_modules/pm2'));
    const seen = [];
    const globalRoot = node => { seen.push(node); return path.join(base, 'global'); };
    const options = { node: '/usr/x/bin/node', repoRoot: path.join(base, 'repo'), globalRoot, trust };
    assert.equal(resolveLabPm2({ ...options, explicit }), explicit);
    assert.equal(resolveLabPm2(options), global);
    assert.deepEqual(seen, ['/usr/x/bin/node'], 'npm root -g asked of the release Node');
    assert.equal(resolveLabPm2({ ...options, globalRoot: () => null }), repo);
    assert.throws(() => resolveLabPm2({ ...options, explicit: path.join(base, 'repo') }), /lab_pm2_explicit_invalid/);
    assert.throws(() => resolveLabPm2({ ...options, globalRoot: () => null, repoRoot: base }), /lab_pm2_unavailable/);
});

test('a group- or other-writable PM2 file, directory or ancestor is refused', t => {
    const { base, pm2, trust } = sandbox(t);
    const directory = pm2(path.join(base, 'owner/pm2'));
    assert.equal(labPm2TrustReason(directory, trust), null);
    for (const [target, mode] of [['bin/pm2', 0o664], ['bin/pm2', 0o646], ['bin', 0o775], ['..', 0o757]]) {
        const file = path.resolve(directory, target), previous = fs.statSync(file).mode & 0o777;
        fs.chmodSync(file, mode);
        assert.equal(labPm2TrustReason(directory, trust), `${file}:mode`, `${target} ${mode.toString(8)}`);
        assert.throws(() => resolveLabPm2({ explicit: directory, trust }), new RegExp(`lab_pm2_untrusted:${file}:mode`));
        fs.chmodSync(file, previous);
    }
});

test('a PM2 file owned by another user, or a link leaving the package, is refused', t => {
    const { base, pm2, trust } = sandbox(t);
    const directory = pm2(path.join(base, 'links/pm2'));
    const foreign = path.join(directory, 'package.json');
    const lstat = file => (file === foreign ? { ...fs.lstatSync(file), uid: 4242, isFile: () => true,
        isDirectory: () => false, isSymbolicLink: () => false } : trust.lstat(file));
    assert.equal(labPm2TrustReason(directory, { ...trust, lstat }), `${foreign}:owner`);
    assert.equal(labPm2TrustReason(directory, { ...trust, uid: 4242 }), `${path.dirname(directory)}:owner`, 'ancestors first');
    fs.symlinkSync('pm2', path.join(directory, 'bin/inside'));
    assert.equal(labPm2TrustReason(directory, trust), null, 'a link inside the package is fine');
    fs.symlinkSync(base, path.join(directory, 'bin/escape'));
    assert.equal(labPm2TrustReason(directory, trust), `${path.join(directory, 'bin/escape')}:link`);
    fs.unlinkSync(path.join(directory, 'bin/escape'));
    // The namespace binds the package elsewhere: an absolute target is judged on the host path, so it is
    // refused even when it names a file inside; a link to the package root is refused as in the Python lab.
    for (const [link, target] of [['bin/absolute', path.join(directory, 'bin/pm2')], ['bin/root', '..'], ['self', '.'],
        ['bin/detour', `../../${path.basename(directory)}/bin/pm2`]]) {
        fs.symlinkSync(target, path.join(directory, link));
        assert.equal(labPm2TrustReason(directory, trust), `${path.join(directory, link)}:link`, link);
        fs.unlinkSync(path.join(directory, link));
    }
    fs.symlinkSync('missing', path.join(directory, 'bin/dangling'));
    assert.equal(labPm2TrustReason(directory, trust), `${path.join(directory, 'bin/dangling')}:link`);
});

/** A factory profile on a fake Debian host; `owner` overrides the uid of the listed files. */
function fakeProfile(owner = {}) {
    const files = { '/usr/bin/node': 0, '/usr/bin/python3.13': 0, ...owner };
    const node = (uid, extra = {}) => ({ uid, mode: 0o100755, nlink: 1, isFile: () => true, isDirectory: () => false,
        isSymbolicLink: () => false, ...extra });
    const lstat = file => {
        if (file === '/usr/bin/python3') return node(0, { isFile: () => false, isSymbolicLink: () => true });
        if (Object.hasOwn(files, file)) return node(files[file]);
        if (file === '/usr/lib/python3.13' || ['/', '/usr', '/usr/bin', '/usr/lib'].includes(file)) {
            return node(0, { mode: 0o40755, isFile: () => false, isDirectory: () => true });
        }
        throw Object.assign(Error(`ENOENT: ${file}`), { code: 'ENOENT' });
    };
    return createReleaseHostProfile({ arch: () => 'x86_64', readOsRelease: () => 'ID=debian\n', readUidMap: () => '0 0 4294967295',
        lstat, realpath: file => (file === '/usr/bin/python3' ? '/usr/bin/python3.13' : (lstat(file), file)),
        runPython: () => ['/usr/lib/python313.zip', '/usr/lib/python3.13', '/usr/lib/python3.13/lib-dynload'],
        nodeVersion: () => 'v24.18.1' });
}

test('the lab refuses a user-owned Node or Python before resolving PM2', () => {
    const resolved = [];
    const options = { env: {}, sha256: () => 'a'.repeat(64), resolve: input => { resolved.push(input); return '/pm2'; } };
    assert.deepEqual(labRuntimeFrom(fakeProfile(), options), { node: { path: '/usr/bin/node', sha256: 'a'.repeat(64) }, pm2: '/pm2' });
    assert.deepEqual(resolved, [{ explicit: null, node: '/usr/bin/node' }]);
    assert.throws(() => labRuntimeFrom(fakeProfile({ '/usr/bin/node': 1000 }), options), /release_node_untrusted:\/usr\/bin\/node:owner/);
    assert.throws(() => labRuntimeFrom(fakeProfile({ '/usr/bin/python3.13': 1000 }), options),
        /release_python_untrusted:\/usr\/bin\/python3.13:owner/);
    assert.equal(resolved.length, 1, 'PM2 is never resolved for an untrusted runtime');
});

/** Run one function of lab-runtime-check.sh the way the namespace scripts source it. */
function check(...args) {
    const script = 'source "$1"; shift; "$@"';
    return spawnSync('/usr/bin/bash', ['-euo', 'pipefail', '-c', script, 'check', path.join(import.meta.dirname, 'lab-runtime-check.sh'), ...args],
        { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
}

test('inside a namespace the Node is bound by path shape, mode and the handed-in sha256', t => {
    const { base } = sandbox(t);
    fs.mkdirSync(path.join(base, 'usr/bin'), { recursive: true });
    const file = path.join(base, 'usr/bin/node-fixture');
    fs.writeFileSync(file, 'node bytes', { mode: 0o755 });
    fs.chmodSync(file, 0o755);
    const sha = createHash('sha256').update('node bytes').digest('hex');
    assert.equal(check('verify_lab_node', '/usr/bin/node-fixture', base, sha).status, 0);
    const refused = (args, reason) => {
        const result = check('verify_lab_node', ...args);
        assert.equal(result.status, 1, args.join(' '));
        assert.match(result.stderr, reason);
    };
    refused(['/usr/bin/node-fixture', base, 'b'.repeat(64)], /differ from the verified sha256/);
    refused(['/opt/node', base, sha], /malformed/);
    refused(['/usr/bin/node-fixture', base, 'not-a-digest'], /malformed/);
    fs.symlinkSync('node-fixture', path.join(base, 'usr/bin/node-link'));
    refused(['/usr/bin/node-link', base, sha], /not a canonical regular file/);
    fs.chmodSync(file, 0o775);
    refused(['/usr/bin/node-fixture', base, sha], /group- or other-writable/);
});

test('inside a namespace a PM2 package with a group- or other-writable file is refused', t => {
    const { base, pm2 } = sandbox(t);
    const directory = pm2(path.join(base, 'ns/pm2'));
    assert.equal(check('verify_lab_pm2', directory).status, 0);
    fs.chmodSync(path.join(directory, 'package.json'), 0o666);
    const result = check('verify_lab_pm2', directory);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /group- or other-writable/);
    assert.equal(check('verify_lab_pm2', path.join(base, 'ns')).status, 1, 'not a package');
});

test('a namespace needs a self-contained PM2 package; a repo dependency with hoisted modules is refused', t => {
    const { base, pm2 } = sandbox(t);
    const directory = pm2(path.join(base, 'global/pm2'));
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'pm2', dependencies: { commander: '1', chalk: '1' } }));
    fs.mkdirSync(path.join(directory, 'node_modules/commander'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'node_modules/commander/package.json'), '{}');
    assert.throws(() => assertSelfContainedPm2(directory), new RegExp(`lab_pm2_not_self_contained:${directory}:1 dependencies outside; set ${LAB_PM2_ENV}`));
    fs.mkdirSync(path.join(directory, 'node_modules/chalk'));
    fs.writeFileSync(path.join(directory, 'node_modules/chalk/package.json'), '{}');
    assert.equal(assertSelfContainedPm2(directory), directory);
    if (debianPm2) assert.equal(assertSelfContainedPm2(path.dirname(path.dirname(debianPm2))), path.dirname(path.dirname(debianPm2)));
});
