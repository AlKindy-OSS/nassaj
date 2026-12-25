import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import feed from './feed.cjs';
import { describe, startReleases } from './feed.fixture.cjs';
import { assertOlder, buildInstaller, describeInstaller, installerConfig } from './package-installer.mjs';
import product from './product.cjs';
import settings from './settings.cjs';
import { WINDOW_FILES } from './window-folder.mjs';
import { ICON_SIZES, createIcon, iconImages } from './windows-icon.mjs';
import { EXIT_CODES } from './windows-installer-running.mjs';

const { APP_ID, BUILD_MARK, FEED_FILE, INSTALLER_NAME, OPEN_AFTER_UPDATE, UNINSTALLER_NAME, UPDATER_CACHE, dataPlaces } = product;
const desktop = import.meta.dirname;
const build = { version: '2.4.0.8', testBuild: false, icon: 'C:\\stage\\resources\\nassaj.ico', output: 'C:\\out' };

test('the file name is fixed for the updater, and a test build says in Windows that it is one', () => {
  const user = installerConfig(build);
  assert.equal(user.extraMetadata.version, '2.4.8', 'the updater orders the three-part version');
  assert.equal(user.nsis.artifactName, 'Nassaj-Setup-x64.exe');
  assert.equal(user.directories.output, build.output);
  assert.equal(user.publish, null, 'electron-builder writes no latest.yml of its own');
  assert.equal(user.nsis.uninstallDisplayName, 'Nassaj 2.4.0.8');
  assert.equal(installerConfig({ ...build, testBuild: true }).nsis.uninstallDisplayName, 'Nassaj 2.4.0.8 (test)');
  // The release reads this line in the installer and refuses everything but the published build (ADR-276 D8).
  assert.equal(user.copyright, BUILD_MARK.user);
  assert.equal(installerConfig({ ...build, testBuild: true }).copyright, BUILD_MARK.test);
});

test('it installs for one user without administrator rights and keeps the data', () => {
  const { appId, productName, win, nsis } = installerConfig(build);
  assert.equal(appId, APP_ID);
  assert.equal(productName, 'Nassaj');
  assert.deepEqual(win, { icon: build.icon, requestedExecutionLevel: 'asInvoker' });
  assert.equal(nsis.oneClick, true);
  assert.equal(nsis.perMachine, false);
  assert.equal(nsis.packElevateHelper, false);
  assert.equal(nsis.createDesktopShortcut, true);
  assert.equal(nsis.createStartMenuShortcut, true);
  assert.equal(nsis.shortcutName, 'Nassaj');
  assert.equal(nsis.runAfterFinish, true);
  assert.equal(nsis.deleteAppDataOnUninstall, false);
  // NSIS falls back to the first language on a computer that has neither.
  assert.deepEqual(nsis.installerLanguages, ['en_US', 'ar_SA']);
  assert.equal(nsis.differentialPackage, false, 'no block map is published');
});

test('the uninstaller names every place where data is kept, in both languages', () => {
  const script = fs.readFileSync(path.join(desktop, 'installer.nsh'), 'utf8');
  // The first page of the launcher takes its places from the same list.
  const folders = { home: '$PROFILE', roaming: '$APPDATA', local: '$LOCALAPPDATA' };
  const places = Object.values(dataPlaces(folders)).map((place) => place.replaceAll(path.sep, '\\').replace(/(?<=APPDATA\\)Nassaj$/, '${PRODUCT_FILENAME}'));
  assert.equal(places.length, 6);
  for (const language of ['1033', '1025']) {
    const [, question] = new RegExp(`LangString areYouSureToUninstall ${language} "(.*)"`).exec(script);
    for (const place of places) assert.ok(question.includes(`${place}$\\r$\\n`), `${language}: ${place}`);
    assert.ok(question.length < 1000, 'NSIS cuts a text at 1024 characters');
  }
});

