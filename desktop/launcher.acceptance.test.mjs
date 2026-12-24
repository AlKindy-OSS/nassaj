/**
 * T-2255 S5: the real Electron launcher against the real packaged server, as a first-time user.
 *
 * SAFETY (ADR-276 I1): Electron and the server it starts run in bubblewrap with a read-only
 * filesystem, a hidden real home and one disposable writable root.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { _electron } from 'playwright';

import {
  buildPackagedLayout, createProfile, sandboxUnavailable,
} from '../server/platform/__tests__/packaged-desktop.fixture.mjs';
import { resolveBwrapPath } from '../server/services/isolation/provider-cage.js';

import { applicationWindow, exerciseProject } from './windows-smoke.mjs';

const desktop = path.dirname(fileURLToPath(import.meta.url));
const skip = sandboxUnavailable() ?? (process.env.DISPLAY ? false : 'needs a display, run it under xvfb-run');
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
let layout;
let profile;
let userData;
let executablePath;

before(() => {
  if (skip) return;
  layout = buildPackagedLayout();
  profile = createProfile(layout.scratch);
  userData = path.join(layout.scratch, 'بيانات التطبيق');
  for (const logo of ['nassaj-logo-on-dark.svg']) {
    fs.copyFileSync(path.join(desktop, '..', 'public', logo), path.join(layout.app, 'dist', logo));
  }
  const packages = fs.realpathSync(path.join(layout.app, 'node_modules'));
  const sandbox = [resolveBwrapPath(), '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--ro-bind', '/tmp/.X11-unix', '/tmp/.X11-unix', '--tmpfs', '/run', '--tmpfs', os.userInfo().homedir,
    '--ro-bind', packages, packages, '--ro-bind', desktop, desktop, '--tmpfs', '/var/tmp',
    '--bind', layout.scratch, layout.scratch, '--ro-bind', layout.app, layout.app, '--unshare-pid', '--die-with-parent',
    '--chdir', layout.scratch, path.join(desktop, 'node_modules/electron/dist/electron')];
  executablePath = path.join(layout.scratch, 'electron-in-a-box');
  // Chromium cannot nest its own sandbox in this one; `sandbox: true` of each window is asserted below.
  fs.writeFileSync(executablePath, `#!/bin/sh\nexec ${sandbox.map(quote).join(' ')} --no-sandbox "$@"\n`, { mode: 0o755 });
});
after(() => layout?.remove());

function open(language, runtime = layout.app) {
  return _electron.launch({
    executablePath, args: [desktop, `--user-data-dir=${userData}`, `--lang=${language}`], timeout: 60_000,
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin', LANG: language === 'ar' ? 'ar_SA.UTF-8' : 'C.UTF-8', DISPLAY: process.env.DISPLAY,
      ...(process.env.XAUTHORITY && { XAUTHORITY: process.env.XAUTHORITY }), HOME: profile.home, TMPDIR: profile.home,
      LANGUAGE: language, WORKSPACES_ROOT: path.dirname(profile.project),
      NASSAJ_DESKTOP_RUNTIME: JSON.stringify({
        command: process.execPath, args: [path.join(layout.app, 'dist-server/server/bootstrap.js')], cwd: runtime,
      }),
    },
  });
}

/** Wait for a window whose page satisfies `matches`, now or later. */
async function windowWhere(app, matches) {
  for (const deadline = Date.now() + 90_000; Date.now() < deadline;) {
    for (const page of app.windows()) if (!page.isClosed() && await matches(page).catch(() => false)) return page;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`window not found; log:\n${fs.readFileSync(path.join(userData, 'logs/server.log'), 'utf8').slice(-2000)}`);
}
const screenWindow = (app, name) => windowWhere(app, async (page) => (
  page.url().startsWith('file:') && await page.locator(`[data-screen="${name}"]`).isVisible()));

/** Pids of the packaged server, read inside the sandbox's own process namespace. */
const serverPids = (app) => app.evaluate(() => {
  const fs = process.getBuiltinModule('node:fs');
  return fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).filter((pid) => {
    try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('dist-server/server/bootstrap.js'); } catch { return false; }
  }).map(Number);
});

