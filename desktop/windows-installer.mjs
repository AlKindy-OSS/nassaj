/**
 * The acceptance test of the Windows installer (ADR-276 S7), as the current Windows user and with the
 * real folders of that user: install, open, use, update in every way that can go wrong, uninstall.
 *
 *   node windows-installer.mjs --disposable-account <Nassaj-Setup-x64.exe> [how often Nassaj is opened during an update]
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { missingComponents } from './component.cjs';
import { desktopVersion } from './desktop-version.cjs';
import { logPath } from './host.cjs';
import { APP_ID, OPEN_AFTER_UPDATE, UPDATER_CACHE, dataPlaces } from './product.cjs';
import { createChecks, readLog } from './windows-diagnostics.mjs';
import { iconImages } from './windows-icon.mjs';
import {
  assertFailedUpdateKeepsOld, assertInterruptedUpdateFinishes, openedAndEnded, planRecovery, splitCommand,
} from './windows-installer-interrupted.mjs';
import { assertLeavesRunningAlone, runInstaller } from './windows-installer-running.mjs';
import { applicationTitle, closeLikeUser, stagedExecutable, startProgram } from './windows-program.mjs';
import { createOwner } from './windows-smoke.mjs';
import { pressButton, windowWith, windows } from './window/test/desktop.mjs';
import { elevationType } from './window/test/session.mjs';

const run = promisify(execFile);
const INSTALL_TIMEOUT_MS = 600_000;
const REMOVE_TIMEOUT_MS = 180_000;
const SHORTCUT_PLACES = ['Programs', 'Desktop'];
/**
 * What "offline" is for the launcher: a proxy of the user that nobody answers. Its own server stays within
 * reach, and so does the window, which goes to this computer only.
 */
const OFFLINE = { HTTPS_PROXY: 'http://127.0.0.1:9' };
const { win32 } = path;

