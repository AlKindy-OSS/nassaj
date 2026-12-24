import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { logPath } from './host.cjs';
import { createChecks, readLog, watchApplication } from './windows-diagnostics.mjs';

const projectName = 'مشروع محلي';
const desktop = path.dirname(fileURLToPath(import.meta.url));

/** Refuse an incomplete staging area before starting Electron or touching a profile. */
export async function stagedExecutable(stage) {
  if (!stage) throw new Error('Set NASSAJ_WINDOWS_STAGE to the win-unpacked directory');
  for (const file of ['Nassaj.exe', 'resources/runtime/node.exe', 'resources/runtime/dist/index.html',
    'resources/runtime/dist-server/server/index.js']) {
    const info = await stat(path.resolve(stage, file));
    assert.ok(info.isFile() && info.size, 'Empty Windows runtime file: ' + file);
  }
  return path.resolve(stage, 'Nassaj.exe');
}

/** Every script, style and icon that the served page names must arrive; one 404 leaves an empty window. */
export async function assertClientLoads(origin) {
  const get = (url) => fetch(new URL(url, origin), { signal: AbortSignal.timeout(15000) });
  const page = await get('/');
  const files = [...(await page.text()).matchAll(/<(?:script|link)[^>]+(?:src|href)="(\/[^"]+)"/g)].map(([, url]) => url);
  assert.ok(page.ok && files.some((url) => /\.js$/.test(url)), 'The page names no script');
  const missing = [];
  for (const url of files) {
    const { ok, status } = await get(url);
    if (!ok) missing.push(`${status} ${url}`);
  }
  assert.deepEqual(missing, [], 'Files of the page did not load');
}

/** Runs inside the application page: sign in, open the project, save a file, read it in the terminal. */
export async function exerciseProject({ username, password, folder, file, document, contents, first }) {
  const send = (url, body, token, method = body ? 'POST' : 'GET') => fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: body && JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  const accepted = async (response, what) => {
    if (!response.ok) throw new Error(`${what}: ${response.status} ${await response.text()}`);
    return response;
  };
  const login = await accepted(await send('/api/auth/login', { username, password }), 'Desktop sign-in failed');
  const { token } = await login.json();
  if (first) {
    await accepted(await send('/api/projects/create-project', { path: folder }, token), 'Local project creation failed');
  }
  const listing = await accepted(await send('/api/projects?skipSync=1', null, token), 'Cannot list local projects');
  const projects = await listing.json();
  const normalize = value => value.replaceAll('\\', '/').toLowerCase();
  const projectId = projects.find(entry => normalize(entry.fullPath) === normalize(folder))?.projectId;
  if (!projectId) throw new Error('Project not found after launch');
  for (const filePath of [file, document]) {
    await accepted(await send(`/api/projects/${projectId}/file`, { filePath, content: contents }, token, 'PUT'), `Saving ${filePath} failed`);
  }
  const opened = await accepted(await send('/api/terminals', { cwd: folder }, token), 'Terminal did not open');
  const terminalId = (await opened.json()).terminal.id;
  const terminal = await new Promise((resolve) => {
    let output = '';
    const socket = new WebSocket(`ws://${location.host}/terminal?token=${encodeURIComponent(token)}`);
    const finish = () => { clearTimeout(deadline); socket.close(); resolve(output); };
    const deadline = setTimeout(finish, 30000);
    socket.onopen = () => socket.send(JSON.stringify({ type: 'init', terminalId, cols: 120, rows: 30 }));
    socket.onclose = finish;
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      // `cat` exists in PowerShell and bash, and the typed line itself does not contain the answer.
      if (message.type === 'attached') socket.send(JSON.stringify({ type: 'input', data: 'cat saved.txt\r' }));
      output += message.type === 'output' ? message.data : data;
      if (output.includes(contents)) finish();
    };
  });
  if (!terminal.includes(contents)) throw new Error('Terminal did not show the saved file: ' + terminal);
  return projectId;
}

