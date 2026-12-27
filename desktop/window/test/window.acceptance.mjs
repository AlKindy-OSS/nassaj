/**
 * The real Nassaj.exe against PROTOCOL.md, D1 of ADR-276 and its conditions R1 to R8, on a disposable Windows computer.
 * The test plays the launcher through stand-in.cjs; with a staged package it also runs the real server.
 *
 *   node window.acceptance.mjs <folder of the test build> <folder of the user build> <folder for pictures> [checks, for example protocol,rules]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { APP_ID } from '../../product.cjs';
import { iconImages } from '../../windows-icon.mjs';
import { assertIconInside } from '../../windows-installer.mjs';

import { KEYS, minimise, picture, pressButton, pressKey, pressX, sendMessage, windowWith, windows } from './desktop.mjs';
import { listenForLaunchers } from './launcher.mjs';
import { withProxySetting } from './proxy.mjs';
import {
  checkDownloads, checkFileDialogs, checkNavigation, checkNewWindows, checkKeyboard, checkNoBridge, checkPermissions, checkSchemes, startRulePage,
} from './rules.mjs';
import { checkServer } from './server.mjs';
import { DEBUG_PORT, EXTRA_CERTIFICATES, FOREIGN_PORT, LOG, PROFILE, Program, createResults, cut, elevationType, kill, kinds, ours, powershell, until } from './session.mjs';

if (process.env.NASSAJ_DISPOSABLE_PROFILE !== '1') throw new Error('Set NASSAJ_DISPOSABLE_PROFILE=1 on a disposable machine');
const [folder, userFolder, pictures] = process.argv.slice(2, 5).map((place) => path.resolve(place));
const wanted = process.argv[5] ? process.argv[5].split(',') : undefined;
const SCREEN = 'https://launcher.nassaj.example';
const OWNER = { username: 'عبد الله القحطاني', password: 'كلمة "سر" طويلة\\١٢٣ 🔑' };
const secrets = [OWNER.password];
const WM = { queryEnd: 0x11, end: 0x16, power: 0x218, tray: 0x800 };
const RESUMED = 0x12, BALLOON_CLICKED = 0x405;

const CHECK_LIMIT_MS = 240_000;

const results = createResults(secrets);
const launchers = await listenForLaunchers();
let program;
let launcher;
let rules;

const describe = async () => [`--- log of the window\n${(program?.notes() ?? []).map(({ at, what, detail }) => `${at.slice(11, 23)} ${what} ${detail}`).join('\n')}`,
  `--- messages\n${(launcher?.received ?? []).map((message) => JSON.stringify(message)).join('\n')}`,
  `--- windows\n${program && !program.over ? JSON.stringify(await windows(program.pid).catch((error) => error.message)) : 'ended'}`].join('\n');
/** Every check also fails on an error that the window did not expect. */
const check = (name, work) => results.check(name, async () => {
  // An open dialog can hold a page back for ever.
  const evidence = await Promise.race([work(), delay(CHECK_LIMIT_MS).then(() => { throw new Error(`not done after ${CHECK_LIMIT_MS / 1000} s`); })]);
  assert.deepEqual(program.notes().filter(({ what }) => ['error', 'crash'].includes(what)), []);
  return evidence;
}, async () => {
  await shot(`failed-${name.replace(/\W+/g, '-')}`);
  return describe();
});
const shot = (name) => picture(path.join(pictures, `${name}.png`)).catch((error) => console.log(`no picture ${name}: ${error.message.split('\n')[0]}`));

/** A new Nassaj.exe with a new launcher, after everything of the last one ended. */
async function restart(env, { place = folder } = {}) {
  for (const each of [folder, userFolder]) await cut(each);
  program = new Program(place, launchers, env);
  launcher = await launchers.next();
}
const state = (name, more) => ({ type: 'screen', state: { name, language: 'en', log: 'C:\\x\\server.log', component: [], places: {}, ...more } });
const QUESTION = /^(Later|Stay open)$/;
const main = async () => (await windows(program.pid)).find(({ visible, parts }) => visible && !parts.some(({ text }) => QUESTION.test(text)));
const question = (more) => ({ type: 'ask', id: 'q1', title: 'Nassaj 2.4.0.9 is ready', text: 'Two terminals are open.\nThey end when Nassaj restarts.',
  buttons: [{ id: 'now', label: 'Restart now' }, { id: 'later', label: 'Later' }], default: 'now', cancel: 'later', ...more });