test('the installer never ends Nassaj itself, and a silent run leaves with its own exit code', () => {
  const script = fs.readFileSync(path.join(desktop, 'installer.nsh'), 'utf8');
  assert.match(script, /^!macro customCheckAppRunning$/m);
  assert.match(script, /^!define NASSAJ_WAIT_SECONDS 60$/m);
  assert.equal(EXIT_CODES.cancelled, Number(/^!define NASSAJ_EXIT_CANCELLED (\d+)$/m.exec(script)[1]));
  assert.equal(EXIT_CODES.oldVersionKept, Number(/^!define NASSAJ_EXIT_OLD_VERSION_KEPT (\d+)$/m.exec(script)[1]));
  assert.equal(EXIT_CODES.running, Number(/^!define NASSAJ_EXIT_RUNNING (\d+)$/m.exec(script)[1]));
  assert.equal(EXIT_CODES.notUnpacked, Number(/^!define NASSAJ_EXIT_NOT_UNPACKED (\d+)\b/m.exec(script)[1]));
  assert.doesNotMatch(script, /taskkill/i);
  assert.equal(script.match(/Stop-Process/g).length, 1);
  assert.match(script, /-notin '\$\{APP_EXECUTABLE_FILENAME\}', '\$\{UNINSTALL_FILENAME\}' \}/);
  assert.match(script, /-lt \$\{NASSAJ_SAVE_SECONDS\} .*'node\.exe'.*Start-Sleep 1.*Stop-Process/);
  assert.match(script, /^!define NASSAJ_SAVE_SECONDS 20$/m);
});

test('the recovery stays until all files are unpacked, not only Nassaj.exe', () => {
  const [, unpack] = /^!macro extractUsing7za FILE$(.*?)^!macroend$/ms.exec(fs.readFileSync(path.join(desktop, 'installer-extract.nsh'), 'utf8'));
  assert.match(unpack, /Nsis7z::Extract[^]*GetSize\} "\$INSTDIR"[^]*If\} \$R0 < \$\{APP_64_UNPACKED_SIZE\}\n[^]*FileExists\} "\$appExe"\n[^]*NOT_UNPACKED\}\n\s+Quit/);
  assert.doesNotMatch(unpack, /nassajForgetRecovery/);
  const template = path.join(desktop, 'node_modules', 'app-builder-lib', 'templates', 'nsis', 'installSection.nsh');
  assert.match(fs.readFileSync(template, 'utf8'), /insertmacro installApplicationFiles[^]*insertmacro customInstall$/m, 'the entry is removed in customInstall');
});

test('Nassaj opened during an update opens after it: the launcher and the installer mean the same file', () => {
  const script = fs.readFileSync(path.join(desktop, 'installer.nsh'), 'utf8');
  assert.ok(script.includes(`!define NASSAJ_OPEN_AFTER "$APPDATA\\\${PRODUCT_FILENAME}\\${OPEN_AFTER_UPDATE}"`));
  const [, end] = /^!macro customInstall$(.*?)^!macroend$/ms.exec(script);
  assert.match(end, /nassajTakeWish[^]*AndIf\} \$R0 = 0[^]*quitSuccess/);
  const [, kept] = /^!macro customUnInstallCheck$(.*?)^!macroend$/ms.exec(script);
  assert.match(kept, /nassajTakeWish[^]*OrIf\} \$R1 = 1[^]*Exec '"\$appExe"'/);
  assert.equal(UNINSTALLER_NAME, 'Uninstall Nassaj.exe', 'electron-builder names it after the product');
});

test('the icon holds every size that Windows shows, each a readable image of that size', async () => {
  const images = iconImages(await createIcon(path.join(desktop, '..', 'public', 'logo.svg')));
  assert.deepEqual(images.map(({ size }) => size), ICON_SIZES);
  assert.equal(Math.min(...ICON_SIZES), 16);
  assert.equal(Math.max(...ICON_SIZES), 256);
  for (const { size, bytes } of images) {
    assert.equal(bytes.toString('latin1', 1, 4), 'PNG');
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [size, size]);
  }
});

