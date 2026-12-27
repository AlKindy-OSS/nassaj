/**
 * Links and copies that an ordinary Windows user may make: a junction, but no symbolic link (T-2255).
 * Needs only Node, so the Windows runner runs the same file with real junctions.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import { onSimulatedWindows } from './__tests__/simulated-windows.js';
import { linkLeadsTo, refreshReadOnlyCopy, replaceFolderLink, shareEntryOnWindows } from './shared-entry.js';

const isWindows = process.platform === 'win32';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'windows-links-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** The rights of an ordinary user: the Windows runner itself may make every link. */
async function asOrdinaryUser(work) {
    if (!isWindows) return onSimulatedWindows(work);
    const symlinkSync = fs.symlinkSync.bind(fs);
    const refusing = mock.method(fs, 'symlinkSync', (target, link, type) => {
        if (type !== 'junction') throw Object.assign(new Error('EPERM: symlink'), { code: 'EPERM' });
        symlinkSync(target, link, type);
    });
    try {
        return await work();
    } finally {
        refusing.mock.restore();
    }
}

/** Two folders with one file each, and a junction to the first inside a third. */
function linked(name) {
    const [home, other, tree] = ['home', 'other', 'tree'].map((part) => path.join(root, name, part));
    for (const folder of [home, other, tree]) fs.mkdirSync(folder, { recursive: true });
    for (const folder of [home, other]) fs.writeFileSync(path.join(folder, 'kept'), 'kept');
    const link = path.join(tree, 'link');
    shareEntryOnWindows(home, link);
    return { home, other, tree, link };
}

const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const isReadOnly = (file) => (fs.statSync(file).mode & 0o222) === 0;

test('a junction is recognised by the folder it leads to', () => asOrdinaryUser(() => {
    const { home, other, link } = linked('leads');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.deepEqual([linkLeadsTo(link, home), linkLeadsTo(link, other)], [true, false]);
    fs.writeFileSync(path.join(link, 'new'), 'new');
    assert.equal(read(home, 'new'), 'new');
    fs.unlinkSync(link);
    assert.deepEqual(fs.readdirSync(home).sort(), ['kept', 'new']);
    fs.symlinkSync(path.join(root, 'nowhere'), link, 'junction');
    assert.equal(linkLeadsTo(link, home), false, 'a dead link');
}));

test('a junction is pointed at another folder, and neither folder loses anything', async () => {
    // Elsewhere the refusal that Windows may give is imitated.
    const renameSync = fs.renameSync.bind(fs);
    const refusing = isWindows ? null : mock.method(fs, 'renameSync', (from, to) => {
        if (fs.lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink()) throw Object.assign(new Error('EPERM: rename'), { code: 'EPERM' });
        renameSync(from, to);
    });
    try {
        await asOrdinaryUser(() => {
            const { home, other, tree, link } = linked('replaced');
            for (const target of [other, home]) {
                const staged = path.join(tree, 'staged');
                fs.symlinkSync(target, staged, 'junction');
                replaceFolderLink(staged, link);
                assert.equal(linkLeadsTo(link, target), true);
            }
            assert.deepEqual([fs.readdirSync(tree), read(home, 'kept'), read(other, 'kept')], [['link'], 'kept', 'kept']);
        });
    } finally {
        refusing?.mock.restore();
    }
});

test('a rename that fails after the old junction went brings it back and reports that failure', () => asOrdinaryUser(() => {
    const { home, other, tree, link } = linked('restored');
    const staged = path.join(tree, 'staged');
    fs.symlinkSync(other, staged, 'junction');
    const held = Object.assign(new Error('EPERM: rename'), { code: 'EPERM' });
    const rename = mock.method(fs, 'renameSync', () => { throw held; });
    const warn = mock.method(console, 'warn', () => {});
    try {
        assert.throws(() => replaceFolderLink(staged, link), (error) => error === held);
        assert.equal(linkLeadsTo(link, home), true);
        const noLink = mock.method(fs, 'symlinkSync', () => { throw new Error('no new junction'); });
        try {
            assert.throws(() => replaceFolderLink(staged, link), (error) => error === held, 'a failed restore hides nothing');
        } finally {
            noLink.mock.restore();
        }
        assert.equal(warn.mock.callCount(), 1);
        assert.deepEqual([read(home, 'kept'), read(other, 'kept')], ['kept', 'kept']);
    } finally {
        rename.mock.restore();
        warn.mock.restore();
    }
}));

