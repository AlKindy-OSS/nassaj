/** The window rules, dialogs and downloads (P5, P6, P7 of ADR-276 D9) on a page of the tests: it can redirect, embed and ask for what Nassaj's own page never does. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { answerFileDialog, clickOn, clickTitle, foreignDialog, otherWindow, typeKeys, windows as windowsOf } from './desktop.mjs';
import { DEBUG_PORT, powershell, until } from './session.mjs';

const NAME = 'تقرير الرحلة.txt';
const PAGE = `<!doctype html><meta charset="utf-8"><title>rules</title><p>rules
<input id="file" type="file"><input id="folder" type="file" webkitdirectory multiple>`;

const listen = async (handler) => {
  const server = http.createServer(handler);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { port: server.address().port, close: () => server.close() };
};

export async function startRulePage() {
  const foreignHits = [];
  const foreign = await listen((request, response) => { foreignHits.push(request.url); response.end('foreign'); });
  const local = await listen((request, response) => {
    if (request.url === '/redirect') return response.writeHead(302, { Location: `http://127.0.0.1:${foreign.port}/redirected` }).end();
    if (request.url === '/report') {
      return response.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`خادم ${NAME}`)}` }).end('from the server');
    }
    return response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(request.url === '/second' ? '<title>second</title>second' : PAGE);
  });
  return { port: local.port, foreign: `http://127.0.0.1:${foreign.port}`, foreignHits, close: () => { foreign.close(); local.close(); } };
}

/** Go somewhere from inside the page, and expect a note of the refusal while the page stays. */
async function refused(program, page, what, act, expected) {
  const before = program.notes(what).length;
  const address = page.url();
  await act().catch(() => {}); // A cancelled navigation may end the call with an error.
  const note = await program.note(what, { count: before + 1, timeoutMs: 15_000 });
  assert.match(note.detail, expected);
  assert.equal(page.url(), address, 'the page left');
}

const go = (page, url) => () => page.evaluate((target) => { location.href = target; }, url);
const settingsRuns = () => powershell('@(Get-Process SystemSettings -ErrorAction SilentlyContinue).Count');

export async function checkNavigation(program, page, { foreign, foreignHits }) {
  await refused(program, page, 'navigation-refused', go(page, `${foreign}/link`), /^http/);
  await refused(program, page, 'navigation-refused', go(page, '/redirect'), /^redirect http/);
  await refused(program, page, 'navigation-refused', () => page.goto('file:///C:/Windows/win.ini', { timeout: 5000 }), /^file:/);
  await refused(program, page, 'window-refused', () => page.evaluate((url) => { window.open(url); }, `${foreign}/window`), /^http/);
  // The log names only the place, never the path, so what the browser of the user asked for tells which link it was.
  await until('the browser of the user', () => foreignHits.includes('/link'), 30_000).catch(() => {});
  return `another origin, a redirect to one and file: refused; the browser of the user asked for ${[...new Set(foreignHits)].join(' ') || 'nothing'}`;
}

/** A Windows link must not start anything, however the page tries it. */
export async function checkSchemes(program, page) {
  const ways = {
    link: go(page, 'ms-settings:about'),
    window: () => page.evaluate(() => { window.open('ms-settings:about'); }),
    frame: () => page.evaluate(() => { document.body.append(Object.assign(document.createElement('iframe'), { src: 'ms-settings:about' })); }),
  };
  const seen = [];
  for (const [name, act] of Object.entries(ways)) {
    const before = program.notes().length;
    await act().catch(() => {});
    await new Promise((resolve) => { setTimeout(resolve, 3000); });
    seen.push(`${name}: ${program.notes().slice(before).map(({ what }) => what).join('+') || 'no event'}`);
  }
  assert.equal(await settingsRuns(), '0', `Windows settings were opened (${seen})`);
  return `Windows settings never started; ${seen.join('; ')}`;
}

/** A window that the page opened, found and used without Playwright, which loses it when the control takes it over. */
async function openedWindow(title) {
  const { webSocketDebuggerUrl } = await until(`the window "${title}"`, async () => (await windows()).find((entry) => entry.title === title), 15_000)
    .catch(async (error) => { throw new Error(`${error.message}; there are ${JSON.stringify((await windows()).map(({ url, title: name }) => [name, url]))}`); });
  const run = (expression) => new Promise((resolve, reject) => {
    const socket = new WebSocket(webSocketDebuggerUrl);
    const timer = setTimeout(() => { socket.close(); reject(new Error(`no answer for ${expression}`)); }, 5000);
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, userGesture: true, returnByValue: true } }));
    socket.onmessage = ({ data }) => { clearTimeout(timer); socket.close(); resolve(JSON.parse(data).result?.result?.value); };
    socket.onerror = () => { clearTimeout(timer); reject(new Error('the window has no debugging socket')); };
  });
  return { url: () => run('location.href'), run };
}
const windows = async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json()).filter(({ type }) => type === 'page');

