/**
 * The disposable Windows computer of the update tests: its installed copy, the data of its user, the two
 * installers of one package, and what its processes did. The scenarios (windows-updates-scenarios.mjs) know
 * only the methods of `Computer`, so a stand-in can play them on Linux.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { desktopVersion } from './desktop-version.cjs';
import { hasHash } from './file-hash.cjs';
import { logPath } from './host.cjs';
import { FEED_FILE, INSTALLER_NAME, UPDATER_CACHE } from './product.cjs';
import { sendMessage, windowWith } from './window/test/desktop.mjs';
import { cut, kill, killTree, kinds, ours, powershell, until } from './window/test/session.mjs';
import { readLog } from './windows-diagnostics.mjs';
import { assertInstalled, assertNothingInstalled, assertRemoved, assertShortcuts, inspect } from './windows-installer.mjs';
import { assertFailedUpdateKeepsOld, planRecovery, splitCommand } from './windows-installer-interrupted.mjs';
import { assertUnchanged, EXIT_CODES, exitCode, fingerprint } from './windows-installer-running.mjs';
import { allNotes, Nassaj } from './windows-updates-nassaj.mjs';
import { Unproven } from './windows-updates-results.mjs';

const run = promisify(execFile);
const INSTALL_MS = 300_000;
/** Of a command line in a report: enough to know the process. */
const COMMAND_SHOWN = 160;
const LOCAL = process.env.LOCALAPPDATA ?? os.tmpdir();
const COMPONENT = '@anthropic-ai/claude-agent-sdk';
const INSTALLERS = "Get-Process 'Nassaj-Setup-x64*' -ErrorAction SilentlyContinue";
/** The command of the Cancel button in a question of Windows. */
const COMMAND = 0x111, CANCEL = 2;

/**
 * Follow one update from the running server to the end of the installer: 'watching', then 'started', then the facts.
 * Windows itself keeps both times, so nothing depends on how often this looks. `$( )` around an `if` in the
 * table: without it PowerShell 5.1 looks for an `else` in the next line.
 */
const WATCH = `
function Servers { @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('bootstrap.js') -and $_.CommandLine.ToLower().Contains($env:NASSAJ_FOLDER) }) }
$first = Servers | Select-Object -First 1
$server = if ($first) { Get-Process -Id $first.ProcessId }
if ($server) { [void]$server.Handle }
'watching'
$limit = (Get-Date).AddSeconds(180)
while (-not ($installer = ${INSTALLERS} | Select-Object -First 1)) { if ((Get-Date) -gt $limit) { exit }; Start-Sleep -Milliseconds 30 }
[void]$installer.Handle
$started = $installer.StartTime
$log = Get-Item "$env:NASSAJ_DATABASE-wal" -ErrorAction SilentlyContinue
'started'
$restarted = 0
while (-not $installer.HasExited) {
  $others = @(Servers | Where-Object { -not $server -or $_.ProcessId -ne $server.Id })
  if ($others.Count -and -not $installer.HasExited) { $restarted++ }
  Start-Sleep -Milliseconds 300
}
# Windows writes the time of the end a moment after the end can be seen.
$installer.WaitForExit()
$isGone = $server -and $server.HasExited
if ($isGone) { $server.WaitForExit() }
[pscustomobject]@{
  server = $(if ($server) { $server.Id }); serverCode = $(if ($isGone) { $server.ExitCode })
  gapMs = $(if ($isGone) { [math]::Round(($started - $server.ExitTime).TotalMilliseconds) })
  wal = $(if ($log) { $log.Length } else { 0 }); restarted = $restarted
  installerCode = $installer.ExitCode; seconds = [math]::Round(($installer.ExitTime - $started).TotalSeconds)
} | ConvertTo-Json -Compress`;

/** What WATCH saw; a time that cannot be is no evidence. */
export function readFacts(text) {
  const facts = JSON.parse(text);
  if (!Number.isFinite(facts.seconds) || facts.seconds < 0 || facts.seconds * 1000 > INSTALL_MS) throw new Unproven(`the installer cannot have taken ${facts.seconds} s`);
  if (Math.abs(facts.gapMs) > INSTALL_MS) throw new Unproven(`the installer cannot have started ${facts.gapMs} ms after the server`);
  return facts;
}

