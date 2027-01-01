'use strict';

/**
 * Updates of an installed copy (ADR-276 D8): when to look for a version, and when it is installed,
 * which is never while something runs and only after the local server ended. What finds, downloads,
 * asks and installs is handed in, so any window technology can call this and tests need none.
 */
const { spawn } = require('node:child_process');
const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { hasHash } = require('./file-hash.cjs');

const CHECK_DELAY_MS = 60_000;
const CHECK_EVERY_MS = 6 * 60 * 60_000;
/** How often to ask the server whether its work has ended, only while the user waits for an update. */
const IDLE_CHECK_MS = 5000;
const MAX_ATTEMPTS = 2;

/** Start a program apart from this process; resolves once the system confirms that it runs. */
function startDetached(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/** Bytes of a file, or of everything below a folder; 0 when it does not exist. */
async function sizeOf(fs, target) {
  const stat = await fs.promises.lstat(target).catch(() => null);
  if (!stat?.isDirectory()) return stat?.size ?? 0;
  let total = 0;
  for (const name of await fs.promises.readdir(target)) total += await sizeOf(fs, path.join(target, name));
  return total;
}

/** The folder, or its nearest parent that exists: the database has none before the first start that succeeded. */
async function existingFolder(fs, folder) {
  const isThere = await fs.promises.stat(folder).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const parent = path.dirname(folder);
  return isThere || parent === folder ? folder : existingFolder(fs, parent);
}

/**
 * Room for the installer's own copy, the old and the new application side by side, and the backup
 * and migration of the database. Places on one drive are summed.
 */
async function hasSpace(fs, { file, programs, database }) {
  const needs = [
    [os.tmpdir(), await sizeOf(fs, file)],
    [programs, 2 * await sizeOf(fs, programs)],
    [path.dirname(database), 2 * (await sizeOf(fs, database) + await sizeOf(fs, `${database}-wal`))],
  ];
  const drives = new Map();
  for (const [folder, bytes] of needs) {
    const place = await existingFolder(fs, folder);
    const { dev } = await fs.promises.stat(place);
    drives.set(dev, { place, bytes: bytes + (drives.get(dev)?.bytes ?? 0) });
  }
  for (const { place, bytes } of drives.values()) {
    const { bavail, bsize } = await fs.promises.statfs(place);
    if (bavail * bsize < bytes) return false;
  }
  return true;
}

/** How often a version was tried, kept over restarts; only the version tried last is remembered. */
function createAttempts(file) {
  function read(version) {
    try {
      const saved = JSON.parse(nodeFs.readFileSync(file, 'utf8'));
      return saved.version === version ? Number(saved.count) || 0 : 0;
    } catch {
      return 0;
    }
  }
  return {
    exhausted: (version) => read(version) >= MAX_ATTEMPTS,
    /** Throws when it cannot be written, so that no attempt goes uncounted. */
    record(version) {
      nodeFs.writeFileSync(`${file}.new`, JSON.stringify({ version, count: read(version) + 1 }));
      nodeFs.renameSync(`${file}.new`, file);
    },
  };
}

/**
 * The steps of one installation, in their order: file, space, running work, server gone, file again,
 * installer. Resolves to null once the installer runs, else to the name of the problem.
 */
function createInstallation({ launcher, places, attempts, onDamaged, mayInstall, log, startInstaller, fs }) {
  /** A changed file is removed, so that the next check cannot reuse it and downloads it again. */
  async function isIntact({ file, sha512 }) {
    if (await hasHash(file, sha512, fs)) return true;
    nodeFs.rmSync(file, { force: true });
    onDamaged();
    return false;
  }

  async function launch(update, reopen) {
    if (!await isIntact(update)) return 'damaged';
    if (!mayInstall()) return 'closing';
    attempts.record(update.version);
    await startInstaller(update.file, { reopen });
    return null;
  }

  async function run(update, { reopen }) {
    if (!await isIntact(update)) return 'damaged';
    if (!await hasSpace(fs, { ...places, file: update.file })) return 'space';
    const stopped = await launcher.stopForUpdate();
    if (stopped === 'stopped') return launch(update, reopen);
    return stopped === 'busy' ? 'busy' : 'failed';
  }

  return async (update, options) => {
    log(`installing ${update.version}`);
    const problem = await run(update, options).catch((error) => {
      log(`the installation failed: ${error.message}`);
      return 'failed';
    });
    if (problem) log(`not installed: ${problem}`);
    return problem;
  };
}

/** Updates of one launch; see createUpdater. */
class Updater {
  #feed;
  #launcher;
  #ui;
  #quit;
  #log;
  #attempts;
  #install;
  #announced = new Set();
  #offer = null;
  #checking = null;
  #installing = null;
  #asking = false;
  #started = false;
  #wakeTimer = null;
  /** The next idle check, while a request that met running work is open. */
  #waiting = null;

  constructor({ feed, launcher, places, ui, quit, log, startInstaller, mayInstall = () => true, fs = nodeFs }) {
    this.#feed = feed;
    this.#launcher = launcher;
    this.#ui = ui;
    this.#quit = quit;
    this.#log = log;
    this.#attempts = createAttempts(places.attempts);
    this.#install = createInstallation({
      launcher, places, attempts: this.#attempts, mayInstall, log, fs, startInstaller, onDamaged: () => this.#setOffer(null),
    });
  }

  /** Look for a version a minute after the start and every six hours. */
  start({ checkDelayMs = CHECK_DELAY_MS } = {}) {
    setTimeout(() => this.check(), checkDelayMs).unref?.();
    setInterval(() => this.check(), CHECK_EVERY_MS).unref?.();
  }

  /** The computer woke up: look a minute later, once its connection is back. */
  wake() {
    clearTimeout(this.#wakeTimer);
    this.#wakeTimer = setTimeout(() => this.check(), CHECK_DELAY_MS);
    this.#wakeTimer.unref?.();
  }

  /** Look for a newer version now. A failure is no news for the user: the next check tries again. */
  check() {
    this.#checking ??= this.#feed.check()
      .then((found) => { if (found && !this.#installing) this.#take(found); })
      .catch((error) => this.#log(`the check failed: ${error.message}`))
      .finally(() => { this.#checking = null; });
    return this.#checking;
  }

  /** What the error page offers: `{version, manual}`, or null. */
  offered() {
    return this.#offer && { version: this.#offer.version, manual: this.#attempts.exhausted(this.#offer.version) };
  }

  /** The user chose the notification, or the offer on the error page. */
  async open() {
    this.#stopWaiting();
    if (!this.#offer || this.#asking || this.#started) return;
    if (this.#attempts.exhausted(this.#offer.version)) {
      this.#ui.openDownloads(this.#offer.tag);
      return;
    }
    await this.#ask();
  }

  /** The application closes: install a ready version if nothing runs, and stay closed. */
  async installOnClose() {
    this.#stopWaiting();
    await this.#installing;
    if (!this.#offer || this.#started || this.#attempts.exhausted(this.#offer.version)) return;
    await this.#installNow({ reopen: false });
  }

  #setOffer(offer) {
    this.#offer = offer;
    this.#ui.onOffer();
  }

  #take(found) {
    if (found.version === this.#offer?.version) return;
    this.#setOffer(found);
    if (this.#announced.has(found.version)) return;
    this.#announced.add(found.version);
    this.#ui.notify(this.#attempts.exhausted(found.version) ? 'manual' : 'ready', found.version);
  }

  async #installNow(options) {
    this.#installing = this.#install(this.#offer, options);
    const problem = await this.#installing;
    this.#installing = null;
    this.#started = !problem;
    return problem;
  }

  #stopWaiting() {
    clearTimeout(this.#waiting);
    this.#waiting = null;
  }

  /** The user asked for the update and running work was in the way: ask once more when it has ended. */
  #askWhenIdle() {
    const waiting = setTimeout(async () => {
      const activity = await this.#launcher.activity();
      if (this.#waiting !== waiting) return; // The user was faster, or Nassaj closes.
      if (activity.busy) this.#askWhenIdle();
      else if (this.offered()?.manual === false) await this.#ask(activity);
    }, IDLE_CHECK_MS);
    waiting.unref?.();
    this.#waiting = waiting;
  }

  async #ask(activity) {
    this.#asking = true;
    const isRefused = await this.#askAndRestart(activity).finally(() => { this.#asking = false; });
    if (isRefused) this.#askWhenIdle();
  }

  /** Resolves to true when the user wants the update and only running work was in its way. */
  async #askAndRestart(activity) {
    const { version } = this.#offer;
    const { busy, terminals } = activity ?? await this.#launcher.activity();
    const choice = await this.#ui.ask({ version, busy, terminals });
    if (choice !== 'restart' || !this.#offer) return busy;
    const problem = await this.#installNow({ reopen: true });
    if (!problem) {
      this.#quit();
      return false;
    }
    await this.#launcher.resume();
    await this.#ui.tell(problem);
    return problem === 'busy';
  }
}

/**
 * Updates of one launch, from the effects it needs:
 * - `feed.check()`: `{version, tag, file, sha512}` of a newer version once `file` is on the disk, or null;
 *   it rejects when it cannot tell. `sha512` is base64.
 * - `launcher`: `activity`, `stopForUpdate` and `resume` of launcher.cjs.
 * - `places`: the `programs` folder, the `database` file and the `attempts` file.
 * - `ui`: `notify(kind, version)`, `ask({version, busy, terminals})` for 'restart' or 'later' (with
 *   `busy` it only tells the reason),
 *   `tell(problem)`, `openDownloads(tag)` and `onOffer()` when `offered()` changed.
 * - `mayInstall()` is asked last, just before the installer: false once Windows shuts down or the window is gone.
 * - `startInstaller(file, {reopen})` resolves once the installer runs; `quit()` ends the application.
 */
const createUpdater = (effects) => new Updater(effects);

module.exports = { createUpdater, startDetached };