export async function checkNewWindows(program, page, { foreign }) {
  const leaves = async (opened, name) => {
    const address = await opened.url();
    const before = program.notes('navigation-refused').length;
    await opened.run(`location.href = '${foreign}/${name}'`);
    const { detail } = await program.note('navigation-refused', { count: before + 1, timeoutMs: 15_000 });
    assert.equal(detail, foreign);
    assert.equal(await opened.url(), address, 'the window left');
  };
  await page.evaluate(() => { window.open('/second'); });
  const second = await openedWindow('second');
  await leaves(second, 'from-second');
  await second.run("window.chrome?.webview?.postMessage?.('from the second')");
  await second.run('window.close()');
  await page.evaluate(() => {
    window.lastWindow = window.open('about:blank');
    window.lastWindow.document.write('<title>written</title>');
    window.lastWindow.document.close();
  });
  const blank = await openedWindow('written');
  await leaves(blank, 'from-blank');
  await blank.run('window.close()');
  await until('both windows are closed', async () => (await windows()).length === 1, 15_000);
  assert.deepEqual(program.notes('page-message-refused'), [], 'a message of the second window arrived');
  return 'a local page and about:blank open, follow the same rules, and close';
}

export async function checkPermissions(program, page) {
  await page.bringToFront();
  const outcome = await page.evaluate(async () => {
    const attempt = (work) => Promise.race([work().then(() => 'ALLOWED', (error) => error.name ?? `code ${error.code}`),
      new Promise((resolve) => { setTimeout(resolve, 10_000, 'no answer'); })]);
    const { mediaDevices, geolocation, clipboard } = navigator;
    return {
      camera: await attempt(() => mediaDevices.getUserMedia({ video: true })),
      microphone: await attempt(() => mediaDevices.getUserMedia({ audio: true })),
      location: await attempt(() => new Promise((resolve, reject) => { geolocation.getCurrentPosition(resolve, (error) => reject({ code: error.code })); })),
      clipboard: await attempt(() => clipboard.readText()),
      screen: await attempt(() => mediaDevices.getDisplayMedia({ video: true })),
      notification: await Notification.requestPermission(),
    };
  });
  const notes = [...program.notes('permission-refused').map(({ detail }) => detail), ...program.notes('capture-refused').map(() => 'ScreenCapture')];
  const evidence = `${JSON.stringify(outcome)}; refused by our handlers: ${[...new Set(notes)].join(' ')}`;
  assert.ok(['camera', 'microphone', 'clipboard', 'screen'].every((name) => outcome[name] === 'NotAllowedError'), evidence);
  assert.equal(outcome.location, 'code 1', evidence);
  assert.equal(outcome.notification, 'denied', evidence);
  for (const kind of ['Camera', 'Microphone', 'Geolocation', 'ClipboardRead', 'ScreenCapture']) assert.ok(notes.includes(kind), `${kind} was not refused by us: ${evidence}`);
  return evidence;
}

/** The page tries every way to talk to the program. */
export async function checkNoBridge(program, page) {
  const offered = await page.evaluate(async () => {
    const bridge = window.chrome?.webview;
    let host = 'none';
    try {
      bridge?.postMessage('from the page');
      bridge?.postMessageWithAdditionalObjects?.('objects', []);
      host = await Promise.race([bridge?.hostObjects?.anything?.value, new Promise((resolve) => { setTimeout(resolve, 2000, 'no answer'); })]);
    } catch (error) {
      host = error.message;
    }
    return { bridge: typeof bridge, host: String(host) };
  });
  await new Promise((resolve) => { setTimeout(resolve, 2000); });
  assert.deepEqual(program.notes('page-message-refused'), [], 'a message of the page arrived');
  return `chrome.webview is ${offered.bridge}, host objects: ${offered.host}; no message arrived`;
}

