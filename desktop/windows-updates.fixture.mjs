/**
 * The computer of windows-updates-computer.mjs on Linux: the real launcher, server and pages of a staged
 * package in the sandbox, with window.fixture.mjs as Nassaj.exe. An installer is a script that notes its
 * options; this file then replaces the program folder as installer.nsh does. What Windows and the real
 * installer do by themselves is not shown here.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { copyStagedRuntime, createProfile } from '../server/platform/__tests__/packaged-desktop.fixture.mjs';

import { describeInstaller } from './package-installer.mjs';
import { INSTALLER_NAME, OPEN_AFTER_UPDATE, UNINSTALLER_NAME, UPDATER_CACHE } from './product.cjs';
import { readSettings, writeSettings } from './settings.cjs';
import { createCopy, openBrowser, openWindow } from './window.fixture.mjs';
import { until } from './window/test/session.mjs';
import { Computer } from './windows-updates-computer.mjs';
import { FEED_ADDRESS } from './windows-updates-network.mjs';
import { Unproven } from './windows-updates-results.mjs';

const OLDER = '2.4.0.1';
const WAIT_MS = 120_000;
/** The launcher starts the downloaded file, which Linux allows only with this right. */
const LET_INSTALLER_RUN = `
const childProcess = require('node:child_process');
const { spawn } = childProcess;
childProcess.spawn = (file, ...rest) => {
  if (file.includes('Nassaj-Setup')) require('node:fs').chmodSync(file, 0o755);
  return spawn(file, ...rest);
};
`;
let lastPid = 0;

/** Nassaj of windows-updates-nassaj.mjs, over the messages instead of the windows of Windows. */
class StandInNassaj {
  #window;
  #answered = new Set();

  constructor(window) {
    this.#window = window;
    this.pid = lastPid += 1;
    this.over = false;
    void window.ended.then(() => { this.over = true; });
  }

  #sent = (type) => this.#window.messages.filter((message) => message.type === type);

  notes(what) {
    if (what === 'navigated') return this.#sent('open').map(({ port }) => `http://127.0.0.1:${port}`);
    return this.#sent(what === 'notification-sent' ? 'notify' : what);
  }

  isRunning = () => !this.over;
  screen = (...names) => this.#window.screen(...names);
  application = () => this.#window.application();
  disconnect = async () => {};
  notice = (count = 1) => until('the notification', () => this.#sent('notify').length >= count, WAIT_MS);
  clickNotice = async () => this.#window.tell('answer', { id: this.#sent('notify').at(-1).id, choice: 'open' });
  #open = () => this.#sent('ask').find(({ id }) => !this.#answered.has(id));

  #shown() {
    const question = this.#open();
    return question ? [question.title, question.text, ...question.buttons.map(({ label }) => label)].join(' | ') : '';
  }

