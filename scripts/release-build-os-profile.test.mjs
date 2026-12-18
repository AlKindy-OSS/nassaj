/** ADR-265 S4: the build-namespace OS list comes from the host profile; Debian records stay byte-equal. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { releaseHostProfile } from './lib/release-host-profile.mjs';
import {
    compilerLinkInput, measuredFile, measuredOperatingSystem, verifyBuildControls, verifyWorkspaceInputs,
} from './lib/release-build-workspace.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASELINE = '8ae99a4e9';
const onDebian = /^ID=debian$/m.test((() => { try { return fs.readFileSync('/etc/os-release', 'utf8'); } catch { return ''; } })());
const debianOnly = !onDebian && 'the 8ae99a4e9 list is Debian-only';

function scratch(t, prefix) {
    fs.mkdirSync(path.join(ROOT, '.artifacts'), { recursive: true });
    const directory = fs.mkdtempSync(path.join(ROOT, `.artifacts/${prefix}-`));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

/** Import release-build-workspace.mjs exactly as committed at 8ae99a4e9 (its closure is builtin-only). */
async function baselineModule(t) {
    const directory = scratch(t, 's4-baseline');
    for (const file of ['scripts/lib/release-build-workspace.mjs', 'scripts/patch-codex-sdk-image-only.mjs']) {
        const shown = spawnSync('/usr/bin/git', ['show', `${BASELINE}:${file}`], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });
        assert.equal(shown.status, 0, String(shown.stderr));
        fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
        fs.writeFileSync(path.join(directory, file), shown.stdout);
    }
    return import(pathToFileURL(path.join(directory, 'scripts/lib/release-build-workspace.mjs')).href);
}

test('Debian: measuredOperatingSystem() JSON is deep-equal to 8ae99a4e9', { skip: debianOnly }, async t => {
    const baseline = await baselineModule(t);
    const before = JSON.parse(JSON.stringify(baseline.measuredOperatingSystem()));
    assert.deepEqual(JSON.parse(JSON.stringify(measuredOperatingSystem())), before);
    assert.equal(JSON.stringify(measuredOperatingSystem()), JSON.stringify(before), 'byte-equal JSON');
});

test('the list is the profile list: measure hostPath, record namespacePath and its canonical host file', () => {
    const profile = releaseHostProfile();
    const records = measuredOperatingSystem();
    assert.deepEqual(records.map(record => record.path), profile.osPaths.map(entry => entry.namespacePath));
    assert.deepEqual(records.map(record => record.canonical), profile.osPaths.map(entry => fs.realpathSync(entry.hostPath)));
    assert.equal(records[0].path, '/usr/bin/node');
    assert.equal(records[0].canonical, profile.node);
    const shell = fs.realpathSync('/usr/bin/bash');
    const [mapped] = measuredOperatingSystem([{ namespacePath: '/bin/sh', hostPath: '/usr/bin/bash' }]);
    assert.deepEqual(mapped, { path: '/bin/sh', canonical: shell, ...measuredFile(shell) });
});

test('a non-root or group-writable host file is still refused', t => {
    const file = path.join(scratch(t, 's4-untrusted'), 'tool');
    fs.writeFileSync(file, 'x', { mode: 0o755 });
    assert.throws(() => measuredOperatingSystem([{ namespacePath: '/usr/bin/tool', hostPath: file }]), /build_os_file/);
});