const crashServer = async (app, not) => {
  for (;;) {
    const [pid] = (await serverPids(app)).filter((value) => value !== not);
    if (pid) { await app.evaluate((_, target) => process.kill(target, 'SIGKILL'), pid); return pid; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

const closeWindow = ({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].close(); };
const quit = ({ app }) => { app.quit(); };

/** End the application like a user (`closeWindow`) or like Windows (`quit`), and wait until it is gone. */
async function endApplication(app, how) {
  const ended = new Promise((resolve) => { app.process().once('exit', () => resolve('ended')); });
  await app.evaluate(how).catch(() => {});
  const late = new Promise((resolve) => { setTimeout(resolve, 30_000, 'still running').unref(); });
  assert.equal(await Promise.race([ended, late]), 'ended');
}

/** A runtime folder without the Claude component, and a registry that is down until `online`. */
async function runtimeWithoutComponent(t) {
  const runtime = path.join(layout.scratch, 'مجلد نسّاج');
  fs.mkdirSync(path.join(runtime, 'node_modules'), { recursive: true });
  fs.cpSync(path.join(layout.app, 'dist'), path.join(runtime, 'dist'), { recursive: true });
  fs.symlinkSync(path.join(layout.app, 'node_modules', '@fontsource'), path.join(runtime, 'node_modules', '@fontsource'));
  fs.mkdirSync(path.join(layout.scratch, 'package'));
  fs.writeFileSync(path.join(layout.scratch, 'package', 'package.json'), '{"name":"@fixture/claude","version":"9.8.7"}');
  const archive = execFileSync('tar', ['-czf', '-', 'package'], { cwd: layout.scratch });
  const registry = { online: false };
  const server = http.createServer((_request, response) => (registry.online ? response.end(archive) : response.writeHead(503).end()));
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  fs.writeFileSync(path.join(runtime, 'EXTERNAL_PACKAGES.json'), JSON.stringify([{
    name: '@fixture/claude', version: '9.8.7', installPath: 'node_modules/@fixture/claude',
    integrity: `sha512-${createHash('sha512').update(archive).digest('base64')}`,
    tarballUrl: `http://127.0.0.1:${server.address().port}/claude.tgz`,
  }]));
  return { runtime, registry };
}

const credentials = () => ({ username: profile.username, password: profile.password });
let firstOrigin;

test('the Claude component is named, downloaded on request, and a failure can be retried', { skip, timeout: 120_000 }, async (t) => {
  const { runtime, registry } = await runtimeWithoutComponent(t);
  const app = await open('en', runtime);
  const electron = app.process();
  t.after(() => electron.kill('SIGKILL'));
  const screen = await screenWindow(app, 'component');
  const shown = await screen.locator('[data-screen="component"]').innerText();
  for (const fact of ['Anthropic', '@fixture/claude 9.8.7', '127.0.0.1']) assert.ok(shown.includes(fact), fact);
  if (process.env.NASSAJ_SCREEN_SHOT) await screen.screenshot({ path: path.join(process.env.NASSAJ_SCREEN_SHOT, 'component-en.png'), fullPage: true });
  await screen.getByRole('button', { name: 'Download and continue' }).click();
  await screen.getByRole('alert').filter({ hasText: 'Check your internet connection' }).waitFor();
  await screen.getByRole('button', { name: 'العربية' }).click();
  if (process.env.NASSAJ_SCREEN_SHOT) await screen.screenshot({ path: path.join(process.env.NASSAJ_SCREEN_SHOT, 'component-ar.png'), fullPage: true });
  assert.equal((await serverPids(app)).length, 0, 'the server waits for the component');
  registry.online = true;
  await screen.getByRole('button', { name: 'إعادة المحاولة' }).click();
  await screenWindow(app, 'setup');
  assert.ok(fs.existsSync(path.join(runtime, 'node_modules/@fixture/claude/package.json')));
  await endApplication(app, quit);
});

for (const [name, how] of Object.entries({ closeWindow, quit })) {
  test(`the first-run screen ends completely (${name})`, { skip, timeout: 120_000 }, async (t) => {
    const app = await open('en');
    const electron = app.process();
    t.after(() => electron.kill('SIGKILL'));
    await screenWindow(app, 'setup');
    await endApplication(app, how);
  });
}

test('a first-time user creates the owner and lands in the protected application window', { skip, timeout: 180_000 }, async (t) => {
  const app = await open('ar');
  t.after(() => app.close().catch(() => {}));
  const screen = await screenWindow(app, 'setup');
  assert.equal(await screen.locator('html').getAttribute('dir'), 'rtl');
  const places = await screen.locator('[data-places]').innerText();
  for (const place of [userData, '.claude', '.nassaj-users', '.nassaj-provider-secrets.key', path.join('.local', 'share', 'nassaj')]) assert.ok(places.includes(place), place);

  await screen.getByRole('button', { name: 'English' }).click();
  assert.equal(await screen.locator('html').getAttribute('dir'), 'ltr');
  await screen.getByLabel('Name', { exact: true }).fill(profile.username);
  await screen.getByLabel('Password', { exact: true }).fill('elevenchars');
  await screen.getByRole('button', { name: 'Create account' }).click();
  await screen.getByText('at least 12 characters').and(screen.getByRole('alert')).waitFor();
  assert.equal((await serverPids(app)).length, 0, 'no server starts for a refused password');
  await screen.getByLabel('Password', { exact: true }).fill(profile.password);
  await screen.getByRole('button', { name: 'Create account' }).click();

  const page = await applicationWindow(app);
  firstOrigin = new URL(page.url()).origin;
  await page.waitForLoadState();
  assert.equal(await page.evaluate(() => `${typeof window.nassajLauncher} ${typeof require} ${typeof process}`),
    'undefined undefined undefined');
  const file = path.join(profile.project, 'saved.txt');
  const document = path.join(profile.project, 'docs', 'note.md');
  fs.mkdirSync(path.dirname(document));
  fs.writeFileSync(document, 'before');
  await page.evaluate(exerciseProject, { ...credentials(), first: true, folder: profile.project, file, document, contents: 'saved by the desktop app' });
  for (const saved of [file, document]) assert.equal(fs.readFileSync(saved, 'utf8'), 'saved by the desktop app');
  assert.ok(!fs.readFileSync(path.join(userData, 'logs/server.log'), 'utf8').includes(profile.password));
  const options = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => {
    const { sandbox, contextIsolation, nodeIntegration, webviewTag, preload } = window.webContents.getLastWebPreferences();
    return { sandbox, contextIsolation, nodeIntegration, webviewTag, preload: preload ?? null };
  }));
  assert.deepEqual(options, [{ sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, preload: null }]);
});

test('the application window cannot leave its origin, and a second start only focuses it', { skip, timeout: 180_000 }, async (t) => {
  const app = await open('en');
  t.after(() => app.close().catch(() => {}));
  const page = await applicationWindow(app);
  assert.equal(new URL(page.url()).origin, firstOrigin, 'the origin survives a restart');
  await page.waitForLoadState();
  await app.evaluate(({ shell }) => { globalThis.opened = []; shell.openExternal = async (url) => { globalThis.opened.push(url); }; });

  for (const target of ['https://example.com/', 'http://127.0.0.1:9/', 'data:text/html,x']) {
    await page.evaluate((url) => { window.location.href = url; }, target);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(new URL(page.url()).origin, firstOrigin, target);
  }
  await page.evaluate(() => {
    window.open('https://example.com/docs');
    window.open('file:///etc/passwd');
    window.open('ms-settings:privacy');
  });
  await page.evaluate(() => { window.open('/wiki', '_blank', 'noopener'); });
  const wiki = await windowWhere(app, async (other) => other.url() === `${firstOrigin}/wiki`);
  assert.equal(await wiki.evaluate(() => typeof window.nassajLauncher), 'undefined');
  assert.deepEqual(await app.evaluate(() => globalThis.opened),
    ['https://example.com/', 'http://127.0.0.1:9/', 'https://example.com/docs']);
  assert.equal(app.windows().length, 2);

  const permissions = await page.evaluate(async () => {
    const state = async (name) => (await navigator.permissions.query({ name })).state;
    return [await Notification.requestPermission(), await state('geolocation'), await state('clipboard-read')];
  });
  assert.deepEqual(permissions, ['denied', 'denied', 'denied']);

  await assert.rejects(open('en').then((second) => second.close()), 'a second start ends by itself');
  assert.equal(app.windows().length, 2);
});

test('a crashed server restarts once, then the error page names the log', { skip, timeout: 180_000 }, async (t) => {
  const app = await open('en');
  t.after(() => app.close().catch(() => {}));
  await applicationWindow(app);
  const first = await crashServer(app);
  await applicationWindow(app);
  await crashServer(app, first);
  const screen = await screenWindow(app, 'error');
  assert.ok((await screen.locator('body').innerText()).includes(path.join(userData, 'logs', 'server.log')));
  await screen.getByRole('button', { name: 'Try again' }).click();
  await applicationWindow(app);
});

test('closing the window drains the server before the application ends', { skip, timeout: 120_000 }, async () => {
  const app = await open('en');
  const page = await applicationWindow(app);
  // SQLite removes its write-ahead file only when the server closes the database itself.
  const writeAhead = path.join(userData, 'data/auth.db-wal');
  assert.ok(fs.existsSync(writeAhead));
  await endApplication(app, closeWindow);
  assert.equal(fs.existsSync(writeAhead), false);
  assert.ok(page.isClosed());
  await assert.rejects(fetch(`${firstOrigin}/health`));
});
