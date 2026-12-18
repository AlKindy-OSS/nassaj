/** ADR-265 S1: the release host profile (layout table, root-only Node and Python discovery). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const profileModule = await import('./lib/release-host-profile.mjs').catch(error => ({ loadError: error }));
const { HOST_LAYOUTS, RELEASE_NODE_MAJOR, createReleaseHostProfile, releaseHostProfile } = profileModule;

// The literal list release-build-workspace.mjs pinned before ADR-265 (8ae99a4e9).
const OLD_OS_PATHS = ['/usr/bin/node', '/usr/bin/env', '/usr/bin/tar', '/usr/bin/gzip', '/bin/sh',
    '/lib64/ld-linux-x86-64.so.2', ...['libdl.so.2', 'libstdc++.so.6', 'libm.so.6', 'libgcc_s.so.1',
        'libpthread.so.0', 'libc.so.6', 'ld-linux-x86-64.so.2', 'libacl.so.1', 'libselinux.so.1',
        'libresolv.so.2', 'libutil.so.1', 'librt.so.1', 'libpcre2-8.so.0'].map(name => `/lib/x86_64-linux-gnu/${name}`)];
const FEDORA_LIBS = ['libc.so.6', 'libdl.so.2', 'libm.so.6', 'libpthread.so.0', 'libstdc++.so.6', 'libgcc_s.so.1',
    'libacl.so.1', 'libselinux.so.1', 'libpcre2-8.so.0', 'libtinfo.so.6', 'libresolv.so.2', 'libutil.so.1', 'librt.so.1'];
const ROOT_NODE = '/usr/local/lib/nassaj-node/bin/node';
const osRelease = (() => { try { return fs.readFileSync('/etc/os-release', 'utf8'); } catch { return ''; } })();
const onDebian = /^ID=debian$/m.test(osRelease) && process.arch === 'x64';

test('module loads', () => assert.equal(profileModule.loadError, undefined, String(profileModule.loadError)));

/** A fake root filesystem: every listed directory is root-owned 0755 unless overridden. */
function fakeHost({ id = 'debian', idLike = '', arch = 'x86_64', files = {}, links = {}, dirs = {}, version = 'v24.18.1',
    sysPath = null } = {}) {
    const calls = { python: [], node: [] };
    const dir = target => dirs[target] ?? { uid: 0, mode: 0o40755 };
    const lstat = target => {
        if (links[target]) return stat({ symlink: true, uid: 0, mode: 0o120777, nlink: 1 });
        if (files[target]) return stat({ uid: 0, mode: 0o100755, nlink: 1, ...files[target] });
        if ([...Object.keys(files), ...Object.keys(dirs)].some(file => file.startsWith(`${target}/`)) || dirs[target] || target === '/') {
            return stat({ dir: true, ...dir(target) });
        }
        throw Object.assign(Error(`ENOENT: ${target}`), { code: 'ENOENT' });
    };
    const realpath = target => {
        if (links[target]) return realpath(links[target]);
        lstat(target);
        return files[target]?.real ?? target;
    };
    const deps = {
        arch: () => arch,
        readOsRelease: () => `ID=${id}\n${idLike ? `ID_LIKE="${idLike}"\n` : ''}`,
        lstat, realpath,
        runPython: file => { calls.python.push(file); return sysPath ?? defaultSysPath(file); },
        nodeVersion: file => { calls.node.push(file); return version; },
    };
    return { deps, calls };
}
function stat({ dir = false, symlink = false, uid, mode, nlink = 1 }) {
    return { uid, mode, nlink, isFile: () => !dir && !symlink, isDirectory: () => dir, isSymbolicLink: () => symlink };
}
function defaultSysPath(file) {
    if (file === '/usr/bin/python3.15') return ['/usr/lib64/python315.zip', '/usr/lib64/python3.15', '/usr/lib64/python3.15/lib-dynload'];
    return ['/usr/lib/python313.zip', '/usr/lib/python3.13', '/usr/lib/python3.13/lib-dynload'];
}
const debianFiles = (extra = {}) => ({ '/usr/bin/node': {}, '/usr/bin/python3.13': {}, ...extra });
const debianDirs = { '/usr/lib/python3.13': { uid: 0, mode: 0o40755 } };
const fedoraFiles = (extra = {}) => ({ '/usr/bin/node': {}, [ROOT_NODE]: {}, '/usr/bin/python3.15': {}, ...extra });
const fedoraHost = (options = {}) => fakeHost({ id: 'fedora', files: fedoraFiles(options.files), dirs: { '/usr/lib64/python3.15': { uid: 0, mode: 0o40755 } },
    links: { '/usr/bin/python3': '/usr/bin/python3.15', ...options.links }, ...options.rest });