// --- PROTOCOL.md

async function startsWithNativeText() {
  await cut(folder);
  fs.rmSync(PROFILE, { recursive: true, force: true });
  program = new Program(folder, launchers);
  const from = Date.now();
  await windowWith(program.pid, 'Starting Nassaj');
  const shown = Date.now() - from;
  launcher = await launchers.next();
  await program.note('navigated', { match: (detail) => detail === SCREEN, timeoutMs: 90_000 });
  await windowWith(program.pid, 'Starting Nassaj'); // The launcher page is there, but has nothing to show yet.
  await shot('starting-en');
  const { info, hello } = launcher;
  assert.deepEqual(hello, { type: 'hello', protocol: 1, language: 'en', elevated: false });
  assert.equal(info.standIn, 'start');
  assert.deepEqual(info.options, ['--use-system-ca', '--use-env-proxy']);
  assert.deepEqual(info.env, { NODE_EXTRA_CA_CERTS: EXTRA_CERTIFICATES }, 'settings of the computer reached the launcher');
  assert.equal(path.normalize(info.cwd).toLowerCase(), path.join(folder, 'resources', 'runtime').toLowerCase());
  await assert.rejects(fetch(`http://127.0.0.1:${FOREIGN_PORT}/json/version`, { signal: AbortSignal.timeout(3000) }), 'a WEBVIEW2_ variable reached the browser');
  assert.ok(fs.existsSync(path.join(PROFILE, 'EBWebView')), 'the browser profile is elsewhere');
  return `new profile: own text seen after ${shown} ms at most, kept until the first state; hello ${JSON.stringify(hello)}; no foreign setting arrived; profile in ${PROFILE}`;
}

async function launcherPage() {
  launcher.send(state('setup', { code: 'desktop_owner_name_short', places: { application: 'C:\\Users\\عبد الله' } }));
  const page = await program.page(SCREEN);
  const last = () => page.evaluate(() => window.states.at(-1));
  await until('the state', async () => (await last())?.state.name === 'setup');
  assert.equal((await last()).state.places.application, 'C:\\Users\\عبد الله');
  assert.equal((await windows(program.pid)).some(({ visible, parts }) => visible && parts.some(({ text }) => text.includes('Starting'))), false, 'the own text stays');
  await page.evaluate((owner) => { window.chrome.webview.postMessage({ type: 'create-owner', ...owner, extra: 'x' }); }, OWNER);
  assert.deepEqual(await launcher.next('create-owner'), { type: 'create-owner', ...OWNER });
  const actions = ['install-component', 'restore-database', 'retry', 'show-log', 'open-update'];
  for (const type of actions) {
    await page.evaluate((name) => { window.chrome.webview.postMessage({ type: name, extra: 1 }); }, type);
    assert.deepEqual(await launcher.next(type), { type });
  }
  await page.evaluate(() => { for (const message of [{ type: 'closing', by: 'user' }, { type: 'answer', id: 'q', choice: 'now' }, 'text', null]) window.chrome.webview.postMessage(message); });
  await program.note('page-message-refused', { count: 4 });
  assert.deepEqual(launcher.waiting(), [], 'a message that the page may not send reached the launcher');
  assert.ok(!fs.readFileSync(LOG, 'utf8').includes('سر'), 'the password is in the log');
  return 'Arabic state, owner and password with quotes and an emoji intact; six actions pass without extra fields; four others refused; no password in the log';
}