/** The launcher's own first-run pages, by its field names because its language follows Windows. */
export async function createOwner(app, credentials) {
  const screen = await app.firstWindow({ timeout: 60000 });
  const component = screen.locator('[data-screen="component"]');
  await component.or(screen.locator('[data-screen="setup"]')).filter({ visible: true }).waitFor({ timeout: 60000 });
  if (await component.isVisible()) await screen.locator('#install-component').click();
  await screen.locator('[data-screen="setup"]').waitFor({ state: 'visible', timeout: 300000 });
  await screen.locator('#username').fill(credentials.username);
  await screen.locator('#password').fill(credentials.password);
  await screen.locator('#setup button[type="submit"]').click();
}

/** The application window, which replaces the launcher page once the server proved its identity. */
export async function applicationWindow(app) {
  for (const deadline = Date.now() + 120000; Date.now() < deadline;) {
    const page = app.windows().find(window => window.url().startsWith('http://127.0.0.1:'));
    if (page) return page;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('The application window did not open');
}

/**
 * Runs inside the application. Playwright 1.66 can block a window that opens straight into a page with a
 * service worker: it lets the worker start only after the new page answers, and the page waits for the
 * worker. An empty page first gives it that answer. `reopenLikeUser` covers the start without this.
 */
export function settleWindowsBeforeNavigation({ app }) {
  app.on('web-contents-created', (_created, contents) => {
    const load = contents.loadURL.bind(contents);
    contents.loadURL = async (...target) => {
      await load('about:blank');
      return load(...target);
    };
  });
}

/** Run a PowerShell line about the visible window of the running application. */
async function askWindow(script, title) {
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command',
    `$window = Get-Process Nassaj -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle }; ${script}`],
  { env: { ...process.env, EXPECTED_TITLE: title } });
  return stdout.trim();
}

/** Open the application as a user does, with no debugger attached, and close its window. */
async function reopenLikeUser({ executablePath, env, root }, title) {
  const child = spawn(executablePath, ['--user-data-dir=' + path.join(root, 'profile')], { env, stdio: 'ignore' });
  const ended = new Promise((resolve) => { child.once('exit', () => resolve(true)); });
  try {
    let shown = '';
    for (const deadline = Date.now() + 60000; shown !== 'True' && Date.now() < deadline;) {
      shown = await askWindow('[bool]($window | Where-Object { $_.MainWindowTitle -ceq $env:EXPECTED_TITLE })', title);
    }
    assert.equal(shown, 'True', 'The window never showed the application: ' + await askWindow('$window.MainWindowTitle', title));
    await askWindow('$window.CloseMainWindow()', title);
    const late = new Promise((resolve) => { setTimeout(resolve, 40000, false).unref(); });
    assert.ok(await Promise.race([ended, late]), 'The application kept running after its window closed');
  } finally {
    if (child.exitCode === null) await promisify(execFile)('taskkill.exe', ['/PID', String(child.pid), '/T', '/F']).catch(() => {});
  }
}

async function refusesStrangers(page) {
  const url = new URL('/api/projects', page.url());
  const { status } = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  assert.ok([401, 403].includes(status), 'Public request reached project data: ' + status);
}

/** Every step a user takes in one launch; each is tried even when an earlier one failed. */
async function useApplication({ app, pages, checks, root, profile, credentials, first }) {
  const check = (name, work) => checks.check(`${first ? 'first' : 'second'} launch, ${name}`, work, pages);
  if (first) await check('create the owner', () => createOwner(app, credentials));
  const page = await check('open the application window', () => applicationWindow(app));
  if (!page) return undefined;
  await check('load the files of the page', () => assertClientLoads(new URL(page.url()).origin));
  await check('show the interface', () => page.locator('#root > *').first().waitFor({ state: 'visible' }));
  await check('refuse a request without sign-in', () => refusesStrangers(page));
  const folder = path.join(root, projectName);
  const file = path.join(folder, 'saved.txt');
  // An existing file below docs/ can be shared by link, so the server saves it in its own way.
  const document = path.join(folder, 'docs', 'note.md');
  const contents = randomBytes(24).toString('hex');
  const id = await check('use a project, a file and the terminal',
    () => page.evaluate(exerciseProject, { ...credentials, first, folder, file, document, contents }));
  await check('keep the file and the database', async () => {
    for (const saved of [file, document]) assert.equal(await readFile(saved, 'utf8'), contents, saved + ' is not saved on the disk');
    assert.ok((await stat(path.join(profile, 'data', 'auth.db'))).size, 'Empty desktop database');
  });
  return id;
}

