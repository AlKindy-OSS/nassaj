/** The test build of Nassaj.exe on Windows, for the tests: started like a user starts it, its pages read through its debugging port. */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { connect, notesOfStart } from './window/test/session.mjs';
import { readLog, watchPages } from './windows-diagnostics.mjs';

const LAUNCHER_PAGE = 'https://launcher.nassaj.example';
const APPLICATION = 'http://127.0.0.1:';
const PAGE_TIMEOUT_MS = 150_000;
const END_TIMEOUT_MS = 40_000;
const run = promisify(execFile);

/** Run a PowerShell line about the visible window of the running application. */
async function askWindow(script, title) {
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command',
    `$window = Get-Process Nassaj -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle }; ${script}`],
  { env: { ...process.env, EXPECTED_TITLE: title } });
  return stdout.trim();
}

const inTime = (ended) => Promise.race([ended, delay(END_TIMEOUT_MS, false, { ref: false })]);

/** What the window of the application is called once its page is open: before that, and on the launcher's own pages, it is `Nassaj`. */
export function applicationTitle(folder) {
  const page = fs.readFileSync(path.join(folder, 'resources', 'runtime', 'dist', 'index.html'), 'utf8');
  return /<title>(.*)<\/title>/.exec(page)[1];
}

/** Wait for the window with this title, close it with its own button, and wait until the application ended. */
export async function closeLikeUser(title, ended) {
  let shown = '';
  for (const deadline = Date.now() + 120_000; shown !== 'True' && Date.now() < deadline;) {
    shown = await askWindow('[bool]($window | Where-Object { $_.MainWindowTitle -ceq $env:EXPECTED_TITLE })', title);
  }
  assert.equal(shown, 'True', 'The window never showed the application: ' + await askWindow('$window.MainWindowTitle', title));
  await askWindow('$window.CloseMainWindow()', title);
  assert.ok(await inTime(ended), 'The application kept running after its window closed');
}

/** One start of the application; see startProgram. */
class Program {
  #child;
  #log;
  #secrets;
  #since;
  #browser = null;
  #watched = null;

  constructor({ executablePath, env = process.env, secrets = [] }) {
    this.#secrets = secrets;
    this.#log = path.join(env.LOCALAPPDATA, 'Nassaj', 'window.log');
    this.#since = Date.now();
    this.#child = spawn(executablePath, [], { env, stdio: 'ignore' });
    this.ended = new Promise((resolve) => {
      this.#child.once('exit', () => resolve(true));
      this.#child.once('error', () => resolve(true));
    });
  }

  get pid() { return this.#child.pid; }

  /** What the window itself wrote about this start: `{what, detail}`. */
  notes() {
    const text = readLog(this.#log);
    return notesOfStart(text.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line)), { pid: this.#child.pid, since: this.#since });
  }

  /** The same as text, for a failure. */
  log = () => this.notes().map(({ at, what, detail }) => `${at} ${what} ${detail}`).join('\n');

  /** The launcher page while it shows one of these screens. */
  screen(...names) {
    const shown = names.map((name) => `[data-screen="${name}"]:visible`).join(', ');
    return this.#page(LAUNCHER_PAGE, async (page) => await page.locator(shown).count() > 0, `screen ${names.join(' or ')}`);
  }

  /** The page of the application, once the server proved its identity. */
  async application() {
    // A page that opens while Playwright is connected can wait for its service worker for ever.
    await this.disconnect();
    return this.#page(APPLICATION, () => true, 'the application');
  }

  /** Close the window with its own button and wait until everything ended. */
  async close() {
    await this.disconnect();
    if (this.#child.exitCode !== null) throw new Error(`Nassaj had ended by itself with ${this.#child.exitCode}`);
    await run('powershell.exe', ['-NoProfile', '-Command', `[void](Get-Process -Id ${this.#child.pid}).CloseMainWindow()`]);
    assert.ok(await inTime(this.ended), 'The application kept running after its window closed');
  }

  /** End what is left of it, whatever state it is in. */
  async kill() {
    if (this.#child.exitCode === null) await run('taskkill.exe', ['/PID', String(this.#child.pid), '/T', '/F']).catch(() => {}); // Just ended.
  }

  async disconnect() {
    await this.#browser?.close();
    this.#browser = null;
  }

  /** For a failed check: the pages as they are now. */
  pages = async () => (this.#watched ? this.#watched.pages() : 'no page was ever read');
  events = () => this.#watched?.events() ?? 'none';

  async #page(origin, fits, what) {
    for (const deadline = Date.now() + PAGE_TIMEOUT_MS; Date.now() < deadline; await delay(200)) {
      if (this.#child.exitCode !== null) throw new Error(`Nassaj ended with ${this.#child.exitCode} before ${what} came`);
      if (!this.#browser && !this.notes().some((note) => note.what === 'navigated' && note.detail.startsWith(origin))) continue;
      await this.#connect();
      for (const page of this.#browser.contexts().flatMap((context) => context.pages())) {
        if (page.url().startsWith(origin) && await Promise.resolve(fits(page)).catch(() => false)) return page;
      }
    }
    throw new Error(`${what} did not come`);
  }

  async #connect() {
    if (this.#browser) return;
    this.#browser = await connect();
    this.#watched = watchPages(this.#browser.contexts()[0], this.#secrets);
  }
}

/** Start `executablePath` with `env`; `secrets` never appear in what a failure prints. */
export const startProgram = (options) => new Program(options);

/** Every file that a complete Windows folder must have before it is started or packed. */
export async function stagedExecutable(stage) {
  if (!stage) throw new Error('Set NASSAJ_WINDOWS_STAGE to the win-unpacked directory');
  for (const file of ['Nassaj.exe', 'resources/desktop.json', 'resources/launcher/main.cjs', 'resources/launcher/screen/index.html',
    'resources/runtime/node.exe', 'resources/runtime/dist/index.html', 'resources/runtime/dist-server/server/index.js']) {
    const info = await fs.promises.stat(path.resolve(stage, file));
    assert.ok(info.isFile() && info.size, 'Empty Windows runtime file: ' + file);
  }
  return path.resolve(stage, 'Nassaj.exe');
}