async function strayLines() {
  launcher.raw('stray line: سطر شارد');
  launcher.raw('{"half": ');
  launcher.raw('["type"]');
  launcher.raw('!error جملة من Node');
  launcher.send(state('preparing'));
  const page = await program.page(SCREEN);
  await until('the next state', () => page.evaluate(() => window.states.at(-1).state.name === 'preparing'));
  assert.equal(program.notes('stray-line').length, 3);
  assert.ok(program.notes('stray-line').every(({ detail }) => detail === ''), 'the text of a stray line is in the log');
  await program.note('launcher-error', { match: (detail) => detail === 'جملة من Node' });
  return 'three lines that are no message are skipped and only counted; standard error is in the log';
}

async function questions() {
  const outcomes = [];
  const ask = async (more, act) => {
    launcher.send(question(more));
    const window = await windowWith(program.pid, 'Restart now');
    assert.equal((await main()).enabled, false, 'the window behind does not wait');
    await act(window);
    const answer = await launcher.next('answer');
    assert.equal(answer.id, more.id);
    await until('the window behind wakes up', async () => (await main())?.enabled);
    outcomes.push(answer.choice);
  };
  await ask({ id: 'click' }, async (window) => {
    outcomes.front = window.front;
    const middle = ({ box: [left, top, right, bottom] }) => [(left + right) / 2, (top + bottom) / 2];
    const [here, there] = [middle(window), middle(await main())];
    assert.ok(here.every((value, index) => Math.abs(value - there[index]) < 40), `the question is not in the middle: ${here} and ${there}`);
    await shot('question-en'); await pressButton(program.pid, 'Restart now'); });
  await ask({ id: 'other' }, () => pressButton(program.pid, 'Later'));
  await ask({ id: 'x' }, pressX);
  await ask({ id: 'escape' }, (window) => pressKey(window, KEYS.escape));
  await ask({ id: 'enter' }, (window) => pressKey(window, KEYS.enter));
  await ask({ id: 'replaced' }, async () => { launcher.send({ type: 'open', port: rules.port }); });
  assert.deepEqual([...outcomes], ['now', 'later', 'later', 'later', 'now', 'later']);
  return `button, other button, X, Escape, Enter, window replaced: ${outcomes.join(' ')}; in front: ${outcomes.front}`;
}

async function pagesReplaceEachOther() {
  const origin = `http://127.0.0.1:${rules.port}`;
  let page = await program.page(origin);
  assert.deepEqual((await windows(program.pid)).filter(({ visible }) => visible).length, 1);
  await page.evaluate(() => { window.mark = 1; });
  launcher.send({ type: 'open', port: rules.port });
  launcher.send({ type: 'focus' });
  await delay(1500);
  assert.equal(await page.evaluate(() => window.mark), 1, 'the same port loaded the page again');
  await page.evaluate(() => { window.open('/second'); });
  await until('a second window', async () => (await windows(program.pid)).filter(({ visible }) => visible).length === 2);
  launcher.send(state('error', { code: 'desktop_server_stopped' }));
  page = await program.page(SCREEN, { count: 2 });
  await until('the error page', () => page.evaluate(() => window.states.at(-1)?.state.code === 'desktop_server_stopped'));
  await until('one window', async () => (await windows(program.pid)).filter(({ visible }) => visible).length === 1);
  return 'open for the shown port changes nothing; screen closes the application and the window it opened';
}

async function notification() {
  launcher.send({ type: 'notify', id: 'n1', title: 'نسّاج', text: 'Nassaj 2.4.0.9 is ready. It installs when you close Nassaj.' });
  await program.note('notification-sent');
  const shown = await program.note('notification-shown', { timeoutMs: 10_000 }).then(() => true, () => false);
  await minimise(await main());
  // The message that Windows sends for a click; the program cannot tell the difference.
  for (const window of (await windows(program.pid)).filter(({ visible }) => !visible)) await sendMessage(window, WM.tray, 0, BALLOON_CLICKED);
  assert.deepEqual(await launcher.next('answer'), { type: 'answer', id: 'n1', choice: 'open' });
  await until('the window comes back', async () => !(await main()).minimised);
  return `accepted by Windows, reported as shown: ${shown}; the message of a click brings the window forward and answers; a click by hand is unproven`;
}