/** A9: the judgement over what `watchUpdate` saw; returns the evidence. */
export function assertOrder({ server, serverCode, gapMs, wal, restarted, installerCode, seconds }) {
  assert.ok(server, 'There was no server when the update began');
  assert.ok(gapMs !== null && gapMs >= 0, `The installer started before the server had ended (${gapMs} ms)`);
  assert.equal(wal, 0, 'The server left unfinished writes behind');
  assert.equal(restarted, 0, 'A server was started again while the installer worked');
  if (serverCode === null || installerCode === null) throw new Unproven('the order fits, but the exit codes are unknown');
  assert.equal(serverCode, 0, 'The server did not end by itself');
  assert.equal(installerCode, 0, 'The installer failed');
  return `installer ${gapMs} ms after the end of the server (code 0, no unfinished writes), no server until it ended after ${seconds} s`;
}

/** `count` builds after `version`; refused when Windows could not order it. */
export function laterVersion(version, count) {
  const parts = version.split('.').map(Number);
  parts[3] += count;
  desktopVersion(parts.join('.'));
  return parts.join('.');
}

/** An installer and the four-part version that it says to be. */
function readInstaller(folder) {
  const { fourPartVersion } = JSON.parse(fs.readFileSync(path.join(folder, FEED_FILE), 'utf8'));
  return { file: path.join(folder, INSTALLER_NAME), version: fourPartVersion };
}

export class Computer {
  #current = null;
  #secrets;

  /** `installers`: the folder with `test-installer` and `test-installer-older`. */
  constructor({ installers, secrets }) {
    this.#secrets = secrets;
    this.older = readInstaller(path.join(installers, 'test-installer-older'));
    this.newer = readInstaller(path.join(installers, 'test-installer'));
    this.folder = path.join(LOCAL, 'Programs', 'Nassaj');
    this.program = path.join(this.folder, 'Nassaj.exe');
    this.runtime = path.join(this.folder, 'resources', 'runtime');
    this.data = path.join(process.env.APPDATA ?? os.tmpdir(), 'Nassaj');
    this.database = path.join(this.data, 'data', 'auth.db');
    this.updates = path.join(LOCAL, UPDATER_CACHE);
    /** The used data of the older version, kept for the steps of one job. */
    this.saved = path.join(os.tmpdir(), 'nassaj-updates-saved');
    this.project = path.join(os.homedir(), 'updates مشروع');
  }

  // --- The installed copy

  isInstalled = () => fs.existsSync(this.program);

  /** The version that the server says to be, and writes into the database. */
  serverVersion = () => JSON.parse(fs.readFileSync(path.join(this.runtime, 'package.json'), 'utf8')).version;

  isOlder = () => this.isInstalled() && this.serverVersion() === this.older.version;

