/**
 * Nassaj.exe for the tests on Linux: it starts the real main.cjs in the sandbox, speaks window/PROTOCOL.md
 * with it, and shows its pages in Chromium with the same names and the same small bridge.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { sandboxedCommand } from '../server/platform/__tests__/packaged-desktop.fixture.mjs';

import { logPath } from './host.cjs';
import { copyScreenAssets } from './screen-assets.mjs';
import { writeSettings } from './settings.cjs';
import { readLog } from './windows-diagnostics.mjs';

const DESKTOP = path.dirname(fileURLToPath(import.meta.url));
/** The Playwright of the repository: its browser is installed where the client tests run. */
const { chromium } = createRequire(new URL('../package.json', import.meta.url))('playwright');
const PAGE = 'https://launcher.nassaj.example/';
const WAIT_MS = 90_000;

/** Runs before main.cjs: what it needs of Windows and Linux lacks. Only the launcher itself sees it. */
const PRETEND_WINDOWS = `Object.defineProperty(process, 'platform', { value: 'win32' });
const { Server } = require('node:net');
const { listen } = Server.prototype;
Server.prototype.listen = function (place, ...rest) {
  return listen.call(this, typeof place === 'string' ? place.replace('\\\\\\\\.\\\\pipe\\\\', '\\0') : place, ...rest);
};
`;

/** Runs in the launcher page before its own scripts: the part of WebView2 that it uses. */
function installBridge(origin) {
  if (location.origin !== origin) return;
  const listeners = [];
  window.chrome = { ...window.chrome, webview: {
    postMessage: (message) => window.nassajPost(message),
    addEventListener: (_type, listener) => listeners.push(listener),
  } };
  window.nassajDeliver = (data) => listeners.forEach((listener) => listener({ data }));
}

/** Lay out an application folder around a packaged server, as the installer leaves it on Windows. */
export function createCopy({ scratch, app }, { name = 'Nassaj', version, feed }) {
  const folder = path.join(scratch, name);
  const resources = path.join(folder, 'resources');
  const launcher = path.join(resources, 'launcher');
  copyScreenAssets();
  fs.mkdirSync(launcher, { recursive: true });
  for (const entry of [...fs.readdirSync(DESKTOP).filter((file) => file.endsWith('.cjs')), 'screen']) {
    fs.cpSync(path.join(DESKTOP, entry), path.join(launcher, entry), { recursive: true });
  }
  const runtime = path.join(resources, 'runtime');
  fs.cpSync(app, runtime, { recursive: true, verbatimSymlinks: true });
  fs.symlinkSync(process.execPath, path.join(runtime, 'node.exe'));
  writeSettings(resources, { version, testBuild: true, feed });
  const preload = path.join(scratch, 'pretend-windows.cjs');
  fs.writeFileSync(preload, PRETEND_WINDOWS);
  const system = path.join(scratch, 'Windows');
  fs.mkdirSync(path.join(system, 'System32'), { recursive: true });
  if (!fs.existsSync(path.join(system, 'System32', 'tar.exe'))) fs.symlinkSync('/usr/bin/tar', path.join(system, 'System32', 'tar.exe'));
  fs.writeFileSync(path.join(system, 'explorer.exe'), '#!/bin/sh\necho "$*" >> "$0.asked"\n', { mode: 0o755 });
  return { layout: { scratch, app: runtime }, launcher, preload, system };
}

/** One start of the application; see openWindow. */
class Window {
  messages = [];
  questions = [];
  #page = null;
  #state = null;
  #child;
  #output = '';
  #serverLog;