async function sessionOfWindows() {
  const session = (await windows(program.pid)).find(({ title }) => title === 'Nassaj session');
  await sendMessage(session, WM.power, RESUMED);
  await launcher.next('resumed');
  const mayEnd = () => sendMessage(session, WM.queryEnd);
  assert.equal(await mayEnd(), 1);
  launcher.send({ type: 'preparing', reason: 'Nassaj is preparing your data' });
  await until('the shutdown waits', async () => await mayEnd() === 0, 5000);
  launcher.send({ type: 'preparing', reason: null });
  await until('the shutdown may go on', async () => await mayEnd() === 1, 5000);
  const from = Date.now();
  const ending = sendMessage(session, WM.end, 1);
  assert.deepEqual(await launcher.next('closing'), { type: 'closing', by: 'windows' });
  launcher.exit();
  await ending;
  await program.ended;
  return `resumed arrives; preparing holds a shutdown back; the end of the session says closing by windows, waits for the launcher and ends after ${Date.now() - from} ms`;
}

async function closing() {
  await restart();
  launcher.send(state('starting'));
  await program.note('control-ready');
  await pressX(await main());
  assert.deepEqual(await launcher.next('closing'), { type: 'closing', by: 'user' });
  await pressX(await main());
  await delay(1000);
  assert.deepEqual(launcher.waiting(), [], 'a second X was sent, too');
  assert.ok(await main(), 'the window left before the launcher decided');
  const stay = question({ id: 'close', title: 'A task is running', text: 'Closing Nassaj stops it.', buttons: [{ id: 'stay', label: 'Stay open' }, { id: 'stop', label: 'Close and stop the task' }], default: 'stay', cancel: 'stay' });
  launcher.send(stay);
  const asked = await windowWith(program.pid, 'Stay open');
  await shot('closing-en');
  await pressKey(asked, KEYS.enter);
  assert.equal((await launcher.next('answer')).choice, 'stay');
  await until('open and awake', async () => (await main())?.enabled);
  // A launcher that says nothing for ten seconds must not keep the X from working.
  await pressX(await main());
  await launcher.next('closing');
  await delay(10_500);
  await pressX(await main());
  await launcher.next('closing');
  launcher.send(stay);
  await pressButton(program.pid, 'Close and stop the task');
  assert.equal((await launcher.next('answer')).choice, 'stop');
  return 'stays until the launcher decides; "Stay open" keeps it; the X counts again after ten silent seconds; "Close and stop the task" answers';
}

/** The user opens Nassaj again while the last one still stops its server. */
async function startWhileEnding() {
  const [old, oldLauncher] = [program, launcher];
  oldLauncher.send({ type: 'quit' });
  const from = Date.now();
  await until('every window is gone', async () => !(await windows(old.pid)).some(({ visible }) => visible), 5000);
  const hidden = Date.now() - from;
  assert.equal(old.over, false, 'it ended before its launcher');
  program = new Program(folder, launchers);
  launcher = await launchers.next();
  await windowWith(program.pid, 'Starting Nassaj');
  assert.equal(old.over, false);
  oldLauncher.send(state('late')); // Means nothing any more.
  oldLauncher.exit();
  assert.equal(await old.ended, 0);
  launcher.send({ type: 'open', port: rules.port });
  await program.page(`http://127.0.0.1:${rules.port}`);
  return `windows gone after ${hidden} ms at most; a new Nassaj.exe opened its own window beside the ending one, which then ended by itself with code 0`;
}

async function secondStart() {
  const count = launchers.count();
  await minimise(await main());
  const second = new Program(folder, launchers);
  assert.equal(await second.ended, 0);
  const back = await until('the first window comes back', async () => { const window = await main(); return !window.minimised && window; }, 15_000);
  assert.equal(launchers.count(), count, 'a second launcher started');
  assert.ok(back.front, 'restored, but behind another window');
  assert.ok(back.icon, 'the window has no icon');
  assertIconInside(path.join(folder, 'Nassaj.exe'), iconImages(fs.readFileSync(path.join(folder, 'resources', 'nassaj.ico'))));
  return `one window, restored and in front with our icon; one launcher; application id ${APP_ID}`;
}

