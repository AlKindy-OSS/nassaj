/**
 * T-2255 S5, S12b: the real launcher against the real packaged server, as a first-time user, with a
 * stand-in for Nassaj.exe that speaks window/PROTOCOL.md and shows the pages in Chromium. What only the
 * real window can break (addresses, permissions, single start) is tested by window/test on Windows.
 *
 * SAFETY (ADR-276 I1): the launcher and the server it starts run in bubblewrap with a read-only
 * filesystem, a hidden real home and one disposable writable root.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { buildPackagedLayout, createProfile, sandboxUnavailable } from '../server/platform/__tests__/packaged-desktop.fixture.mjs';

import { createCopy, openBrowser, openWindow } from './window.fixture.mjs';
import { createOwner, exerciseProject } from './windows-smoke.mjs';

const skip = sandboxUnavailable() ?? false;
const SETTINGS = { version: '2.4.0.8', feed: 'http://127.0.0.1:9/none' };
let layout;
let copy;
let profile;
let userData;
let browser;

before(async () => {
  if (skip) return;
  layout = buildPackagedLayout();
  copy = createCopy(layout, SETTINGS);
  profile = createProfile(layout.scratch);
  userData = path.join(profile.home, 'بيانات التطبيق', 'Nassaj');
  browser = await openBrowser(copy.launcher);
});
after(async () => {
  await browser?.browser.close();
  layout?.remove();
});

/** One start of `program`, by default the copy that needs no component; `writable` lets it change its own folder. */
function open(t, language, { program = copy, writable = false, env = {} } = {}) {
  const window = openWindow(program, {
    language, context: browser.context, writableApp: writable,
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: profile.home, TMPDIR: profile.home, USERNAME: path.basename(layout.scratch),
      APPDATA: path.dirname(userData), LOCALAPPDATA: path.join(profile.home, 'Local'), SystemRoot: program.system,
      WORKSPACES_ROOT: path.dirname(profile.project), ...env,
    },
  });
  t.after(() => window.kill());
  return window;
}

/** The processes of the packaged server of this test, which its own folder names. */
const serverPids = () => fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).filter((pid) => {
  try {
    const [program, script = ''] = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return program.endsWith('node.exe') && script.startsWith(layout.scratch) && script.endsWith('dist-server/server/bootstrap.js');
  } catch { return false; }
}).map(Number);