test('Debian live host: the profile reproduces every pre-ADR-265 constant', { skip: !onDebian && 'not a Debian x86_64 host' }, () => {
    const profile = releaseHostProfile();
    assert.equal(profile, releaseHostProfile(), 'memoized per process');
    assert.equal(Object.isFrozen(profile), true);
    assert.equal(profile.key, 'debian-x86_64');
    assert.equal(profile.node, '/usr/bin/node');
    assert.equal(fs.lstatSync(profile.node).nlink, 1);
    assert.deepEqual({ ...profile.python }, { path: '/usr/bin/python3.13', stdlib: '/usr/lib/python3.13',
        zip: '/usr/lib/python313.zip', searchPath: ['/usr/lib/python313.zip', '/usr/lib/python3.13', '/usr/lib/python3.13/lib-dynload'] });
    assert.deepEqual(profile.osPaths.map(entry => entry.namespacePath), OLD_OS_PATHS);
    assert.deepEqual(profile.osPaths.map(entry => entry.hostPath), OLD_OS_PATHS);
    assert.equal(profile.layout.shell, '/bin/sh');
    assert.equal(profile.layout.libraryDirectory, '/lib/x86_64-linux-gnu');
});

test('layout table is frozen data with exactly the ADR-265 Debian and fedora entries', () => {
    assert.deepEqual(Object.keys(HOST_LAYOUTS).sort(), ['debian-x86_64', 'fedora-x86_64']);
    assert.equal(Object.isFrozen(HOST_LAYOUTS), true);
    for (const layout of Object.values(HOST_LAYOUTS)) {
        assert.equal(Object.isFrozen(layout) && Object.isFrozen(layout.os) && layout.os.every(Object.isFrozen), true);
        assert.equal(layout.pythonCandidate, '/usr/bin/python3');
        assert.equal(layout.os.some(entry => entry.namespacePath === '/usr/bin/node'), false, 'node comes from discovery');
    }
    assert.deepEqual(HOST_LAYOUTS['debian-x86_64'].os.map(entry => entry.namespacePath), OLD_OS_PATHS.slice(1));
    assert.deepEqual(HOST_LAYOUTS['fedora-x86_64'].os.map(entry => [entry.namespacePath, entry.hostPath]), [
        ['/usr/bin/env', '/usr/bin/env'], ['/usr/bin/tar', '/usr/bin/tar'], ['/usr/bin/gzip', '/usr/bin/gzip'],
        ['/bin/sh', '/usr/bin/bash'], ['/lib64/ld-linux-x86-64.so.2', '/lib64/ld-linux-x86-64.so.2'],
        ...FEDORA_LIBS.map(name => [`/lib64/${name}`, `/lib64/${name}`])]);
    assert.equal(HOST_LAYOUTS['fedora-x86_64'].libraryDirectory, '/usr/lib64');
});

test('release Node major equals .nvmrc', () => {
    const major = fs.readFileSync(path.join(root, '.nvmrc'), 'utf8').trim().replace(/^v/, '');
    assert.equal(String(RELEASE_NODE_MAJOR), major);
});

test('Debian factory: absent first candidate resolves /usr/bin/node exactly as today', () => {
    const { deps, calls } = fakeHost({ files: debianFiles(), links: { '/usr/bin/python3': '/usr/bin/python3.13' }, dirs: debianDirs });
    const profile = createReleaseHostProfile(deps);
    assert.equal(profile.node, '/usr/bin/node');
    assert.deepEqual(calls.node, ['/usr/bin/node']);
    assert.equal(profile.python.path, '/usr/bin/python3.13');
    assert.deepEqual(profile.osPaths.map(entry => entry.hostPath), OLD_OS_PATHS);
});

