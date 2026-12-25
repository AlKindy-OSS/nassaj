import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { logPath } from './host.cjs';
import { createChecks, readLog } from './windows-diagnostics.mjs';
import { applicationTitle, closeLikeUser, stagedExecutable, startProgram } from './windows-program.mjs';

const projectName = 'مشروع محلي';
const desktop = path.dirname(fileURLToPath(import.meta.url));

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

/**
 * The launcher's own first-run pages, by its field names because its language follows Windows. `nassaj` is
 * the program of windows-program.mjs, or its stand-in on Linux (window.fixture.mjs).
 */
export async function createOwner(nassaj, credentials) {
  const first = await nassaj.screen('component', 'setup');
  if (await first.locator('[data-screen="component"]').isVisible()) await first.locator('#install-component').click();
  const screen = await nassaj.screen('setup');
  await screen.locator('#username').fill(credentials.username);
  await screen.locator('#password').fill(credentials.password);
  await screen.locator('#setup button[type="submit"]').click();
  await nassaj.disconnect();
}

/** Open the application as a user does, with nothing connected to it, and close its window. */
async function reopenLikeUser(options, title) {
  const nassaj = startProgram(options);
  try {
    await closeLikeUser(title, nassaj.ended);
  } finally {
    await nassaj.kill();
  }
}

async function refusesStrangers(page) {
  const url = new URL('/api/projects', page.url());
  const { status } = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  assert.ok([401, 403].includes(status), 'Public request reached project data: ' + status);
}

/** Every step a user takes in one launch; each is tried even when an earlier one failed. */
async function useApplication({ nassaj, checks, root, userData, credentials, first }) {
  const check = (name, work) => checks.check(`${first ? 'first' : 'second'} launch, ${name}`, work, nassaj.pages);
  if (first) await check('create the owner', () => createOwner(nassaj, credentials));
  const page = await check('open the application window', () => nassaj.application());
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
    assert.ok((await stat(path.join(userData, 'data', 'auth.db'))).size, 'Empty desktop database');
  });
  return id;
}

/** Start the application with a disposable data folder, use it, and print its logs when a check failed. */
async function launch({ checks, ...options }) {
  const failedBefore = checks.failed();
  const nassaj = startProgram({ ...options, secrets: [options.credentials.password] });
  try {
    return await useApplication({ ...options, nassaj, checks });
  } finally {
    await checks.check('close the application', () => nassaj.close());
    await nassaj.kill();
    if (checks.failed() > failedBefore) {
      checks.report('browser events', nassaj.events());
      checks.report('window log', nassaj.log());
      checks.report('server log', readLog(logPath(options.userData)));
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
    // The launcher keeps its data below APPDATA, the window below LOCALAPPDATA.
    const env = { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: path.join(root, 'Local'), WORKSPACES_ROOT: root };
    const userData = path.join(root, 'Nassaj');
    const options = { executablePath, env, root, userData, credentials, checks };
    const firstId = await launch({ ...options, first: true });
    const nextId = await launch({ ...options, first: false });
    await checks.check('third launch, with nothing connected', () => reopenLikeUser(options, applicationTitle(stage)),
      async () => readLog(logPath(userData)));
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
