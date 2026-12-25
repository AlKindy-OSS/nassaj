/** One running Nassaj.exe of the update tests, whoever started it: its log, its pages, and what a person does with its windows. */
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { connect, LOG, notesOfStart, until } from './window/test/session.mjs';
import { pressButton, pressX, sendMessage, windowWith, windows } from './window/test/desktop.mjs';
import { readLog, watchPages } from './windows-diagnostics.mjs';

const APPLICATION = 'http://127.0.0.1:';
const LAUNCHER_PAGE = 'https://launcher.nassaj.example';
const SESSION_WINDOW = 'Nassaj session';
const PAGE_MS = 150_000;
/** The first look for a version is a minute after the start; then comes the download. */
const NOTICE_MS = 120_000;
/** What Windows sends to a window: a click on its notification (from the tray), and that the computer woke up. */
const TRAY = 0x800, NOTICE_CLICKED = 0x405, POWER = 0x218, RESUMED = 0x12;

/** Every note of every Nassaj.exe: `{at, pid, what, detail}`. */
export const allNotes = () => readLog(LOG).split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));

export class Nassaj {
  #browser = null;
  #watched = null;

  /** The program with this process id that began at `since` (ms) or later. */
  constructor({ pid, since }, secrets) {
    this.pid = pid;
    this.since = since;
    this.secrets = secrets;
  }

  notes = (what) => notesOfStart(allNotes(), this).filter((note) => note.what === what).map(({ detail }) => detail);

  isRunning() {
    try { return process.kill(this.pid, 0); } catch { return false; }
  }

  /** The launcher page while it shows this screen. */
  screen = (...names) => this.#page(LAUNCHER_PAGE, `screen ${names.join(' or ')}`,
    async (page) => await page.locator(names.map((name) => `[data-screen="${name}"]:visible`).join(', ')).count() > 0);

  /** The page of the application, once the server proved its identity. */
  async application() {
    // A page that opens while Playwright is connected can wait for its service worker for ever.
    await this.disconnect();
    return this.#page(APPLICATION, 'the application', () => true);
  }

  async disconnect() {
    await this.#browser?.close();
    this.#browser = null;
  }

  /** Wait for the `count`th notification of this start. */
  notice = (count = 1) => until('the notification', () => this.notes('notification-sent').length >= count, NOTICE_MS);

  /** The message that Windows sends for a click on the notification; the program cannot tell the difference. */
  async clickNotice() {
    for (const window of (await windows(this.pid)).filter(({ visible }) => !visible)) await sendMessage(window, TRAY, 0, NOTICE_CLICKED);
  }

  /** Every text of the question that has `text` in it. */
  async question(text) {
    const { parts } = await windowWith(this.pid, text);
    return parts.map((part) => part.text).join(' | ');
  }

  /** True when a question with these words is open now. */
  asks = async (words) => (await windows(this.pid)).some(({ visible, parts }) => visible && parts.some((part) => part.text.includes(words)));

  press = (button) => pressButton(this.pid, button);

  async pressX() {
    const window = (await windows(this.pid)).find(({ visible, enabled, title }) => visible && enabled && title);
    assert.ok(window, 'There is no window to close');
    await pressX(window);
  }

  /** The computer woke up: Nassaj looks for a version a minute later. */
  async wake() {
    const session = (await windows(this.pid)).find(({ title }) => title === SESSION_WINDOW);
    await sendMessage(session, POWER, RESUMED);
  }

  /** What the updater of this start wrote. */
  updateLog = () => this.notes('launcher-error').filter((line) => line.startsWith('[UPDATE]'));

  async ended(timeoutMs = 60_000) {
    await this.disconnect();
    await until('the end of Nassaj.exe', () => !this.isRunning(), timeoutMs);
  }

  /** For a failed check. */
  async describe() {
    const notes = notesOfStart(allNotes(), this).slice(-40).map(({ at, what, detail }) => `${at.slice(11, 23)} ${what} ${detail}`);
    const shown = this.isRunning() ? JSON.stringify((await windows(this.pid)).filter(({ visible }) => visible)) : 'ended';
    return [`--- log of ${this.pid}`, ...notes, '--- windows', shown, '--- pages', await this.#watched?.pages() ?? 'not read', '--- browser', this.#watched?.events() ?? 'none'].join('\n');
  }

  async #page(origin, what, fits) {
    for (const deadline = Date.now() + PAGE_MS; Date.now() < deadline; await delay(200)) {
      if (!this.isRunning()) throw new Error(`Nassaj ended before ${what} came`);
      if (!this.#browser && !this.notes('navigated').some((address) => address.startsWith(origin))) continue;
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
    this.#watched = watchPages(this.#browser.contexts()[0], this.secrets);
  }
}
