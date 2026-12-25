/**
 * The user build of a release, checked from outside on a disposable Windows computer (ADR-276 D8): it opens no
 * debugging port, so nothing can click through its first pages. The data of a first use is prepared instead, then
 * the installed copy is opened from the Start menu, watched, closed with its own button and uninstalled.
 *
 *   node windows-user-build.mjs --disposable-account <Nassaj-Setup-x64.exe>
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { agreeToComponents, installComponents, missingComponents } from './component.cjs';
import { logPath, packagedRuntime, startHost } from './host.cjs';
import { UPDATE_ADDRESS, dataPlaces } from './product.cjs';
import { readSettings } from './settings.cjs';
import { DEBUG_PORT, FOREIGN_PORT, ours, powershell, until } from './window/test/session.mjs';
import { assertWindow } from './window-folder.mjs';
import { printable, readLog } from './windows-diagnostics.mjs';
import { assertNothingInstalled, inspect, install, runtimeOf, uninstall } from './windows-installer.mjs';
import { assertClientLoads } from './windows-smoke.mjs';
import { allNotes, Nassaj } from './windows-updates-nassaj.mjs';

const run = promisify(execFile);
const START_MS = 150_000;
/** The launcher looks for a newer version one minute after its start. */
const FIRST_LOOK_MS = 80_000;

/** Which installer was checked: the runner keeps this line with the step, and the release compares it with the file that it would publish. */
export const installerNotice = (installer) => `::notice::${path.basename(installer)} sha256 ${createHash('sha256').update(fs.readFileSync(installer)).digest('hex')}`;

/** The installed copy says that it is for users and follows the public releases, and its program cannot open a debugging port. */
export function assertForUsers(folder) {
  const { testBuild, feed, fourPartVersion } = readSettings(path.join(folder, 'resources'));
  assert.equal(testBuild, false, 'This is a test build');
  assert.equal(feed, UPDATE_ADDRESS);
  assertWindow(folder, false);
  return `${fourPartVersion}, feed ${feed}`;
}

/** Only the server may listen, on this computer alone. `listening`: `{pid, address, port}` of every process of Nassaj. */
export function assertOnlyServerListens(listening, { processes, port }) {
  const server = processes.find(({ command }) => /server[\\/]bootstrap\.js/.test(command));
  assert.ok(server, 'The server does not run');
  assert.deepEqual(listening, [{ pid: server.pid, address: '127.0.0.1', port }], 'Something else listens');
  const debugged = processes.filter(({ command }) => /remote-debugging|--inspect/i.test(command));
  assert.deepEqual(debugged, [], 'A process was started for debugging');
  return `only 127.0.0.1:${port}, by the server; ${processes.length} processes, none for debugging`;
}

async function listeningPorts(processes) {
  const pids = processes.map(({ pid }) => pid).join(',');
  const text = await powershell(`$list = @(Get-NetTCPConnection -State Listen | Where-Object { $_.OwningProcess -in ${pids} } | ForEach-Object { @{ pid = $_.OwningProcess; address = $_.LocalAddress; port = $_.LocalPort } }); ConvertTo-Json -Compress -InputObject $list`);
  return JSON.parse(text).map(({ pid, address, port }) => ({ pid, address, port }));
}

const isClosed = (port) => fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5000) }).then(() => false, () => true);

/** What a first use leaves: the agreement, the kept archive of the component, the owner. The component itself is gone, as after an update. */
async function prepareData({ folder, userData, credentials }) {
  const runtime = runtimeOf(folder);
  const kept = path.join(userData, 'component');
  const missing = missingComponents(runtime);
  assert.notDeepEqual(missing, [], 'The installer brings the component, which its licence forbids');
  agreeToComponents(runtime, kept);
  await installComponents(runtime, { fetch, kept });
  const host = await startHost({ runtime: packagedRuntime(path.join(folder, 'resources')), userData, owner: credentials });
  await host.stop();
  for (const { installPath } of missing) fs.rmSync(path.join(runtime, installPath), { recursive: true });
  return `${missing.map(({ name, version }) => `${name} ${version}`).join(', ')} and an owner`;
}

async function openFromStartMenu(shortcut) {
  const since = Date.now();
  await run('powershell.exe', ['-NoProfile', '-Command', 'Start-Process -FilePath $env:NASSAJ_SHORTCUT'], { env: { ...process.env, NASSAJ_SHORTCUT: shortcut } });
  const { pid, at } = await until('the start of Nassaj.exe', () => allNotes().find((note) => note.what === 'started' && Date.parse(note.at) >= since), START_MS);
  return new Nassaj({ pid, since: Date.parse(at) }, []);
}