/** Start the application with a disposable profile, use it, and print its logs when a check failed. */
export async function launch({ executablePath, args = [], env, root, credentials, first, checks }) {
  const { _electron } = await import('playwright');
  const profile = path.join(root, 'profile');
  const electronLog = path.join(root, `electron-${first ? 1 : 2}.log`);
  const failedBefore = checks.failed();
  let app;
  let watched;
  try {
    app = await checks.check('start the application', () => _electron.launch({
      executablePath, timeout: 60000, env,
      args: [...args, '--user-data-dir=' + profile, '--enable-logging=file', '--log-file=' + electronLog],
    }));
    if (!app) return undefined;
    await app.evaluate(settleWindowsBeforeNavigation);
    watched = watchApplication(app, [credentials.password]);
    const actual = await app.evaluate(({ app }) => app.getPath('userData'));
    // Not a check: going on would use a real profile.
    assert.equal(path.relative(profile, actual), '', 'Desktop ignored the isolated test profile');
    return await useApplication({ app, pages: watched.pages, checks, root, profile, credentials, first });
  } finally {
    if (app) await checks.check('close the application', () => app.close());
    if (checks.failed() > failedBefore) {
      if (watched) checks.report('browser events', watched.events());
      if (watched) checks.report('Electron output', watched.output());
      checks.report('Electron log', readLog(electronLog));
      checks.report('server log', readLog(logPath(profile)));
    }
  }
}

/** Launch the actual staged app three times with a disposable profile, never a real user's database. */
export async function runWindowsSmoke(stage) {
  const executablePath = await stagedExecutable(stage);
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Requires Windows x64');
  const root = await mkdtemp(path.join(desktop, 'smoke-'));
  try {
    const folder = path.join(root, projectName);
    await mkdir(path.join(folder, 'docs'), { recursive: true });
    await writeFile(path.join(folder, 'docs', 'note.md'), 'before');
    const marker = path.join(folder, 'local.txt');
    const contents = randomBytes(24).toString('hex');
    await writeFile(marker, contents, { flag: 'wx' });
    const credentials = { username: 'localtest', password: randomBytes(32).toString('base64url') };
    const checks = createChecks({ secrets: [credentials.password] });
    const env = { ...process.env, HOME: root, USERPROFILE: root, WORKSPACES_ROOT: root };
    const options = { executablePath, env, root, credentials, checks };
    const firstId = await launch({ ...options, first: true });
    const nextId = await launch({ ...options, first: false });
    const [, title] = /<title>(.*)<\/title>/.exec(await readFile(path.join(stage, 'resources/runtime/dist/index.html'), 'utf8'));
    await checks.check('third launch, without a debugger', () => reopenLikeUser(options, title),
      async () => readLog(logPath(path.join(root, 'profile'))));
    await checks.check('keep the project and its files after a restart', async () => {
      assert.equal(firstId, nextId, 'Project identity changed after restart');
      assert.equal(await readFile(marker, 'utf8'), contents, 'Existing local file changed');
    });
    checks.finish();
    return { launches: 3, projectPersisted: true, databasePersisted: true, fileSaved: true, terminal: true, agentSession: 'not tested' };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await runWindowsSmoke(process.env.NASSAJ_WINDOWS_STAGE));
}