  asks = async (words) => this.#shown().includes(words);
  question = (words) => until(`a question with "${words}"`, () => this.#shown().includes(words) && this.#shown());

  async press(label) {
    const question = this.#open();
    this.#answered.add(question.id);
    this.#window.tell('answer', { id: question.id, choice: question.buttons.find((button) => button.label === label).id });
  }

  pressX = async () => { assert.equal(this.#open(), undefined, 'a question is open'); this.#window.tell('closing', { by: 'user' }); };
  wake = async () => this.#window.tell('resumed');
  lose = () => this.#window.lose();
  updateLog = () => this.#window.output().split('\n').filter((line) => line.startsWith('[UPDATE]'));
  ended = () => until('the end of the launcher', () => this.over, WAIT_MS);
  end() { this.#window.kill(); return this.ended(); }
  describe = async () => [this.#window.output().slice(-3000), ...this.#window.messages.slice(-12).map((message) => JSON.stringify(message))].join('\n');
}

/** Two installers of one stage in `scratch`, as package-installer.mjs leaves them. */
function writeInstallers(scratch, version) {
  for (const [name, value] of [['test-installer', version], ['test-installer-older', OLDER]]) {
    const folder = path.join(scratch, name);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, INSTALLER_NAME), `#!/bin/sh\n# ${value}\necho "$*" > "$0.ran"\n`);
    describeInstaller(folder, { version: value });
  }
  return scratch;
}

class StandInComputer extends Computer {
  #copy;
  #context;
  #pristine;
  #opened = [];

  constructor({ copy, context, profile, ...options }) {
    super(options);
    this.#copy = copy;
    this.#context = context;
    this.home = profile.home;
    this.folder = path.dirname(path.dirname(copy.launcher));
    this.#pristine = `${this.folder}-pristine`;
    fs.renameSync(this.folder, this.#pristine);
    this.program = path.join(this.folder, 'Nassaj.exe');
    this.runtime = path.join(this.folder, 'resources', 'runtime');
    this.data = path.join(this.home, 'AppData', 'Nassaj');
    this.database = path.join(this.data, 'data', 'auth.db');
    this.updates = path.join(this.home, 'Local', UPDATER_CACHE);
    this.saved = path.join(this.home, 'saved');
    this.project = path.join(path.dirname(profile.project), 'updates مشروع');
  }

  #place(version) {
    fs.rmSync(this.folder, { recursive: true, force: true });
    fs.cpSync(this.#pristine, this.folder, { recursive: true, verbatimSymlinks: true });
    for (const name of ['Nassaj.exe', UNINSTALLER_NAME]) fs.writeFileSync(path.join(this.folder, name), 'stand-in');
    writeSettings(path.join(this.folder, 'resources'), { version, testBuild: true, feed: FEED_ADDRESS });
  }

  async installOlder() {
    this.#place(OLDER);
    this.stampServer(OLDER);
  }

  async assertOneCopy(version) { assert.equal(readSettings(path.join(this.folder, 'resources')).fourPartVersion, version); }
  async assertUntouched() { assert.ok(!fs.existsSync(this.data)); }
  async endEverything() { for (const nassaj of this.#opened.filter((each) => each.isRunning())) await nassaj.end(); }

  open({ env = {} } = {}) {
    const window = openWindow(this.#copy, {
      language: 'en', context: this.#context, writableApp: true,
      env: { PATH: `${this.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`, LANG: 'C.UTF-8', HOME: this.home, TMPDIR: this.home, TEMP: this.home, USERNAME: path.basename(this.#copy.layout.scratch),
        APPDATA: path.dirname(this.data), LOCALAPPDATA: path.dirname(this.updates), SystemRoot: this.#copy.system, WORKSPACES_ROOT: path.dirname(this.project), ...env },
    });
    this.#opened.push(new StandInNassaj(window));
    return this.#opened.at(-1);
  }

  #running = () => this.#opened.filter((each) => each.isRunning());
  runningCount = async () => this.#running().length;
  /** Here only `watchUpdate` opens one by itself. */
  openedByItself = async () => until('Nassaj opened by itself', () => this.byItself, WAIT_MS);
  async onlyOne() {
    await until('the end of the installer', () => !this.installing, WAIT_MS);
    return until('one Nassaj', () => this.#running().length === 1 && this.#running()[0], WAIT_MS);
  }

  server = async () => fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(Number).find((pid) => {
    try {
      const [program, script = ''] = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      return program.endsWith('node.exe') && script.startsWith(this.folder) && script.endsWith('bootstrap.js');
    } catch { return false; }
  });
  crashServer = async () => process.kill(await this.server(), 'SIGKILL');

  async loseWindow(nassaj) {
    const from = Date.now();
    nassaj.lose();
    await nassaj.ended();
    return (Date.now() - from) / 1000;
  }

  installersRunning = async () => Number(Boolean(this.installing));

  async watchUpdate() {
    this.byItself = undefined;
    const server = await this.server();
    const notes = () => (fs.existsSync(this.updates) ? fs.readdirSync(this.updates).filter((name) => name.endsWith('.ran')) : []);
    const started = until('an installer', () => notes()[0], WAIT_MS).then((name) => {
      const note = path.join(this.updates, name);
      const options = fs.readFileSync(note, 'utf8');
      fs.rmSync(note);
      return { options, file: note.slice(0, -'.ran'.length) };
    });
    const result = started.then((installer) => this.#install(installer, server));
    for (const promise of [started, result]) promise.catch(() => {});
    return { started, result };
  }

  /** What installer.nsh does: wait for Nassaj.exe, replace the folder, open it when that is wanted. */
  async #install({ options, file }, server) {
    // A program that runs from this file, because that is how a new launcher notices the installer.
    const from = Date.now();
    fs.copyFileSync('/usr/bin/sleep', file);
    this.installing = spawn(file, ['600'], { stdio: 'ignore' });
    const ended = once(this.installing, 'exit');
    const wal = fs.existsSync(`${this.database}-wal`) ? fs.statSync(`${this.database}-wal`).size : 0;
    const gapMs = fs.existsSync(`/proc/${server}`) ? -1 : 1;
    await delay(500);
    await until('the end of Nassaj', () => this.#running().length === 0, WAIT_MS);
    const restarted = Number(Boolean(await this.server()));
    this.#place(this.newer.version);
    this.installing.kill();
    await ended;
    this.installing = null;
    const wish = path.join(this.data, OPEN_AFTER_UPDATE);
    if (options.includes('--force-run') || fs.existsSync(wish)) this.byItself = this.open();
    fs.rmSync(wish, { force: true });
    return { server, serverCode: null, gapMs, wal, restarted, installerCode: 0, seconds: Math.round((Date.now() - from) / 1000) };
  }

  async cancelInstaller() { throw new Unproven('the real installer runs only on Windows'); }
  async cutInstallerEarly() { throw new Unproven('the real installer runs only on Windows'); }
  updateWithHeldFile = this.cancelInstaller;
  cutInstallerLate = this.cancelInstaller;
  uninstallWithRecovery = this.cancelInstaller;
  installIncompletely = this.cancelInstaller;
  async describe() { return `${await this.#opened.at(-1)?.describe()}\n${this.serverLog().slice(-3000)}`; }
}

/** The stand-in over the staged folder `stage`, with the Claude Code program `claude`; everything stays below `scratch`. */
export async function createStandIn(stage, { scratch, claude, secrets }) {
  const layout = { scratch, app: path.join(scratch, 'app') };
  copyStagedRuntime(path.join(stage, 'resources', 'runtime'), layout.app);
  fs.rmSync(path.join(layout.app, 'node.exe'));
  // The first start downloads it, and every update takes it away.
  fs.rmSync(path.join(layout.app, 'node_modules', '@anthropic-ai', 'claude-agent-sdk'), { recursive: true });
  const { version } = JSON.parse(fs.readFileSync(path.join(layout.app, 'package.json'), 'utf8'));
  const copy = createCopy(layout, { version, feed: FEED_ADDRESS });
  fs.appendFileSync(copy.preload, LET_INSTALLER_RUN);
  const profile = createProfile(scratch, 'user');
  fs.copyFileSync(claude, path.join(profile.home, '.local', 'bin', 'claude'));
  const { browser, context } = await openBrowser(path.join(copy.launcher));
  const computer = new StandInComputer({ installers: writeInstallers(scratch, version), secrets, copy, context, profile });
  return { computer, close: () => browser.close() };
}