  constructor(copy, { env, language, context, writableApp }) {
    const { command, args } = sandboxedCommand(copy.layout,
      ['--require', copy.preload, '--use-system-ca', '--use-env-proxy', path.join(copy.launcher, 'main.cjs')], [], { writableApp });
    this.context = context;
    this.#serverLog = logPath(path.join(env.APPDATA, 'Nassaj'));
    this.#child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.#child.stderr.on('data', (chunk) => { this.#output += chunk; });
    this.ended = once(this.#child, 'exit').then(([code]) => code);
    this.#child.stdin.on('error', () => {});
    let work = Promise.resolve();
    readline.createInterface({ input: this.#child.stdout }).on('line', (line) => {
      const message = JSON.parse(line);
      this.messages.push(message);
      work = work.then(() => this.#follow(message)).catch((error) => { this.#output += `\nWINDOW ${error.stack}`; });
    });
    this.tell('hello', { protocol: 1, language, elevated: false });
  }

  tell(type, fields = {}) {
    this.#child.stdin.write(`${JSON.stringify({ type, ...fields })}\n`);
  }

  /** What the launcher wrote as errors. */
  output = () => this.#output;
  count = (type) => this.messages.filter((message) => message.type === type).length;

  /** The page that is shown, once `fits` says so; fits(page) may be asynchronous. */
  async page(fits, what = 'page') {
    for (const deadline = Date.now() + WAIT_MS; Date.now() < deadline; await new Promise((resolve) => { setTimeout(resolve, 100); })) {
      if (this.#page && await Promise.resolve(fits(this.#page)).catch(() => false)) return this.#page;
    }
    throw new Error(`${what} never came:\n${this.messages.map(({ type, state }) => `${type} ${state?.name ?? ""} ${state?.code ?? ""}`).join(", ")}\n${this.#output.slice(-3000)}\n${readLog(this.#serverLog).slice(-3000)}`);
  }

  /** The same two pages as windows-program.mjs has. */
  screen(...names) {
    const shown = names.map((name) => `[data-screen="${name}"]:visible`).join(', ');
    return this.page(async (page) => page.url().startsWith(PAGE) && await page.locator(shown).count() > 0, `screen ${names.join(' or ')}`);
  }

  application() {
    return this.page((page) => page.url().startsWith('http://127.0.0.1:'), 'the application');
  }

  async disconnect() {}

  /** The next question, answered with `choice`. */
  async answer(choice) {
    for (const deadline = Date.now() + WAIT_MS; Date.now() < deadline; await new Promise((resolve) => { setTimeout(resolve, 50); })) {
      const question = this.messages.find((message) => message.type === 'ask' && !this.questions.includes(message));
      if (!question) continue;
      this.questions.push(question);
      this.tell('answer', { id: question.id, choice });
      return question;
    }
    throw new Error('No question came');
  }

  /** The window disappears without a word, and nobody reads what the launcher writes. */
  lose() {
    this.#child.stdin.end();
    this.#child.stdout.destroy();
    this.#child.stderr.destroy();
  }
  kill() { this.#child.kill('SIGKILL'); }

  async #follow(message) {
    if (message.type === 'screen') {
      this.#state = message.state;
      if (this.#page?.url().startsWith(PAGE)) await this.#deliver();
      else await this.#show(`${PAGE}index.html`);
    }
    if (message.type === 'open') {
      const origin = `http://127.0.0.1:${message.port}`;
      if (!this.#page?.url().startsWith(origin)) await this.#show(`${origin}/`);
    }
  }

  #deliver() {
    return this.#page.evaluate((state) => window.nassajDeliver({ type: 'screen', state }), this.#state);
  }

  async #show(url) {
    const old = this.#page;
    const page = await this.context.newPage();
    if (url.startsWith(PAGE)) {
      await page.exposeFunction('nassajPost', ({ type, ...fields }) => {
        if (type === 'ready') void this.#deliver();
        else this.tell(type, fields);
      });
      await page.addInitScript(installBridge, new URL(PAGE).origin);
    }
    this.#page = page;
    await page.goto(url);
    await old?.close();
  }
}

/** Chromium with the launcher page under its own address; close it with the test. */
export async function openBrowser(launcher) {
  const browser = await chromium.launch();
  const context = await browser.newContext();
  await context.route(`${PAGE}**`, (route) => route.fulfill({ path: path.join(launcher, 'screen', new URL(route.request().url()).pathname) }));
  return { browser, context };
}

/** Start the application of `copy` as Windows does for its user. */
export const openWindow = (copy, options) => new Window(copy, options);