async function launcherEnds() {
  await kill(launcher.info.pid);
  let page = await program.page(SCREEN);
  const last = () => page.evaluate(() => window.states.at(-1).state);
  await until('the error page', async () => (await last()).code === 'desktop_launcher_stopped');
  assert.deepEqual(await last(), { name: 'error', code: 'desktop_launcher_stopped', language: 'en' });
  await page.evaluate(() => { window.chrome.webview.postMessage({ type: 'show-log' }); window.chrome.webview.postMessage({ type: 'retry' }); });
  launcher = await launchers.next();
  await until('starting again', async () => (await last()).name === 'starting');
  launcher.send({ type: 'no-such-message' });
  await until('the error page after a defect', async () => (await last()).code === 'desktop_launcher_stopped');
  assert.equal((await program.note('launcher-defect')).detail, 'unknown type');
  await until('the faulty launcher is gone', async () => kinds(await ours(folder)).launcher.length === 0);
  await page.evaluate(() => { window.chrome.webview.postMessage({ type: 'retry' }); });
  launcher = await launchers.next();
  // A state that .NET reads and the page refuses: an error of the window itself, not one that PROTOCOL.md names.
  await until('starting again after the defect', async () => (await last()).name === 'starting');
  launcher.raw('{"type":"screen","state":{"name":"value-of-the-line","number":NaN}}');
  assert.match((await program.note('launcher-defect', { count: 2 })).detail, /^\w+Exception$/);
  await until('the error page after an error of the window', async () => (await last()).code === 'desktop_launcher_stopped');
  assert.ok(!fs.readFileSync(LOG, 'utf8').includes('value-of-the-line'), 'the refused line is in the log');
  await until('the launcher is gone again', async () => kinds(await ours(folder)).launcher.length === 0);
  await page.evaluate(() => { window.chrome.webview.postMessage({ type: 'retry' }); });
  launcher = await launchers.next();
  launcher.send({ type: 'open', port: rules.port });
  page = await program.page(`http://127.0.0.1:${rules.port}`, { count: 2 });
  launcher.send({ type: 'open', port: 70_000 });
  await program.note('launcher-defect', { count: 3 });
  await pressX(await until('a window', main));
  assert.equal(await program.ended, 0);
  return 'killed: error page, "Try again" starts a new launcher; unknown type, an error of the window and a wrong port end it by force, and the log holds no line; the X without a launcher ends the program';
}

async function windowLost() {
  await restart();
  await kill(program.pid);
  const from = Date.now();
  await launcher.next((message) => message.standIn === 'input-ended');
  assert.ok(!launcher.received.some(({ type }) => type === 'closing'));
  await until('nothing left', async () => (await ours(folder)).length === 0, 20_000);
  await restart();
  return `killed: the input of the launcher ends without closing, nothing left after ${Date.now() - from} ms; the next start works`;
}

async function browserProcesses() {
  const origin = `http://127.0.0.1:${rules.port}`;
  launcher.send({ type: 'open', port: rules.port });
  await program.page(origin);
  await kill(kinds(await ours(folder)).browser[0].pid);
  await program.note('process-failed', { match: (detail) => detail === 'BrowserProcessExited' });
  await program.page(origin, { count: 2 });
  for (let count = 3; count <= 5; count += 1) {
    for (const { pid } of kinds(await ours(folder)).renderer) await kill(pid).catch(() => {});
    await program.note('navigated', { count, match: (detail) => detail === origin });
  }
  for (const { pid } of kinds(await ours(folder)).renderer) await kill(pid).catch(() => {});
  await program.note('page-failed');
  await shot('failed-en');
  await pressButton(program.pid, 'Try again');
  const page = await program.page(origin, { count: 6 });
  assert.equal(await page.title(), 'rules');
  assert.deepEqual(launcher.waiting(), []);
  return 'browser killed: new control, same page; renderer killed: loaded again three times, then our own text with "Try again", which works; the launcher noticed nothing';
}