async function crashServer(not) {
  for (;;) {
    const [pid] = serverPids().filter((value) => value !== not);
    if (pid) { process.kill(pid, 'SIGKILL'); return pid; }
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
}

/** The ways a launch ends; each must end the launcher by itself, within the time that the installer waits. */
const ENDS = {
  user: (window) => window.tell('closing', { by: 'user' }), windows: (window) => window.tell('closing', { by: 'windows' }), lost: (window) => window.lose(),
};
async function end(window, how = 'user') {
  const sent = window.count('quit');
  ENDS[how](window);
  const late = new Promise((resolve) => { setTimeout(resolve, 20_000, 'still running').unref(); });
  assert.equal(await Promise.race([window.ended, late]), 0, window.output().slice(-2000));
  assert.equal(window.count('quit') - sent, how === 'user' ? 1 : 0);
  assert.equal(serverPids().length, 0);
}

/** A copy of the application without the Claude component, and a registry that is down until `online`. */
async function copyWithoutComponent(t) {
  const program = createCopy(layout, { ...SETTINGS, name: 'مجلد نسّاج' });
  const runtime = program.layout.app;
  fs.mkdirSync(path.join(layout.scratch, 'package'));
  fs.writeFileSync(path.join(layout.scratch, 'package', 'package.json'), '{"name":"@fixture/claude","version":"9.8.7"}');
  const archive = execFileSync('tar', ['-czf', '-', 'package'], { cwd: layout.scratch });
  const registry = { online: false, asked: 0 };
  const server = http.createServer((_request, response) => {
    registry.asked += 1;
    if (registry.online) response.end(archive);
    else response.writeHead(503).end();
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  fs.writeFileSync(path.join(runtime, 'EXTERNAL_PACKAGES.json'), JSON.stringify([{
    name: '@fixture/claude', version: '9.8.7', installPath: 'components/claude',
    integrity: `sha512-${createHash('sha512').update(archive).digest('base64')}`,
    tarballUrl: `http://127.0.0.1:${server.address().port}/claude.tgz`,
  }]));
  return { program, runtime, registry };
}

const credentials = () => ({ username: profile.username, password: profile.password });
const shot = async (page, name) => {
  if (process.env.NASSAJ_SCREEN_SHOT) await page.screenshot({ path: path.join(process.env.NASSAJ_SCREEN_SHOT, `${name}.png`), fullPage: true });
};
let firstOrigin;

test('the Claude component is named, downloaded on request, and returns by itself after an update (A12)', { skip, timeout: 180_000 }, async (t) => {
  const { program, runtime, registry } = await copyWithoutComponent(t);
  const window = open(t, 'en', { program, writable: true });
  const screen = await window.screen('component');
  const shown = await screen.locator('[data-screen="component"]').innerText();
  for (const fact of ['Anthropic', '@fixture/claude 9.8.7', '127.0.0.1']) assert.ok(shown.includes(fact), fact);
  await screen.waitForFunction(() => document.querySelector('header img').naturalWidth > 0 && document.fonts.size === 4
    && [...document.fonts].some((face) => face.status === 'loaded'), null, { timeout: 10_000 });
  await shot(screen, 'component-en');
  await screen.getByRole('button', { name: 'Download and continue' }).click();
  await screen.getByRole('alert').filter({ hasText: 'Check your internet connection' }).waitFor();
  await screen.getByRole('button', { name: 'العربية' }).click();
  await shot(screen, 'component-ar');
  assert.equal(serverPids().length, 0, 'the server waits for the component');
  registry.online = true;
  await screen.getByRole('button', { name: 'إعادة المحاولة' }).click();
  await window.screen('setup');
  const installed = path.join(runtime, 'components/claude');
  assert.ok(fs.existsSync(path.join(installed, 'package.json')));
  await end(window);

  // An update replaces the folder of the application; its component is gone with the old one.
  fs.rmSync(installed, { recursive: true });
  registry.asked = 0;
  const updated = open(t, 'en', { program, writable: true });
  await updated.screen('setup');
  assert.ok(fs.existsSync(path.join(installed, 'package.json')));
  assert.equal(registry.asked, 0, 'the kept copy needs no network');
  await end(updated);
});

for (const how of Object.keys(ENDS)) {
  test(`the first-run screen ends completely (${how})`, { skip, timeout: 120_000 }, async (t) => {
    const window = open(t, 'en');
    await window.screen('setup');
    await end(window, how);
  });
}

test('a first-time user creates the owner and lands in the application', { skip, timeout: 180_000 }, async (t) => {
  const window = open(t, 'ar');
  const screen = await window.screen('setup');
  assert.equal(await screen.locator('html').getAttribute('dir'), 'rtl');
  const places = await screen.locator('[data-places]').innerText();
  for (const place of [userData, '.claude', '.nassaj-users', '.nassaj-provider-secrets.key', path.join('.local', 'share', 'nassaj'), path.join('Local', 'Nassaj')]) {
    assert.ok(places.includes(place), place);
  }
  await shot(screen, 'setup-ar');

  await screen.getByRole('button', { name: 'English' }).click();
  assert.equal(await screen.locator('html').getAttribute('dir'), 'ltr');
  await screen.getByLabel('Name', { exact: true }).fill(profile.username);
  await screen.getByLabel('Password', { exact: true }).fill('elevenchars');
  await screen.getByRole('button', { name: 'Create account' }).click();
  await screen.getByText('at least 12 characters').and(screen.getByRole('alert')).waitFor();
  assert.equal(serverPids().length, 0, 'no server starts for a refused password');
  // R5: letters outside ASCII cross the channel unchanged; the sign-in below proves it.
  Object.assign(profile, { username: 'سالم', password: 'كلمة مرور طويلة-1' });
  await createOwner(window, credentials());

  const page = await window.application();
  firstOrigin = new URL(page.url()).origin;
  await page.waitForLoadState();
  const file = path.join(profile.project, 'saved.txt');
  const document = path.join(profile.project, 'docs', 'note.md');
  fs.mkdirSync(path.dirname(document));
  fs.writeFileSync(document, 'before');
  await page.evaluate(exerciseProject, { ...credentials(), first: true, folder: profile.project, file, document, contents: 'saved by the desktop app' });
  for (const saved of [file, document]) assert.equal(fs.readFileSync(saved, 'utf8'), 'saved by the desktop app');
  for (const text of [window.output(), fs.readFileSync(path.join(userData, 'logs/server.log'), 'utf8')]) assert.ok(!text.includes(profile.password));
  await end(window);
});

test('a crashed server restarts once below the open page, then the error page names the log', { skip, timeout: 180_000 }, async (t) => {
  // The user's own proxy is dead and names no exception: the launcher must still reach its server.
  const window = open(t, 'en', { env: { HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9' } });
  const page = await window.application();
  assert.equal(new URL(page.url()).origin, firstOrigin, 'the origin survives a restart');
  const first = await crashServer();
  await window.page(() => window.count('open') === 2, 'the second server');
  assert.deepEqual([window.count('screen'), page.isClosed()], [1, false], 'the page stays open during the restart');
  assert.equal((await fetch(`${firstOrigin}/health`)).status, 200);
  await crashServer(first);
  const screen = await window.screen('error');
  assert.ok((await screen.locator('body').innerText()).includes(path.join(userData, 'logs', 'server.log')));
  await shot(screen, 'error-en');
  await screen.getByRole('button', { name: 'Open log folder' }).click();
  const asked = path.join(layout.scratch, 'Windows', 'explorer.exe.asked');
  await window.page(() => fs.existsSync(asked), 'the folder of the log');
  assert.equal(fs.readFileSync(asked, 'utf8'), `/select,"${path.join(userData, 'logs', 'server.log')}"\n`);
  await screen.getByRole('button', { name: 'Try again' }).click();
  await window.application();
  await end(window);
});

test('the error page works alone after the launcher ended, with or without what it said before', { skip, timeout: 60_000 }, async (t) => {
  const page = await browser.context.newPage();
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const sent = [];
  await page.exposeFunction('sent', (message) => { sent.push(message.type); });
  await page.addInitScript(() => {
    window.chrome = { ...window.chrome, webview: { postMessage: (message) => window.sent(message), addEventListener: (_type, listener) => { window.deliver = (state) => listener({ data: { type: 'screen', state } }); } } };
  });
  await page.goto('https://launcher.nassaj.example/index.html');
  const alone = { name: 'error', code: 'desktop_launcher_stopped', language: 'ar' };
  await page.evaluate((state) => window.deliver(state), alone);
  await page.getByText('توقّف جزء من نسّاج').waitFor();
  assert.equal(await page.getByRole('button', { name: 'فتح مجلد السجل' }).isVisible(), false);
  await shot(page, 'launcher-stopped-ar');
  await page.getByRole('button', { name: 'إعادة المحاولة' }).click();

  await page.evaluate((state) => window.deliver(state), { name: 'error', code: 'desktop_start_failed', language: 'ar', log: '/x/server.log', offer: { version: '2.4.0.9', manual: false } });
  await page.getByText('الإصدار 2.4.0.9 جاهز').waitFor();
  await shot(page, 'offer-ar');
  await page.getByRole('button', { name: 'تثبيت الإصدار الجديد' }).click();
  await page.evaluate((state) => window.deliver(state), { ...alone, offer: { version: '2.4.0.9', manual: false }, log: '/x/server.log' });
  assert.equal(await page.getByRole('button', { name: 'تثبيت الإصدار الجديد' }).isVisible(), false, 'nobody could install it');
  assert.deepEqual([sent, errors], [['ready', 'retry', 'open-update'], []]);
});

test('Nassaj opened again while the old one still ends waits for it and keeps its address (R4)', { skip, timeout: 120_000 }, async (t) => {
  const old = open(t, 'en');
  await old.application();
  const [first] = serverPids();
  old.lose();
  const next = open(t, 'en');
  const page = await next.application();
  assert.equal(new URL(page.url()).origin, firstOrigin);
  assert.equal(await old.ended, 0);
  assert.ok(!serverPids().includes(first), 'two servers on one database');
  await end(next);
});

test('closing the window drains the server before the launcher ends', { skip, timeout: 120_000 }, async (t) => {
  const window = open(t, 'en');
  await window.application();
  // SQLite removes its write-ahead file only when the server closes the database itself.
  const writeAhead = path.join(userData, 'data/auth.db-wal');
  assert.ok(fs.existsSync(writeAhead));
  await end(window);
  assert.equal(fs.existsSync(writeAhead), false);
  await assert.rejects(fetch(`${firstOrigin}/health`));
});
