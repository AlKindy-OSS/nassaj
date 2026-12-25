import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { APP_ID } from './product.cjs';
import { assertIconInside, assertInstalled, assertNothingInstalled, assertShortcuts, runInstallerTest } from './windows-installer.mjs';
import { splitCommand } from './windows-installer-interrupted.mjs';
import { assertUnchanged, fingerprint } from './windows-installer-running.mjs';

const folder = 'C:\\Users\\user\\AppData\\Local\\Programs\\Nassaj';
const uninstaller = `"${folder}\\Uninstall Nassaj.exe" /currentuser`;
const entry = { DisplayName: 'Nassaj 2.4.0.8 (test)', DisplayVersion: '2.4.8', UninstallString: uninstaller, QuietUninstallString: `${uninstaller} /S` };
const shortcut = (place) => ({ place, target: `${folder}\\Nassaj.exe`, icon: `${folder}\\Nassaj.exe,0`, appId: APP_ID });
const installed = {
  localAppData: 'C:\\Users\\user\\AppData\\Local', administrator: false, entries: [entry], machineEntries: 0,
  shortcuts: [shortcut('Programs'), shortcut('Desktop')], recovery: null,
};

test('one entry of this user, below the folder of this user, counts as installed', () => {
  assert.equal(assertInstalled(installed), folder);
  for (const [change, message] of [
    [{ entries: [] }, /one entry/], [{ entries: [entry, entry] }, /one entry/], [{ machineEntries: 1 }, /whole computer/],
    [{ localAppData: 'C:\\Users\\other\\AppData\\Local' }, /outside/],
    [{ recovery: '"C:\\setup.exe" --updated' }, /recovery/],
  ]) assert.throws(() => assertInstalled({ ...installed, ...change }), message);
});

test('both shortcuts must open the installed program with its own icon and identity', () => {
  assertShortcuts(installed, folder);
  const [start, desktop] = installed.shortcuts;
  for (const [shortcuts, message] of [
    [[start], /Desktop/], [[desktop], /Programs/],
    [[start, { ...desktop, target: 'C:\\other.exe' }], /target/], [[start, { ...desktop, icon: 'C:\\other.ico,0' }], /icon/],
    [[{ ...start, appId: 'other' }, desktop], /identity/],
  ]) assert.throws(() => assertShortcuts({ ...installed, shortcuts }, folder), message);
});

test('an entry or a shortcut that stays behind is not an uninstall', () => {
  assertNothingInstalled({ ...installed, entries: [], shortcuts: [] });
  assert.throws(() => assertNothingInstalled({ ...installed, shortcuts: [] }));
  assert.throws(() => assertNothingInstalled({ ...installed, entries: [] }));
  assert.throws(() => assertNothingInstalled({ ...installed, entries: [], shortcuts: [], recovery: 'x' }));
});

test('a command of the registry is split like Windows does it', () => {
  assert.deepEqual(splitCommand(entry.QuietUninstallString), { file: `${folder}\\Uninstall Nassaj.exe`, args: ['/currentuser', '/S'] });
});

test('a program without every image of the icon is refused', (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-icon-')), 'program.exe');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  fs.writeFileSync(file, 'MZ small-image');
  const images = [{ size: 16, bytes: Buffer.from('small-image') }, { size: 256, bytes: Buffer.from('large-image') }];
  assertIconInside(file, images.slice(0, 1));
  assert.throws(() => assertIconInside(file, images), /256/);
});

test('a changed, new or missing file of the installation is noticed', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-folder-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'resources'));
  const file = path.join(root, 'resources', 'desktop.json');
  fs.writeFileSync(file, 'one');
  const before = fingerprint(root);
  assertUnchanged(before, fingerprint(root));
  fs.writeFileSync(file, 'other');
  assert.throws(() => assertUnchanged(before, fingerprint(root)), /1 installed files changed/);
  fs.rmSync(file);
  assert.throws(() => assertUnchanged(before, fingerprint(root)), /1 installed files changed/);
});

test('a missing installer never counts as an installed application', async () => {
  await assert.rejects(runInstallerTest({ installer: undefined, disposable: true }), /Name the installer/);
  await assert.rejects(runInstallerTest({ installer: process.execPath, disposable: false }), /disposable/);
});