test('removing a folder removes its junction and never what it leads to', () => asOrdinaryUser(async () => {
    const options = { recursive: true, force: true };
    for (const [name, remove] of [
        ['sync', (folder) => fs.rmSync(folder, options)],
        ['async', (folder) => fs.promises.rm(folder, options)],
    ]) {
        const { home, tree } = linked(name);
        refreshReadOnlyCopy(path.join(home, 'kept'), path.join(tree, 'copy'));
        await remove(tree);
        assert.deepEqual([fs.existsSync(tree), read(home, 'kept')], [false, 'kept'], name);
    }
}));

test('a read-only copy follows its original, also when that is replaced or removed', () => asOrdinaryUser(() => {
    const [original, copy, own] = ['original', 'original-copy', 'own'].map((name) => path.join(root, name));
    fs.writeFileSync(original, 'old');
    refreshReadOnlyCopy(original, copy);
    assert.deepEqual([read(copy), isReadOnly(copy)], ['old', true]);
    fs.writeFileSync(`${original}.new`, 'new');
    fs.renameSync(`${original}.new`, original);
    refreshReadOnlyCopy(original, copy);
    assert.deepEqual([read(copy), isReadOnly(copy), isReadOnly(original)], ['new', true, false]);
    fs.writeFileSync(own, 'own');
    refreshReadOnlyCopy(original, own);
    fs.rmSync(original);
    for (const file of [copy, own]) refreshReadOnlyCopy(original, file);
    assert.deepEqual([fs.existsSync(copy), read(own)], [false, 'own'], 'a writable file is somebody else\'s');
}));

test('a shared file is refreshed over a read-only copy, and a link in its place is not written through', async () => {
    const [shared, copy, link] = ['shared.md', 'copy.md', 'link.md'].map((name) => path.join(root, name));
    fs.writeFileSync(shared, 'new');
    fs.writeFileSync(copy, 'old', { mode: 0o444 });
    if (!isWindows) fs.symlinkSync(shared, link);
    await asOrdinaryUser(() => {
        shareEntryOnWindows(shared, copy);
        shareEntryOnWindows(shared, link);
    });
    assert.deepEqual([read(copy), read(link), read(shared)], ['new', 'new', 'new']);
    assert.equal(fs.lstatSync(link).isFile(), true);
});

test('a file the user wrote is set aside once, never lost', () => asOrdinaryUser(() => {
    const folder = path.join(root, 'by-hand');
    const [shared, file] = ['shared', 'CLAUDE.md'].map((name) => path.join(folder, name));
    fs.mkdirSync(folder);
    fs.writeFileSync(shared, 'shared');
    fs.writeFileSync(`${file}.own`, 'an older spare');
    fs.writeFileSync(file, 'by hand');
    const warn = mock.method(console, 'warn', () => {});
    const rename = mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('held'), { code: 'EBUSY' }); });
    assert.throws(() => shareEntryOnWindows(shared, file), { message: 'platform_shared_copy_failed' });
    assert.equal(read(file), 'by hand');
    rename.mock.restore();
    for (const rules of ['shared', 'shared', 'changed']) {
        fs.writeFileSync(shared, rules);
        shareEntryOnWindows(shared, file);
        assert.equal(read(file), rules);
    }
    warn.mock.restore();
    assert.deepEqual([read(`${file}.own`), read(`${file}.own-2`)], ['an older spare', 'by hand']);
    assert.deepEqual([fs.readdirSync(folder).length, warn.mock.callCount()], [4, 1], 'one spare, one line');
}));

test('a writable file that already says the same needs no spare', () => asOrdinaryUser(() => {
    const [shared, file] = ['same-shared', 'same.md'].map((name) => path.join(root, name));
    for (const each of [shared, file]) fs.writeFileSync(each, 'same');
    shareEntryOnWindows(shared, file);
    assert.deepEqual([isReadOnly(file), fs.existsSync(`${file}.own`)], [true, false]);
}));