const signIn = async (origin, { username, password }) => (await fetch(`${origin}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
})).status;

/** Watch one start of the installed copy; every line of `check` is evidence for the release. */
async function useIt({ folder, userData, credentials, shortcut, check }) {
  const nassaj = await openFromStartMenu(shortcut);
  const opened = Date.now();
  const origin = await until('the application', () => nassaj.notes('navigated').find((address) => address.startsWith('http://127.0.0.1:')), START_MS);
  const port = Number(fs.readFileSync(path.join(userData, 'port'), 'utf8'));
  await check('opens the application', () => {
    assert.equal(Number(new URL(origin).port), port);
    return `${origin}, without a question`;
  });
  await check('/health', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    const { updateMode, platform } = await response.json();
    assert.deepEqual([response.status, updateMode], [200, 'desktop']);
    return `200, ${updateMode}, ${platform.unsupported.length} parts named as not for Windows`;
  });
  await check('page', () => assertClientLoads(`http://127.0.0.1:${port}`));
  await check('database', async () => {
    const wrong = await signIn(`http://127.0.0.1:${port}`, { ...credentials, password: 'something else' });
    assert.deepEqual([await signIn(`http://127.0.0.1:${port}`, credentials), wrong], [200, 401]);
    return 'the owner signs in, a wrong password is refused';
  });
  await delay(Math.max(0, opened + FIRST_LOOK_MS - Date.now()));
  await check('ports', async () => {
    const processes = await ours(folder);
    const evidence = assertOnlyServerListens(await listeningPorts(processes), { processes, port });
    for (const debugging of [DEBUG_PORT, FOREIGN_PORT]) assert.ok(await isClosed(debugging), `Port ${debugging} answers`);
    return evidence;
  });
  await check('first look for a newer version', () => nassaj.updateLog().join('; ') || 'nothing newer, no message');
  await check('closes', async () => {
    await nassaj.pressX();
    await nassaj.ended();
    await until('the end of every process', async () => (await ours(folder)).length === 0, 30_000);
    return 'with its own button, and nothing stays behind';
  });
}

async function checkDatabase(folder, database) {
  const script = "const D = require('better-sqlite3'); const d = new D(process.argv[1], { readonly: true }); console.log(d.pragma('integrity_check', { simple: true }))";
  const { stdout } = await run(path.join(runtimeOf(folder), 'node.exe'), ['-e', script, database], { cwd: runtimeOf(folder) });
  assert.equal(stdout.trim(), 'ok');
  return 'integrity ok';
}

/** One check after the other; the first failure ends it, because each needs the one before. */
async function checkUserBuild(installer, credentials, check) {
  const before = await inspect();
  assertNothingInstalled(before);
  const { application: userData } = dataPlaces({ home: os.homedir(), roaming: before.roaming, local: before.localAppData });
  assert.ok(!fs.existsSync(userData), `This account already has data of Nassaj: ${userData}`);
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  let copy;
  await check('fresh install', async () => {
    copy = await install({ installer, version }, ['/S']);
    return `${version} in ${copy.folder}, administrator: ${before.administrator}`;
  });
  try {
    await check('for users', () => assertForUsers(copy.folder));
    await check('prepared data', () => prepareData({ folder: copy.folder, userData, credentials }));
    await useIt({ folder: copy.folder, userData, credentials, shortcut: copy.startMenu, check });
    const database = path.join(userData, 'data', 'auth.db');
    await check('database after the end', () => checkDatabase(copy.folder, database));
    await check('uninstall', async () => {
      await uninstall(copy, before.localAppData);
      assert.ok(fs.existsSync(database), 'The uninstaller removed the data');
      return 'the program is gone, the data stays';
    });
  } catch (error) {
    console.log(printable(`${JSON.stringify(allNotes().slice(-40))}\n${readLog(logPath(userData))}`, [credentials.password]));
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform !== 'win32' || !process.argv.includes('--disposable-account')) throw new Error('It installs and uninstalls for real: only with --disposable-account on Windows');
  const installer = path.resolve(process.argv.slice(2).find((argument) => !argument.startsWith('--')));
  const notice = installerNotice(installer);
  const credentials = { username: 'localtest', password: randomBytes(24).toString('base64url') };
  await checkUserBuild(installer, credentials, async (name, work) => {
    console.log(`USER BUILD ${name} PASS ${printable(String(await work() ?? ''), [credentials.password])}`);
  });
  assert.equal(installerNotice(installer), notice, 'The installer changed while it was checked');
  console.log(notice);
  console.log('USER BUILD every check passed');
}