test('fedora factory: root Node 24 and /usr/lib64 Python, /usr/bin/node never reached', () => {
    const { deps, calls } = fedoraHost({ files: { '/usr/bin/node': { real: '/usr/bin/node-22' } } });
    const profile = createReleaseHostProfile(deps);
    assert.equal(profile.key, 'fedora-x86_64');
    assert.equal(profile.node, ROOT_NODE);
    assert.deepEqual(calls.node, [ROOT_NODE]);
    assert.deepEqual({ ...profile.python }, { path: '/usr/bin/python3.15', stdlib: '/usr/lib64/python3.15',
        zip: '/usr/lib64/python315.zip', searchPath: ['/usr/lib64/python315.zip', '/usr/lib64/python3.15', '/usr/lib64/python3.15/lib-dynload'] });
    assert.deepEqual(profile.osPaths[0], { namespacePath: '/usr/bin/node', hostPath: ROOT_NODE });
    assert.deepEqual(profile.osPaths.find(entry => entry.namespacePath === '/bin/sh'), { namespacePath: '/bin/sh', hostPath: '/usr/bin/bash' });
});

test('a present-but-bad first Node candidate is an error with its reason, never a fallthrough', async t => {
    const cases = {
        owner: { files: { [ROOT_NODE]: { uid: 1000 } } },
        symlink: { links: { [ROOT_NODE]: '/usr/bin/node' } },
        mode: { files: { [ROOT_NODE]: { mode: 0o100775 } } },
        nlink: { files: { [ROOT_NODE]: { nlink: 2 } } },
        prefix: { files: { [ROOT_NODE]: { real: '/home/user/.local/opt/node24/bin/node' } } },
        ancestor: { dirs: { '/usr/local/lib/nassaj-node/bin': { uid: 1000, mode: 0o40755 } } },
        'ancestor-mode': { dirs: { '/usr/local/lib/nassaj-node': { uid: 0, mode: 0o40775 } } },
        major: { version: 'v22.22.0' },
    };
    for (const [reason, options] of Object.entries(cases)) await t.test(reason, () => {
        const { deps, calls } = fakeHost({ files: debianFiles({ [ROOT_NODE]: {}, ...options.files }),
            links: { '/usr/bin/python3': '/usr/bin/python3.13', ...options.links }, dirs: { ...debianDirs, ...options.dirs },
            version: options.version });
        const profile = createReleaseHostProfile(deps);
        const code = `release_node_untrusted:${ROOT_NODE}:${reason.replace('ancestor-mode', 'ancestor')}`;
        assert.throws(() => profile.node, new RegExp(`^Error: ${code}$`));
        assert.throws(() => profile.osPaths, new RegExp(code));
        assert.deepEqual(calls.node, reason === 'major' ? [ROOT_NODE] : [], 'no candidate runs before its checks pass');
    });
});

test('no trusted Node at all gives release_node_unavailable; Python stays usable', () => {
    const { deps } = fakeHost({ files: { '/usr/bin/python3.13': {} }, links: { '/usr/bin/python3': '/usr/bin/python3.13' }, dirs: debianDirs });
    const profile = createReleaseHostProfile(deps);
    assert.throws(() => profile.node, /^Error: release_node_unavailable$/);
    assert.equal(profile.python.path, '/usr/bin/python3.13');
});

test('Python realpath or ancestor that is not root-only is refused before it is executed', async t => {
    const cases = {
        owner: { files: { '/usr/bin/python3.15': { uid: 1000 } } },
        mode: { files: { '/usr/bin/python3.15': { mode: 0o100757 } } },
        ancestor: { rest: { dirs: { '/usr/bin': { uid: 1000, mode: 0o40755 }, '/usr/lib64/python3.15': { uid: 0, mode: 0o40755 } } } },
        prefix: { links: { '/usr/bin/python3': '/home/user/python3.15' }, files: { '/home/user/python3.15': {} } },
    };
    for (const [reason, options] of Object.entries(cases)) await t.test(reason, () => {
        const { deps, calls } = fedoraHost(options);
        const profile = createReleaseHostProfile(deps);
        assert.throws(() => profile.python, new RegExp(`^Error: release_python_untrusted:[^:]+:${reason}$`));
        assert.deepEqual(calls.python, [], 'the spawn spy proves no execution');
    });
});

