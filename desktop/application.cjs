'use strict';

/**
 * One launch of Nassaj behind Nassaj.exe (ADR-276 D1, D8): it joins the messages of the window with
 * launcher.cjs and updater.cjs, and it alone decides how a launch ends. main.cjs gives it the real
 * places and programs, the tests give it theirs.
 */
const fs = require('node:fs');
const path = require('node:path');

const { createChannel } = require('./channel.cjs');
const { createDialogs } = require('./dialogs.cjs');
const { createFeed } = require('./feed.cjs');
const { logPath, startHost } = require('./host.cjs');
const { awaitPreviousLauncher, isInstalling } = require('./instance.cjs');
const { createLauncher } = require('./launcher.cjs');
const { OPEN_AFTER_UPDATE, UNINSTALLER_NAME, UPDATER_CACHE, dataPlaces } = require('./product.cjs');
const { createUpdater } = require('./updater.cjs');

/** See runApplication. */
class Application {
  #options;
  #places;
  #updates;
  #channel;
  #launcher;
  #updater = null;
  #dialogs = null;
  #language = null;
  /** Started as administrator, and the user has not been told yet. */
  #mustWarn = false;
  #screen = null;
  #held = null;
  #closing = false;
  #ending = false;
  /** False once Windows shuts down or the window is gone: nothing may be installed then. */
  #mayInstall = true;

  constructor({ input, output, ...options }) {
    this.#options = options;
    this.#places = dataPlaces(options.folders);
    this.#updates = path.join(options.folders.local, UPDATER_CACHE);
    this.#launcher = createLauncher({
      ...options.component, ...options.limits,
      startHost: (start) => startHost({ ...start, ...options.limits, runtime: options.runtime(), userData: this.#places.application }),
      showScreen: (screen) => this.#showScreen(screen),
      openApp: (origin) => this.#openApp(origin),
    });
    this.#channel = createChannel({
      input, output,
      onHello: ({ language, elevated }) => {
        this.#mustWarn = elevated;
        this.#language = language;
        this.#dialogs = createDialogs(this.#channel, language);
        void this.#begin();
      },
      onMessage: (message) => this.#receive(message),
      onLost: () => this.#endWithoutInstall(),
    });
  }

  async #begin() {
    const { pipe, limits: { previousMs, installerMs } = {} } = this.#options;
    await awaitPreviousLauncher(pipe, previousMs);
    const openAfterUpdate = path.join(this.#places.application, OPEN_AFTER_UPDATE);
    if (await isInstalling(this.#updates, installerMs)) {
      // The installer waits for Nassaj.exe to end, then opens the new version because of this file.
      fs.writeFileSync(openAfterUpdate, '');
      await this.#end({ quit: true });
      return;
    }
    fs.rmSync(openAfterUpdate, { force: true });
    if (this.#ending) return;
    this.#followUpdates();
    await this.#launcher.start();
  }

  /** Only a copy that the installer placed updates itself. */
  #followUpdates() {
    const { resources, settings, startInstaller, openDownloads } = this.#options;
    if (!fs.existsSync(path.join(path.dirname(resources), UNINSTALLER_NAME))) return;
    const log = (line) => console.error('[UPDATE]', line);
    const { application } = this.#places;
    this.#updater = createUpdater({
      log, startInstaller, mayInstall: () => this.#mayInstall,
      feed: createFeed({ address: settings.feed, testBuild: settings.testBuild, version: settings.version, folder: this.#updates, log }),
      launcher: {
        activity: () => this.#launcher.activity(),
        stopForUpdate: () => { this.#hold('installing'); return this.#launcher.stopForUpdate(); },
        resume: () => { this.#hold(null); return this.#launcher.resume(); },
      },
      places: {
        programs: path.dirname(resources), database: path.join(application, 'data', 'auth.db'), attempts: path.join(application, 'update-attempts.json'),
      },
      ui: {
        notify: (kind, version) => this.#dialogs.notify(kind, version, () => this.#updater.open()),
        ask: this.#dialogs.askToRestart, tell: this.#dialogs.tell, openDownloads,
        onOffer: () => { if (this.#screen?.name === 'error') this.#showScreen(this.#screen); },
      },
      quit: () => this.#end({ quit: true }),
    });
    this.#updater.start(this.#options.limits);
  }

  /** An action of a page counts only while its page is shown; launcher.cjs checks its own four. */
  #receive(message) {
    const isError = this.#screen?.name === 'error';
    const actions = {
      'install-component': () => this.#launcher.installComponent(),
      'create-owner': ({ username, password }) => this.#launcher.createOwner({ username, password }),
      'restore-database': () => this.#launcher.restoreDatabase(),
      retry: () => this.#launcher.retry(),
      'show-log': () => { if (isError) this.#options.showFile(logPath(this.#places.application)); },
      'open-update': () => (isError ? this.#updater?.open() : null),
      resumed: () => this.#updater?.wake(),
      closing: ({ by }) => (by === 'windows' ? this.#endWithoutInstall() : this.#closeForUser()),
    };
    void actions[message.type](message);
  }

  async #closeForUser() {
    if (this.#closing || this.#ending) return;
    this.#closing = true;
    const mayClose = await this.#launcher.mayClose(this.#dialogs.askToClose);
    this.#closing = false;
    if (mayClose) await this.#end({ quit: true, install: true });
  }

  #endWithoutInstall() {
    this.#mayInstall = false;
    return this.#end({});
  }

  /** The first call counts; `quit` goes out before the server stops, so the window is gone at once. */
  async #end({ quit = false, install = false }) {
    if (this.#ending) return;
    this.#ending = true;
    if (quit) this.#channel.send('quit');
    await this.#launcher.stop(install ? () => this.#updater?.installOnClose() : undefined);
    await this.#channel.flush();
    this.#options.exit();
  }

  #hold(reason) {
    if (reason === this.#held) return;
    this.#held = reason;
    this.#dialogs.hold(reason);
  }

  #openApp(origin) {
    this.#screen = null;
    this.#hold(null);
    this.#channel.send('open', { port: Number(new URL(origin).port) });
    // After `open`, which would take a question of the launcher page away.
    if (this.#mustWarn) void this.#dialogs.warnOfRaisedRights();
    this.#mustWarn = false;
  }

  #showScreen(screen) {
    this.#screen = screen;
    this.#hold(screen.name === 'preparing' ? 'preparing' : null);
    this.#channel.send('screen', { state: {
      ...screen, language: this.#language, places: this.#places, log: logPath(this.#places.application),
      component: this.#options.component.describe(), offer: this.#updater?.offered() ?? null,
    } });
  }
}

/**
 * Run one launch over `input` and `output`; `exit()` is called once at its end.
 * - `resources`, `settings` (settings.cjs), `folders`: `{home, roaming, local}`, `pipe`: the name that
 *   one launcher of a user holds, `runtime()`: the command of the server.
 * - `component`: the four effects of launcher.cjs and `describe()` for the page.
 * - `startInstaller`: see updater.cjs; `showFile(file)`; `openDownloads()`.
 * - `limits` are for tests.
 */
const runApplication = (options) => new Application(options);

module.exports = { runApplication };