test('the names that keep the data and the updates of an installed copy do not change', () => {
  const { name, productName } = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8'));
  assert.equal(productName, 'Nassaj', 'the uninstall text names %APPDATA%\\<productName>');
  assert.equal(UPDATER_CACHE, `${name}-updater`);
});

test('only a test build can be packed as an older version, and only as an older one', () => {
  const staged = { version: '2.4.0.10', testBuild: true };
  for (const older of ['2.4.0.9', '2.3.64.999', '1.9.9.999']) assertOlder(older, staged);
  for (const other of ['2.4.0.10', '2.4.0.11', '2.4.1.0', '3.0.0.0']) assert.throws(() => assertOlder(other, staged), /not an older/);
  for (const other of ['2.4', 'x', '2.4.9']) assert.throws(() => assertOlder(other, staged), /no Windows form/);
  assert.throws(() => assertOlder('2.4.0.9', { ...staged, testBuild: false }), /Only a test build/);
});

test('an unfit folder never reaches the packer (A14)', async (t) => {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-stage-'));
  t.after(() => fs.rmSync(stage, { recursive: true, force: true }));
  const resources = path.join(stage, 'resources');
  const write = (file, text = 'x') => {
    fs.mkdirSync(path.dirname(path.join(stage, file)), { recursive: true });
    fs.writeFileSync(path.join(stage, file), text);
  };
  for (const file of [...WINDOW_FILES, 'resources/launcher/main.cjs', 'resources/launcher/screen/index.html', 'resources/runtime/node.exe',
    'resources/runtime/dist/index.html', 'resources/runtime/dist-server/server/index.js']) write(file);
  write('resources/runtime/package.json', '{"version":"2.4.0.9"}');
  await assert.rejects(buildInstaller(stage), /desktop\.json/);
  settings.writeSettings(resources, { version: '2.4.0.8', testBuild: false });
  await assert.rejects(buildInstaller(stage), /says 2\.4\.0\.8, the server is 2\.4\.0\.9/);
  settings.writeSettings(resources, { version: '2.4.0.9', testBuild: false });
  const feed = 'http://127.0.0.1:9000/releases';
  await assert.rejects(buildInstaller(stage, { feed }), /a user build follows/);
  await assert.rejects(buildInstaller(stage, { older: '2.4.0.8' }), /Only a test build/);
  write('Nassaj.exe', Buffer.from('--remote-debugging-port=9333', 'utf16le'));
  await assert.rejects(buildInstaller(stage), /must not open the debugging port/);
  write('LICENSE.webview2.txt', '');
  await assert.rejects(buildInstaller(stage), /lacks LICENSE\.webview2\.txt/);
});

test('nassaj-windows.json is written from the installer itself, and the launcher takes exactly that', async (t) => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-installer-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const source = { version: '2.4.0.9' };
  assert.throws(() => describeInstaller(output, source), /Nassaj-Setup-x64\.exe was not built/);
  const bytes = Buffer.from('MZ an installer');
  fs.writeFileSync(path.join(output, INSTALLER_NAME), bytes);
  fs.writeFileSync(path.join(output, 'latest.yml'), 'version: 2.4.9\n');
  assert.throws(() => describeInstaller(output, source), /latest\.yml/, 'a second description must not be published');
  fs.rmSync(path.join(output, 'latest.yml'));
  assert.equal(describeInstaller(output, source), path.join(output, INSTALLER_NAME));
  const text = fs.readFileSync(path.join(output, FEED_FILE), 'utf8');
  assert.deepEqual(JSON.parse(text), describe('2.4.0.9', bytes));

  const releases = await startReleases(t);
  releases.offer('2.4.0.9', bytes);
  releases.answers[FEED_FILE] = (_, response) => response.end(text);
  const folder = path.join(output, 'updates');
  const found = await feed.createFeed({ address: releases.address, testBuild: true, version: '2.4.8', folder, log() {} }).check();
  assert.equal(found.version, '2.4.0.9');
});