  /**
   * Both installers hold the same server, so an update between them would find nothing to migrate. The
   * older one gets the version of its name here, as a real release has it.
   */
  stampServer(version) {
    const file = path.join(this.runtime, 'package.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), version }));
  }

  /** Install the older version by hand over whatever is there. */
  async installOlder() {
    await run(this.older.file, ['/S'], { timeout: INSTALL_MS });
    this.stampServer(this.older.version);
    await this.assertOneCopy(this.older.version);
  }

  /** One entry of this version in "Installed apps", the shortcuts, and no recovery that still waits. */
  async assertOneCopy(version) {
    const state = await inspect();
    assertShortcuts(state, assertInstalled(state));
    assert.equal(state.entries[0].DisplayVersion, desktopVersion(version));
  }

  /** The state of a first use: everything that an earlier step left is ended, and nothing is offered. */
  async endEverything() {
    await powershell(`${INSTALLERS} | Stop-Process -Force`);
    await cut(this.folder);
    this.#current = null;
  }

  /** An account that never had Nassaj. */
  async assertUntouched() {
    assertNothingInstalled(await inspect());
    assert.ok(!fs.existsSync(this.data), `This account already has data of Nassaj: ${this.data}`);
  }

  keepData() {
    fs.rmSync(this.saved, { recursive: true, force: true });
    fs.cpSync(this.data, this.saved, { recursive: true });
  }

  restoreData() {
    for (const place of [this.data, this.updates]) fs.rmSync(place, { recursive: true, force: true, maxRetries: 5 });
    fs.cpSync(this.saved, this.data, { recursive: true });
  }

  /** Note that a part has begun; false when an earlier one, of this run or an earlier step, did not end well. */
  beginPart() {
    const isClean = !fs.existsSync(this.#mark);
    fs.writeFileSync(this.#mark, '');
    return isClean;
  }

  /** The part ended with every check passed, so the next one can go on with what it left. */
  finishPart = () => fs.rmSync(this.#mark);

  get #mark() { return `${this.saved}.unfinished`; }

  /** The place of the Claude component, and the archive that updates put it back from. */
  component() {
    const kept = path.join(this.data, 'component');
    return { installed: path.join(this.runtime, 'node_modules', COMPONENT), kept, archives: () => fs.readdirSync(kept).filter((name) => name.endsWith('.tgz')) };
  }

  /** The server cannot start; the next installation puts its file back. */
  breakServer() {
    fs.writeFileSync(path.join(this.runtime, 'dist-server', 'server', 'bootstrap.js'), 'process.exit(9);\n');
  }

  // --- What runs

  open({ env = {} } = {}) {
    const since = Date.now();
    const child = spawn(this.program, [], { stdio: 'ignore', env: { ...process.env, NASSAJ_TEST_LANGUAGE: 'en', ...env } });
    child.once('error', () => {}); // Without a pid, which is refused here.
    if (!child.pid) throw new Error('Nassaj.exe could not be started');
    return this.#follow({ pid: child.pid, since });
  }

  /** The Nassaj.exe that came after `since` without the test starting it. */
  async openedByItself(since) {
    const { pid, at } = await until('Nassaj opened by itself', () => allNotes().find((note) => note.what === 'started' && Date.parse(note.at) > since), INSTALL_MS);
    return this.#follow({ pid, since: Date.parse(at) });
  }

  /** The only Nassaj.exe, once no installer runs any more. */
  async onlyOne() {
    await until('the end of the installer', async () => await this.installersRunning() === 0, INSTALL_MS);
    const [window] = await until('one Nassaj.exe', async () => {
      const list = kinds(await ours(this.folder)).window;
      return list.length === 1 && list;
    }, 90_000);
    return this.#follow(window);
  }

  runningCount = async () => kinds(await ours(this.folder)).window.length;

  /** The process id of the server, or undefined. */
  server = async () => (await ours(this.folder)).find(({ command }) => /server[\\/]bootstrap\.js/.test(command))?.pid;

  crashServer = async () => kill(await this.server());

  /** End only Nassaj.exe by force; returns the seconds until its launcher and its server had ended by themselves. */
  async loseWindow(nassaj) {
    await kill(nassaj.pid);
    const from = Date.now();
    await until('the end of launcher and server', async () => (await ours(this.folder)).length === 0, 30_000);
    return (Date.now() - from) / 1000;
  }

  #follow(start) {
    this.#current = new Nassaj(start, this.#secrets);
    return this.#current;
  }

  // --- Updates

  installersRunning = async () => Number(await powershell(`@(${INSTALLERS}).Count`));

  /** How often a version was tried: written before each start of an installer. */
  attempts() {
    const file = path.join(this.data, 'update-attempts.json');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 'none';
  }

  /** The file that the launcher downloaded for this version. */
  download = (version) => path.join(this.updates, `${path.parse(INSTALLER_NAME).name}-${version}.exe`);

  /** True when the download is the published file. */
  async isIntact(version) {
    this.newer.sha512 ??= JSON.parse(fs.readFileSync(path.join(path.dirname(this.newer.file), FEED_FILE), 'utf8')).sha512;
    return hasHash(this.download(version), this.newer.sha512);
  }

  /** Follow the next update; resolves once it watches. `started` and `result` are promises of what WATCH writes. */
  async watchUpdate() {
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', WATCH], { stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, NASSAJ_FOLDER: this.folder.toLowerCase(), NASSAJ_DATABASE: this.database } });
    const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async (what) => {
      const { value, done } = await lines.next();
      if (done) throw new Error(`No installer ran, so the watch ended without "${what}"`);
      return value;
    };
    assert.equal(await next('watching'), 'watching');
    const started = next('started');
    const result = started.then(() => next('facts')).then(readFacts);
    for (const promise of [started, result]) promise.catch(() => {}); // Whoever waits for them sees the failure.
    return { started, result };
  }

  /** Start the installer by hand and choose Cancel in its question; returns its exit code. */
  async cancelInstaller() {
    const child = spawn(this.newer.file, [], { stdio: 'ignore' });
    const ended = exitCode(child);
    const window = await windowWith(child.pid, 'still running', 120_000);
    await sendMessage(window, COMMAND, CANCEL);
    return ended;
  }

  /** End the installer while it still unpacks; false when the old version had already left. */
  async cutInstallerEarly() {
    const child = spawn(this.newer.file, ['/S', '--updated'], { stdio: 'ignore' });
    const ended = exitCode(child);
    await delay(400); // On a fast computer the old files leave after about a second.
    await killTree(child);
    assert.notEqual(await ended, 0, 'The installer had finished already');
    return this.isInstalled();
  }

  /** End the installer as soon as the old files have left; returns what Windows then runs at the next sign-in. */
  async cutInstallerLate() {
    const child = spawn(this.newer.file, ['/S', '--updated'], { stdio: 'ignore' });
    const ended = exitCode(child);
    await until('the old files leave', () => !this.isInstalled(), INSTALL_MS);
    await killTree(child);
    await ended;
    assert.equal(this.isInstalled(), false, 'The new version was already there');
    const { recovery } = await inspect();
    assert.equal(recovery?.toLowerCase(), `"${this.newer.file}" --updated --force-run`.toLowerCase());
    return recovery;
  }

  /** Run a command of the registry as Windows does; returns its exit code. */
  runCommand(command) {
    const { file, args } = splitCommand(command);
    return exitCode(spawn(file, args, { stdio: 'ignore', timeout: INSTALL_MS }));
  }

  updateWithHeldFile = () => assertFailedUpdateKeepsOld({ installer: this.newer.file, folder: this.folder, inspect });

  /** Uninstall while an update still waits to be finished at the next sign-in: that must not bring Nassaj back. */
  async uninstallWithRecovery() {
    const { entries } = await inspect();
    await planRecovery(`"${this.newer.file}" --updated --force-run`);
    assert.equal(await this.runCommand(entries[0].QuietUninstallString), 0);
    await assertRemoved([this.folder, this.updates]);
    assert.ok(fs.existsSync(this.database), 'The uninstaller removed the data');
  }

  /** Install where a folder stands in the place of node.exe, so that only a part is unpacked; returns what Windows then runs at the next sign-in. */
  async installIncompletely() {
    if (this.isInstalled()) throw new Unproven('an installed copy already has all files');
    const blocked = path.join(this.runtime, 'node.exe');
    fs.mkdirSync(blocked, { recursive: true });
    fs.writeFileSync(path.join(blocked, 'in the way'), ''); // The unpacker replaces an empty folder.
    const code = await this.runCommand(`"${this.newer.file}" /S --updated`);
    assert.ok(fs.statSync(blocked).isDirectory(), 'The folder was replaced, so nothing was missing');
    fs.rmSync(blocked, { recursive: true });
    assert.ok(this.isInstalled(), 'Nassaj.exe is missing as well, so this says nothing about the other files');
    assert.equal(code, EXIT_CODES.notUnpacked);
    const { recovery } = await inspect();
    assert.equal(recovery?.toLowerCase(), `"${this.newer.file}" --updated --force-run`.toLowerCase());
    return recovery;
  }

  /** The files of the installed copy as they are now; the returned function compares. */
  rememberFiles() {
    const before = fingerprint(this.folder);
    return () => assertUnchanged(before, fingerprint(this.folder));
  }

  /** The database in the words of SQLite, read by the Node and the module of the installed copy. */
  async checkDatabase() {
    const script = "const D = require('better-sqlite3'); const d = new D(process.argv[1], { readonly: true }); console.log(d.pragma('integrity_check', { simple: true }))";
    const { stdout } = await run(path.join(this.runtime, 'node.exe'), ['-e', script, this.database], { cwd: this.runtime });
    return stdout.trim();
  }

  serverLog = () => readLog(logPath(this.data));

  /** For a failed check. */
  async describe() {
    return [await this.#current?.describe() ?? 'no Nassaj.exe', '--- processes', JSON.stringify((await ours(this.folder)).map((entry) => ({ ...entry, command: entry.command.slice(0, COMMAND_SHOWN) })), null, 1),
      '--- installation', JSON.stringify(await inspect()), '--- attempts', this.attempts(), '--- server log', this.serverLog().slice(-4000)].join('\n');
  }
}