test('Python search path, zip and stdlib are validated after the single discovery run', async t => {
    const bad = {
        release_python_search_path: { sysPath: ['/usr/lib64/python3.15', '/usr/lib64/python315.zip', '/usr/lib64/python3.15/lib-dynload'] },
        release_python_zip_present: { files: { '/usr/lib64/python315.zip': {} } },
        release_python_stdlib: { dirs: { '/usr/lib64/python3.15': { uid: 1000, mode: 0o40755 } } },
    };
    for (const [code, options] of Object.entries(bad)) await t.test(code, () => {
        const { deps, calls } = fedoraHost({ files: options.files, rest: { sysPath: options.sysPath,
            dirs: { '/usr/lib64/python3.15': { uid: 0, mode: 0o40755 }, ...options.dirs } } });
        const profile = createReleaseHostProfile(deps);
        assert.throws(() => profile.python, new RegExp(`^Error: ${code}`));
        assert.equal(calls.python.length, 1);
    });
});

test('A1.2: the profile refuses to resolve inside a user namespace', () => {
    const files = debianFiles(), links = { '/usr/bin/python3': '/usr/bin/python3.13' };
    for (const map of ['         0       1000          1\n', '         0          0          1\n', '1000 1000 1\n', '']) {
        const host = fakeHost({ files, links });
        assert.throws(() => createReleaseHostProfile({ ...host.deps, readUidMap: () => map }), /^Error: release_host_profile_user_namespace$/);
        assert.deepEqual(host.calls, { python: [], node: [] }, 'nothing is executed');
    }
    const host = fakeHost({ files, links });
    assert.equal(createReleaseHostProfile({ ...host.deps, readUidMap: () => '         0          0 4294967295\n' }).key, 'debian-x86_64');
});

test('unknown distro or architecture fails closed; ID_LIKE selects the family', () => {
    const unknown = fakeHost({ id: 'arch' });
    assert.throws(() => createReleaseHostProfile(unknown.deps), /^Error: release_host_profile_unsupported:arch-x86_64$/);
    const arm = fakeHost({ id: 'debian', arch: 'aarch64' });
    assert.throws(() => createReleaseHostProfile(arm.deps), /^Error: release_host_profile_unsupported:debian-aarch64$/);
    const ubuntu = fakeHost({ id: 'ubuntu', idLike: 'debian', files: debianFiles(), links: { '/usr/bin/python3': '/usr/bin/python3.13' } });
    assert.equal(createReleaseHostProfile(ubuntu.deps).key, 'debian-x86_64');
});

test('guard: no non-test file calls the factory seam', () => {
    const listed = spawnSync('git', ['-C', root, 'ls-files', '-z', '--', 'scripts', 'server', 'shared', 'src'], { encoding: 'utf8' });
    assert.equal(listed.status, 0);
    const offenders = listed.stdout.split('\0').filter(file => /\.(m?js|cjs|ts|tsx)$/.test(file)
        && !/\.test\.|__tests__|\.fixture\./.test(file) && file !== 'scripts/lib/release-host-profile.mjs'
        // Generated from oid-control-capsule.source.mjs, which bundles the module itself (checked above).
        && file !== 'scripts/oid-control-capsule.mjs'
        && fs.existsSync(path.join(root, file))
        && fs.readFileSync(path.join(root, file), 'utf8').includes('createReleaseHostProfile'));
    assert.deepEqual(offenders, []);
});

test('the profile module imports only node: builtins and the builtin-only shared Python discovery', () => {
    const source = fs.readFileSync(path.join(root, 'scripts/lib/release-host-profile.mjs'), 'utf8');
    const imports = [...source.matchAll(/^import\s.*?from\s+'([^']+)'/gm)].map(match => match[1]);
    assert.ok(imports.length > 0);
    // A1.1: the Python discovery is shared with the dual-use transport; it is builtin-only itself.
    assert.deepEqual(imports.filter(name => !name.startsWith('node:')), ['./root-python-runtime.mjs']);
    assert.doesNotMatch(source, /process\.env|import\.meta/);
});

test('--suggest prints a reviewable draft from ld.so --list and never feeds the runtime', { skip: process.arch !== 'x64' && 'x86_64 only' }, () => {
    const cli = path.join(root, 'scripts/release-host-profile.mjs');
    const run = spawnSync(process.execPath, [cli, '--suggest'], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, 0, run.stderr);
    const draft = JSON.parse(run.stdout);
    assert.match(draft.key, /^[a-z0-9_.-]+-x86_64$/);
    assert.ok(draft.os.some(entry => /\/libc\.so\.6$/.test(entry.hostPath)));
    assert.ok(draft.os.some(entry => entry.namespacePath === '/bin/sh'));
    assert.match(draft.note, /dlopen/);
    const wrong = spawnSync(process.execPath, [cli, '--apply'], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(wrong.status, 2);
});