test('build_os_extra_or_missing still fires for an extra file in a copied profile OS tree', t => {
    const root = scratch(t, 's4-extra');
    const os = measuredOperatingSystem();
    for (const record of os) {
        const target = path.join(root, record.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(record.canonical, target);
        fs.chmodSync(target, record.mode);
    }
    fs.mkdirSync(path.join(root, 'workspace/node_modules'), { recursive: true });
    const plan = { kind: 'owner-reviewed-local-build/v1', profile: 'local-forward-349/v2', source: [], dependencies: [],
        directories: { source: [], dependencies: [] }, os };
    verifyWorkspaceInputs(plan, root);
    const extra = path.join(root, path.dirname(os.at(-1).path), 'libextra.so.1');
    fs.writeFileSync(extra, 'shadow');
    assert.throws(() => verifyWorkspaceInputs(plan, root), /build_os_extra_or_missing/);
    fs.rmSync(extra);
    verifyWorkspaceInputs(plan, root);
});

test('compiler link inputs: -print-file-name first, -print-prog-name only when that is not absolute', () => {
    const query = answers => (file, args) => { assert.equal(file, '/usr/bin/cc'); return `${answers[args[0]] ?? args[0].split('=')[1]}\n`; };
    // Debian: -print-file-name answers, -print-prog-name is never asked.
    assert.equal(compilerLinkInput('liblto_plugin.so', query({ '-print-file-name=liblto_plugin.so': '/usr/lib/gcc/x86_64-linux-gnu/14/liblto_plugin.so',
        '-print-prog-name=liblto_plugin.so': '/never' })), '/usr/lib/gcc/x86_64-linux-gnu/14/liblto_plugin.so');
    // Fedora keeps the LTO plugin under libexec: -print-file-name echoes the bare name back.
    assert.equal(compilerLinkInput('liblto_plugin.so', query({ '-print-prog-name=liblto_plugin.so': '/usr/libexec/gcc/x86_64-redhat-linux/16/liblto_plugin.so' })),
        '/usr/libexec/gcc/x86_64-redhat-linux/16/liblto_plugin.so');
    assert.equal(compilerLinkInput('Scrt1.o', query({ '-print-file-name=Scrt1.o': '/usr/lib/gcc/x/16/../../../../lib64/Scrt1.o' })), '/usr/lib64/Scrt1.o');
    assert.throws(() => compilerLinkInput('libmissing.so', query({})), /^Error: build_control_link_input$/);
});

/** A real root-owned, hard-linked (nlink > 1) regular file without group/other write here, or null. */
function hardLinkedRootFile() {
    for (const file of ['/usr/bin/gcc', '/usr/lib64/Scrt1.o', '/usr/bin/perl', '/usr/bin/unzip']) {
        try {
            const info = fs.lstatSync(file);
            if (info.isFile() && info.uid === 0 && !(info.mode & 0o022) && info.nlink > 1) return file;
        } catch { /* not on this host */ }
    }
    return null;
}

test('ADR-265 A2: a root-owned hard-linked toolchain file is accepted and its nlink recorded',
    { skip: !hardLinkedRootFile() && 'no root-owned hard-linked file here' }, () => {
        const file = hardLinkedRootFile();
        const { nlink } = fs.lstatSync(file);
        const [record] = measuredOperatingSystem([{ namespacePath: '/usr/bin/tool', hostPath: file }]);
        assert.deepEqual(record, { path: '/usr/bin/tool', canonical: file, ...measuredFile(file), nlink });
        // Build controls are re-measured as a whole record, so a link count change is a control change.
        const [control] = measuredOperatingSystem([{ namespacePath: file, hostPath: file }]);
        verifyBuildControls([control]);
        assert.throws(() => verifyBuildControls([{ ...control, nlink: nlink + 1 }]), /build_control_changed/);
        const single = { ...control };
        delete single.nlink;
        assert.throws(() => verifyBuildControls([single]), /build_control_changed/);
    });

test('ADR-265 A2: a single-link record carries no nlink key (Debian records stay byte-equal)', () => {
    const [node] = measuredOperatingSystem();
    assert.equal(fs.lstatSync(node.canonical).nlink, 1, 'the release Node keeps nlink 1 (profile, D1)');
    assert.equal(Object.hasOwn(node, 'nlink'), false);
});

test('ADR-265 A2: a hard-linked file that is not root-owned is still refused', t => {
    const directory = scratch(t, 'a2-user-link');
    const file = path.join(directory, 'tool');
    fs.writeFileSync(file, 'x', { mode: 0o755 });
    fs.linkSync(file, path.join(directory, 'tool-link'));
    assert.equal(fs.lstatSync(file).nlink, 2);
    assert.throws(() => measuredOperatingSystem([{ namespacePath: '/usr/bin/tool', hostPath: file }]), /build_os_file/);
});