async function proxies() {
  const seen = {};
  await withProxySetting('127.0.0.1:18080', async () => {
    await restart({ NO_PROXY: '.example.com', NASSAJ_WINDOWS_PROXY: 'http://foreign:1' });
    seen.windows = launcher.info.env;
    await restart({ HTTP_PROXY: 'http://user-choice:3128', NASSAJ_WINDOWS_PROXY: 'http://foreign:1' });
    seen.user = launcher.info.env;
    await restart();
    seen.plain = launcher.info.env;
  });
  await restart({ NASSAJ_WINDOWS_PROXY: 'http://foreign:1' });
  seen.none = launcher.info.env;
  const ours = { HTTPS_PROXY: 'http://127.0.0.1:18080/', NASSAJ_WINDOWS_PROXY: 'http://127.0.0.1:18080/' };
  const upper = (env) => Object.fromEntries(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]).filter(([name]) => name !== 'NODE_EXTRA_CA_CERTS'));
  assert.deepEqual(upper(seen.windows), { ...ours, NO_PROXY: '.example.com,localhost,127.0.0.1,::1' });
  assert.deepEqual(upper(seen.user), { HTTP_PROXY: 'http://user-choice:3128' });
  assert.deepEqual(upper(seen.plain), { ...ours, NO_PROXY: 'localhost,127.0.0.1,::1' });
  assert.deepEqual(upper(seen.none), {});
  return 'proxy of Windows: HTTPS_PROXY, marker and NO_PROXY filled; proxy of the user: nothing changed, no marker; no proxy: nothing; a foreign marker never arrives';
}

async function arabic() {
  await restart({ NASSAJ_TEST_LANGUAGE: 'ar' });
  await windowWith(program.pid, 'جارٍ تشغيل نسّاج');
  await shot('starting-ar');
  launcher.send(question({ title: 'مهمة تعمل الآن', text: 'إغلاق نسّاج يوقفها قبل أن تكتمل.', buttons: [{ id: 'stay', label: 'إبقاؤه مفتوحاً' }, { id: 'stop', label: 'إغلاق وإيقاف المهمة' }], default: 'stay', cancel: 'stay' }));
  const window = await windowWith(program.pid, 'إبقاؤه مفتوحاً');
  await shot('question-ar');
  assert.ok(window.mirrored, 'the question is not laid out from right to left');
  await pressButton(program.pid, 'إغلاق وإيقاف المهمة');
  assert.equal((await launcher.next('answer')).choice, 'stop');
  assert.equal(launcher.hello.language, 'ar');
  return 'own text, question and hello in Arabic, laid out from right to left';
}

async function rights() {
  await restart({ NASSAJ_TEST_RAISED: '' });
  const type = await elevationType();
  assert.equal(launcher.hello.elevated, type === 2);
  await restart({ NASSAJ_TEST_RAISED: '1' });
  assert.equal(launcher.hello.elevated, true);
  return `Windows says type ${type}, hello says elevated: ${type === 2}`;
}

async function runtimeMissing() {
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-missing-')), 'missing');
  fs.writeFileSync(marker, '');
  await restart({ NASSAJ_TEST_NO_WEBVIEW2: marker, NASSAJ_TEST_LANGUAGE: 'ar' });
  await windowWith(program.pid, 'تنزيل من مايكروسوفت');
  await shot('missing-ar');
  await restart({ NASSAJ_TEST_NO_WEBVIEW2: marker });
  await windowWith(program.pid, 'Download from Microsoft');
  await shot('missing-en');
  // The launcher already works: an update could be offered now (R6).
  launcher.send(question({ id: 'early' }));
  await pressButton(program.pid, 'Later');
  assert.equal((await launcher.next('answer')).id, 'early');
  await pressButton(program.pid, 'Try again');
  await program.note('webview2-missing', { count: 2 });
  await windowWith(program.pid, 'Download from Microsoft');
  fs.rmSync(marker);
  await pressButton(program.pid, 'Try again');
  launcher.send({ type: 'open', port: rules.port });
  await program.page(`http://127.0.0.1:${rules.port}`);
  return 'the window itself says what is missing, says it again while it still is, and Nassaj opens once it is there; the launcher works meanwhile';
}