/** The keyboard belongs to the page from the start and after every return, without a click. */
export async function checkKeyboard(program, page) {
  const inFront = async () => (await windowsOf(program.pid)).some(({ front }) => front);
  // Only real keys prove it: `document.hasFocus()` stays true even behind another program.
  await until('our window in front', inFront, 10_000);
  await page.evaluate(() => {
    const field = Object.assign(document.createElement('input'), { id: 'typed' });
    document.body.append(field);
    field.focus();
  });
  const typed = () => page.evaluate(() => document.querySelector('#typed').value);
  await typeKeys('one');
  await until('the first keys', async () => await typed() === 'one', 10_000);
  const away = otherWindow(10);
  await Promise.race([until('the other window in front', async () => !await inFront(), 30_000), away.then(() => { throw new Error('the other window left without having been in front'); })]);
  await away;
  await clickTitle((await windowsOf(program.pid)).find(({ visible, title }) => visible && title));
  await until('our window in front again', inFront, 10_000);
  await typeKeys('two');
  await until('the keys after the return', async () => await typed() === 'onetwo', 10_000);
  await page.evaluate(() => document.querySelector('#typed').remove());
  return 'keys arrive in the same field at the start and after another program was in front, without a click';
}

/** The browser asks once more before a page gets a whole folder. */
async function confirmFolder(page) {
  for (const deadline = Date.now() + 40_000; Date.now() < deadline;) {
    if (await page.evaluate(() => document.querySelector('#folder').files.length)) return 'without a question';
    for (const button of ['Upload', 'رفع']) if (await clickOn(button)) await new Promise((resolve) => { setTimeout(resolve, 1000); });
  }
  throw new Error('the folder never arrived');
}

export async function checkFileDialogs(program, page) {
  const folder = path.join(os.homedir(), 'مجلد');
  fs.mkdirSync(path.join(folder, 'داخل'), { recursive: true });
  for (const file of [path.join(folder, NAME), path.join(folder, 'داخل', 'b.txt')]) fs.writeFileSync(file, 'proof');
  const foreign = foreignDialog();
  let foreignAnswer;
  try {
    await until('the dialog of another program', foreign.isOpen, 30_000);
    await page.locator('#file').click({ noWaitAfter: true });
    await answerFileDialog(program.pid, path.join(folder, NAME));
  } finally {
    foreignAnswer = await foreign.end();
  }
  assert.equal(foreignAnswer, 'Cancel', 'the dialog of another program was answered');
  const read = () => page.evaluate(async () => { const [file] = document.querySelector('#file').files; return file && `${file.name}: ${await file.text()}`; });
  assert.equal(await until('the file', read, 15_000), `${NAME}: proof`);
  await page.locator('#folder').click({ noWaitAfter: true });
  await answerFileDialog(program.pid, folder);
  await confirmFolder(page);
  const names = await page.evaluate(() => [...document.querySelector('#folder').files].map((file) => file.webkitRelativePath).sort());
  assert.deepEqual(names, [`مجلد/${NAME}`, 'مجلد/داخل/b.txt'].sort());
  return `the file ${NAME} and a folder with ${names.length} files arrived through the dialogs of Windows; the open dialog of another program was left alone`;
}

const downloadsFolder = () => powershell("(New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path");
const arrives = async (file, content) => until(file, () => fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content, 20_000);

export async function checkDownloads(program, page) {
  const downloads = await downloadsFolder();
  await page.evaluate(([name]) => {
    const link = (id, href, download) => document.body.append(Object.assign(document.createElement('a'), { id, href, download, textContent: id }));
    link('made', URL.createObjectURL(new Blob(['from the page'])), name);
    link('sent', '/report', '');
    const several = Object.assign(document.createElement('button'), { id: 'several', textContent: 'several' });
    const save = (name) => Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([name])), download: name }).click();
    window.save = save;
    several.onclick = () => { for (const number of [1, 2, 3]) save(`several-${number}.txt`); };
    document.body.append(several);
  }, [NAME]);
  for (const [id, name, content] of [['#made', NAME, 'from the page'], ['#sent', `خادم ${NAME}`, 'from the server']]) {
    await page.locator(id).click({ noWaitAfter: true });
    await arrives(path.join(downloads, name), content);
  }
  await page.locator('#several').click({ noWaitAfter: true });
  for (const number of [1, 2, 3]) await arrives(path.join(downloads, `several-${number}.txt`), `several-${number}.txt`);
  const allowed = program.notes('permission-allowed').map(({ detail }) => detail);
  assert.ok(allowed.every((kind) => kind === 'MultipleAutomaticDownloads'), `also allowed: ${allowed}`);
  // Still allowed afterwards: a refusal would last until the page is loaded again.
  await page.locator('#made').click({ noWaitAfter: true });
  await arrives(path.join(downloads, NAME.replace('.txt', ' (1).txt')), 'from the page');
  return `one click each, three files from one click and one more afterwards arrive in ${downloads}; allowed permissions: ${[...new Set(allowed)].join(' ') || 'none was asked'}`;
}