/** What Windows itself knows about the application, for this user and for the whole computer. */
const INSPECT = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$listed = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
$find = { param($root) @(Get-ItemProperty "$root\\$listed" -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Nassaj*' }) }
$links = New-Object -ComObject WScript.Shell
$shell = New-Object -ComObject Shell.Application
$shortcuts = @('${SHORTCUT_PLACES.join("', '")}' | ForEach-Object {
  $folder = [Environment]::GetFolderPath($_)
  $file = Join-Path $folder 'Nassaj.lnk'
  if (Test-Path $file) {
    $link = $links.CreateShortcut($file)
    [pscustomobject]@{ place = $_; file = $file; target = $link.TargetPath; icon = $link.IconLocation
      appId = $shell.NameSpace($folder).ParseName('Nassaj.lnk').ExtendedProperty('System.AppUserModel.ID') }
  }
})
$user = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
[pscustomobject]@{
  localAppData = [Environment]::GetFolderPath('LocalApplicationData'); roaming = [Environment]::GetFolderPath('ApplicationData')
  administrator = $user.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  entries = @(& $find 'HKCU:' | Select-Object DisplayName, DisplayVersion, UninstallString, QuietUninstallString)
  machineEntries = (& $find 'HKLM:').Count; shortcuts = $shortcuts
  recovery = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce' -ErrorAction SilentlyContinue).'!NassajFinishInstall'
  running = @(Get-Process Nassaj -ErrorAction SilentlyContinue).Count
} | ConvertTo-Json -Compress -Depth 4`;

export async function inspect() {
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command', INSPECT]);
  return JSON.parse(stdout);
}

const sameFile = (left, right) => win32.relative(left, right) === '';

/** The folder of the one installed copy, which must belong to this user alone. */
export function assertInstalled({ entries, machineEntries, localAppData, recovery }) {
  assert.equal(entries.length, 1, 'Windows must list exactly one entry for this user');
  assert.equal(machineEntries, 0, 'It was installed for the whole computer');
  const folder = win32.dirname(splitCommand(entries[0].QuietUninstallString).file);
  assert.ok(sameFile(folder, win32.join(localAppData, 'Programs', 'Nassaj')), 'Installed outside the folder of this user: ' + folder);
  assert.equal(recovery, null, 'A finished installation left its recovery behind');
  return folder;
}

export function assertShortcuts({ shortcuts }, folder) {
  const program = win32.join(folder, 'Nassaj.exe');
  for (const place of SHORTCUT_PLACES) {
    const shortcut = shortcuts.find((entry) => entry.place === place);
    assert.ok(shortcut, `No Nassaj shortcut in ${place}`);
    assert.ok(sameFile(shortcut.target, program), `Wrong target in ${place}: ${shortcut.target}`);
    assert.ok(sameFile(shortcut.icon.replace(/,0$/, ''), program), `Wrong icon in ${place}: ${shortcut.icon}`);
    assert.equal(shortcut.appId, APP_ID, `Wrong taskbar identity in ${place}`);
  }
}

export function assertNothingInstalled({ entries, machineEntries, shortcuts, recovery }) {
  assert.deepEqual({ entries, machineEntries, shortcuts, recovery }, { entries: [], machineEntries: 0, shortcuts: [], recovery: null });
}

/** Windows programs hold the images of their icon byte for byte. */
export function assertIconInside(file, images) {
  const program = fs.readFileSync(file);
  for (const { size, bytes } of images) assert.ok(program.includes(bytes), `${file} lacks the ${size} pixel icon`);
}

/** Install with these options and check everything that Windows then has; Nassaj must stay closed. */
export async function install({ installer, version }, options) {
  await runInstaller(installer, options, INSTALL_TIMEOUT_MS);
  const state = await inspect();
  assert.equal(state.running, 0, 'The installer opened Nassaj');
  const folder = assertInstalled(state);
  assertShortcuts(state, folder);
  const executablePath = await stagedExecutable(folder);
  const runtime = JSON.parse(fs.readFileSync(path.join(runtimeOf(folder), 'package.json'), 'utf8'));
  assert.equal(runtime.version, version, 'The installer holds another version than this checkout');
  assert.equal(state.entries[0].DisplayVersion, desktopVersion(version));
  const images = iconImages(fs.readFileSync(path.join(folder, 'resources', 'nassaj.ico')));
  for (const file of [installer, executablePath]) assertIconInside(file, images);
  return { folder, executablePath, startMenu: state.shortcuts.find(({ place }) => place === 'Programs').file };
}

/** Open the Start menu shortcut with no debugger attached, see the first window, and close it. */
async function openFromStartMenu(shortcut) {
  const ended = run('powershell.exe', ['-NoProfile', '-Command', 'Start-Process -FilePath $env:NASSAJ_SHORTCUT -Wait'],
    { env: { ...process.env, NASSAJ_SHORTCUT: shortcut } }).then(() => true, () => false);
  await closeLikeUser('Nassaj', ended);
}

export const runtimeOf = (folder) => path.join(folder, 'resources', 'runtime');

/** A first installation asks before it fetches the component. */
async function answerFirstQuestions(nassaj, { credentials }) {
  await nassaj.screen('component');
  await createOwner(nassaj, credentials);
}

/** A12: an update removed the component; its kept copy returns without a question (nobody clicks) and without the network. */
async function assertOpensOffline(nassaj, { folder, missing, env }) {
  assert.notDeepEqual(missing, [], 'The update left the component in place, so nothing had to return');
  await nassaj.application();
  assert.deepEqual(missingComponents(runtimeOf(folder)), []);
  const ask = `fetch(${JSON.stringify(missing[0].tarballUrl)}).then(() => console.log('reached'), () => console.log('offline'))`;
  const { stdout } = await run(path.join(runtimeOf(folder), 'node.exe'), ['--use-env-proxy', '-e', ask], { env });
  assert.equal(stdout.trim(), 'offline', 'The launcher was not offline, so this proves nothing');
}

/** B-2246: with raised rights Nassaj says once that files may not be chosen, and goes on after OK; with ordinary ones it says nothing. */
async function assertWarnsOnlyWhenRaised(nassaj) {
  const warning = /^(Nassaj is running as administrator|نسّاج يعمل بصلاحيات المسؤول)$/;
  await nassaj.application();
  if (await elevationType() === 2) {
    const { parts } = await windowWith(nassaj.pid, 'OK').catch(() => windowWith(nassaj.pid, 'حسناً'));
    assert.ok(parts.some(({ text }) => warning.test(text)), `Another question: ${JSON.stringify(parts)}`);
    await pressButton(nassaj.pid, parts.some(({ text }) => text === 'OK') ? 'OK' : 'حسناً');
  }
  await delay(3000);
  const shown = (await windows(nassaj.pid)).flatMap(({ visible, parts }) => (visible ? parts.map(({ text }) => text) : []));
  assert.ok(!shown.some((text) => warning.test(text)), 'The warning is open');
}

/** Runs inside the application page. */
const signIn = async (credentials) => {
  const response = await fetch('/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials),
  });
  return response.status;
};

async function assertSignIn(nassaj, { credentials, userData }) {
  const page = await nassaj.application();
  assert.equal(new URL(page.url()).port, fs.readFileSync(path.join(userData, 'port'), 'utf8'), 'Unexpected data folder');
  await page.locator('#root > *').first().waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(signIn, credentials), 200);
}

/** Use the installed copy with the user's real data folder, not a test profile. `begin` is what comes before the application. */
async function useInstalled({ folder, executablePath, userData, credentials, checks }, { name, variables = {}, begin, more }) {
  const failedBefore = checks.failed();
  const missing = missingComponents(runtimeOf(folder));
  const env = { ...process.env, ...variables };
  const nassaj = startProgram({ executablePath, env, secrets: [credentials.password] });
  try {
    if (begin) await checks.check(`open, ${name}`, () => begin(nassaj, { credentials, folder, missing, env }), nassaj.pages);
    const stillWorks = () => assertSignIn(nassaj, { credentials, userData });
    await checks.check(`sign in, ${name}`, stillWorks, nassaj.pages);
    await more?.(stillWorks);
  } finally {
    await checks.check('close the application', () => nassaj.close());
    await nassaj.kill();
    if (checks.failed() > failedBefore) {
      checks.report('browser events', nassaj.events());
      checks.report('window log', nassaj.log());
      checks.report('server log', readLog(logPath(userData)));
    }
  }
}

/** A server that outlived Nassaj, saves after 10 seconds and never ends: the next installer must allow the first and stop the second. */
function leaveServerBehind(folder, saved) {
  const script = "setTimeout(() => fs.writeFileSync(process.argv[1], 'saved'), 10000); setInterval(() => {}, 1000)";
  const child = spawn(path.join(runtimeOf(folder), 'node.exe'), ['-e', script, saved], { stdio: 'ignore' });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => resolve(child));
  });
}

/** The update of someone who just closed Nassaj: visible, with the old server still saving, and nothing opens. */
async function updateAfterClose(steps, folder) {
  const saved = path.join(steps.userData, 'saved.txt');
  const leftover = await leaveServerBehind(folder, saved);
  await install(steps, ['--updated']);
  assert.ok(fs.existsSync(saved), 'The installer ended the old server before it had saved');
  assert.notEqual(leftover.exitCode, null, 'The installer left the old server running');
}

/** Someone opened Nassaj while an update of the closed application was installed: it opens by itself afterwards, once. */
async function updateWhileWanted({ installer, userData }, title) {
  const wish = path.join(userData, OPEN_AFTER_UPDATE);
  fs.writeFileSync(wish, '');
  const ended = openedAndEnded();
  await runInstaller(installer, ['--updated'], INSTALL_TIMEOUT_MS);
  await closeLikeUser(title, ended);
  assert.ok(!fs.existsSync(wish), 'The next update would open Nassaj as well');
}

/** Wait for the uninstaller, which removes the files first, then the shortcuts and its own entry at last; nothing may stay. */
export async function assertRemoved(places) {
  const left = () => places.filter((place) => fs.existsSync(place));
  for (const deadline = Date.now() + REMOVE_TIMEOUT_MS; (left().length || (await inspect()).entries.length) && Date.now() < deadline;) await delay(500);
  assert.deepEqual(left(), [], 'Program files stayed behind');
  assertNothingInstalled(await inspect());
}

/** Run the listed uninstall command; it works from a copy of itself, so its own end proves nothing. */
export async function uninstall({ folder }, localAppData) {
  const { entries } = await inspect();
  const { file, args } = splitCommand(entries[0].QuietUninstallString);
  // As if an update had been cut off: a removed application must not come back at the next sign-in.
  await planRecovery(`"${file}" --updated --force-run`);
  await run(file, args, { timeout: REMOVE_TIMEOUT_MS });
  await assertRemoved([folder, path.join(localAppData, UPDATER_CACHE)]);
}

/** Install, use, update and uninstall; every later step needs the earlier one, so the first failure ends it. */
async function exerciseInstaller(installer, checks, credentials, times) {
  const before = await inspect();
  assertNothingInstalled(before);
  const { application: userData } = dataPlaces({ home: os.homedir(), roaming: before.roaming, local: before.localAppData });
  assert.ok(!fs.existsSync(userData), 'This account already has data of Nassaj: ' + userData);
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const steps = { installer, version, userData, credentials, checks };

  const first = await install(steps, ['/S']);
  await checks.check('open it from the Start menu', () => openFromStartMenu(first.startMenu), async () => readLog(logPath(userData)));
  const copy = { ...steps, ...first };
  await useInstalled(copy, { name: 'first installation', begin: answerFirstQuestions,
    more: (stillWorks) => assertLeavesRunningAlone({ installer, folder: first.folder, checks, stillWorks }) });
  await useInstalled(copy, { name: 'with its real rights', variables: { NASSAJ_TEST_RAISED: '' }, begin: assertWarnsOnlyWhenRaised });
  const note = path.join(userData, 'kept.txt');
  fs.writeFileSync(note, credentials.password);
  const attempt = { installer, folder: first.folder, title: applicationTitle(first.folder), inspect };
  await checks.check('failed update', () => assertFailedUpdateKeepsOld(attempt));
  await updateAfterClose(steps, first.folder);
  await useInstalled(copy, { name: 'after an update, offline', variables: OFFLINE, begin: assertOpensOffline });
  for (let left = times; left > 0; left -= 1) await checks.check('open Nassaj during an update', () => updateWhileWanted(steps, attempt.title));
  await assertInterruptedUpdateFinishes(attempt);
  await useInstalled(copy, { name: 'after an interrupted update' });

  const places = dataPlaces({ home: os.homedir(), roaming: before.roaming, local: before.localAppData });
  const kept = [note, path.join(userData, 'data', 'auth.db'), ...Object.values(places)]
    .filter((place) => fs.existsSync(place));
  await uninstall(first, before.localAppData);
  assert.ok(kept.some((place) => place.endsWith('auth.db')), 'The application never created its database');
  assert.deepEqual(kept.filter((place) => !fs.existsSync(place)), [], 'The uninstaller removed data');
  assert.equal(fs.readFileSync(note, 'utf8'), credentials.password);
  return { version, administrator: before.administrator, folder: first.folder, kept };
}

export async function runInstallerTest({ installer, disposable, times = 1 }) {
  if (!installer || !fs.existsSync(installer)) throw new Error('Name the installer that was built');
  if (!disposable) throw new Error('It installs and uninstalls for real: pass --disposable-account in a disposable account');
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Requires Windows x64');
  const credentials = { username: 'localtest', password: randomBytes(32).toString('base64url') };
  const checks = createChecks({ secrets: [credentials.password] });
  const result = await checks.check('installer', () => exerciseInstaller(path.resolve(installer), checks, credentials, times),
    async () => JSON.stringify(await inspect(), null, 1));
  checks.finish();
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [installer, times] = process.argv.slice(2).filter((argument) => !argument.startsWith('--'));
  console.log(await runInstallerTest({ installer, times: Number(times ?? 1), disposable: process.argv.includes('--disposable-account') }));
}