async function userBuild() {
  await restart({ NASSAJ_TEST_LANGUAGE: 'ar' }, { place: userFolder });
  launcher.send({ type: 'open', port: rules.port });
  await program.note('navigated', { match: (detail) => detail.startsWith('http://127.0.0.1:') });
  assert.equal(launcher.hello.language, 'en', 'a switch of the tests works in the user build');
  await assert.rejects(fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`, { signal: AbortSignal.timeout(3000) }), 'the user build opens the debugging port');
  const bytes = fs.readFileSync(path.join(userFolder, 'Nassaj.exe'));
  for (const text of ['remote-debugging', 'NASSAJ_TEST_']) assert.ok(!bytes.includes(Buffer.from(text, 'utf16le')), `${text} is in the user build`);
  for (const file of ['LICENSE.webview2.txt', 'WebView2Loader.dll']) assert.ok(fs.existsSync(path.join(userFolder, file)), `${file} is missing`);
  launcher.send({ type: 'quit' });
  launcher.exit();
  await program.ended;
  return 'opens the page, no debugging port, no switch of the tests in the program, licence of WebView2 beside it';
}

async function onRulePage() {
  await restart();
  launcher.send({ type: 'open', port: rules.port });
  const page = await program.page(`http://127.0.0.1:${rules.port}`);
  await check('rules: keyboard', () => checkKeyboard(program, page));
  // Before a link opens Edge, whose first page would lie over the questions of our window.
  await check('rules: file and folder', () => checkFileDialogs(program, page));
  await check('rules: no bridge', () => checkNoBridge(program, page));
  await check('rules: permissions', () => checkPermissions(program, page));
  await check('rules: new windows', () => checkNewWindows(program, page, rules));
  await check('rules: downloads', () => checkDownloads(program, page));
  await check('rules: schemes', () => checkSchemes(program, page));
  await check('rules: navigation', () => checkNavigation(program, page, rules));
}

const groups = {
  async protocol() {
    await check('start', startsWithNativeText);
    await check('launcher page', launcherPage);
    await check('stray lines', strayLines);
    await check('questions', questions);
    await check('pages replace each other', pagesReplaceEachOther);
    await check('notification', notification);
    await check('session of Windows', sessionOfWindows);
    await check('closing', closing);
    await check('start while the last one ends', startWhileEnding);
    await check('second start', secondStart);
    await check('launcher ends', launcherEnds);
    await check('window lost', windowLost);
    await check('browser processes', browserProcesses);
    await check('proxy', proxies);
    await check('Arabic', arabic);
    await check('rights', rights);
    await check('WebView2 missing', runtimeMissing);
    await check('user build', userBuild);
  },
  rules: onRulePage,
  async server() {
    if (!fs.existsSync(path.join(folder, 'resources', 'runtime', 'dist-server'))) throw new Error('This folder has no server');
    await restart();
    await checkServer({ check, folder, secrets, session: () => ({ program, launcher }), restart });
  },
};

fs.mkdirSync(pictures, { recursive: true });
console.log(await powershell('(Get-Culture).Name + " " + (Get-UICulture).Name + " " + [Environment]::OSVersion.VersionString'));
try {
  rules = await startRulePage();
  for (const [name, run] of Object.entries(groups)) if (!wanted || wanted.includes(name)) await run();
} finally {
  await cut(folder).catch((error) => console.error(error.message));
  await cut(userFolder).catch((error) => console.error(error.message));
}
results.finish();
process.exit(0);
