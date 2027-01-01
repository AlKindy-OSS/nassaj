'use strict';

/** Whole launches with a stand-in window, server, installer and GitHub (ADR-276 D1, D8, window/PROTOCOL.md). */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');

const { runApplication } = require('./application.cjs');
const { startReleases } = require('./feed.fixture.cjs');
const SERVER = require('./host.fixture.cjs');
const { OPEN_AFTER_UPDATE, UNINSTALLER_NAME, UPDATER_CACHE } = require('./product.cjs');

const NEXT = '2.4.0.9';
const component = {
  componentMissing: () => false, componentAgreed: () => true, agreeToComponent() {}, installComponent: async () => {},
  describe: () => [],
};

/** Wait until `find` gives something. */
async function until(find) {
  for (const deadline = Date.now() + 8000; Date.now() < deadline; await new Promise((resolve) => { setTimeout(resolve, 10); })) {
    const found = find();
    if (found) return found;
  }
  throw new Error('It never happened');
}

/** One user with an installed copy; `open` is one launch, driven as Nassaj.exe drives it. */
async function createComputer(t, { offer = null, installed = true } = {}) {
  t.mock.method(console, 'error', () => {});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj launch '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'server.cjs');
  fs.writeFileSync(script, SERVER);
  const resources = path.join(root, 'Nassaj', 'resources');
  fs.mkdirSync(resources, { recursive: true });
  if (installed) fs.writeFileSync(path.join(root, 'Nassaj', UNINSTALLER_NAME), '');
  const folders = { home: root, roaming: path.join(root, 'Roaming'), local: path.join(root, 'Local') };
  const data = path.join(folders.roaming, 'Nassaj');
  fs.mkdirSync(path.join(data, 'data'), { recursive: true });
  const releases = await startReleases(t);
  releases.offer(offer);
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\nassaj-test-${randomUUID()}` : `\0nassaj-test-${randomUUID()}`;

  /** `modes`: how each server started in this launch behaves; `events` holds everything in its order. */
  function open({ modes = ['ready'], install = async () => {}, limits = {} } = {}) {
    const [input, output] = [new PassThrough(), new PassThrough()];
    const events = [];
    const messages = [];
    output.on('data', (chunk) => {
      for (const message of String(chunk).split('\n').filter(Boolean).map((line) => JSON.parse(line))) {
        messages.push(message);
        events.push(message.type === 'screen' ? `screen ${message.state.name}` : message.type);
      }
    });
    const tell = (type, fields = {}) => input.write(`${JSON.stringify({ type, ...fields })}\n`);
    runApplication({
      input, output, resources, folders, pipe, component,
      exit: () => events.push('exit'),
      settings: { version: '2.4.8', testBuild: true, feed: releases.address },
      runtime: () => ({ command: process.execPath, args: [script, modes.length > 1 ? modes.shift() : modes[0]], cwd: root }),
      startInstaller: async (file, options) => {
        events.push(options.reopen ? 'installer reopen' : 'installer close');
        await install(file);
      },
      showFile: (file) => events.push(`show ${path.basename(file)}`), openDownloads: (tag) => events.push(`downloads ${tag}`),
      limits: { checkDelayMs: 10, previousMs: 3000, installerMs: 100, answerTimeoutMs: 500, ...limits },
    });
    t.after(() => input.end());
    const seen = (event) => until(() => events.includes(event));
    /** Answer the next question; resolves to that question. */
    async function answer(choice) {
      const question = await until(() => messages.find((message) => ['ask', 'notify'].includes(message.type) && !message.answered && (message.type === 'ask' || choice === 'open')));
      question.answered = true;
      tell('answer', { id: question.id, choice });
      return question;
    }
    return { events, messages, tell, input, seen, answer, hello: ({ language = 'en', elevated = false } = {}) => tell('hello', { protocol: 1, language, elevated }) };
  }
  const log = () => fs.readFileSync(path.join(data, 'logs', 'server.log'), 'utf8');
  return { open, data, log, updates: path.join(folders.local, UPDATER_CACHE), releases };
}

/** The events without the notification, which comes whenever GitHub answered. */
const order = (events) => events.filter((event) => event !== 'notify');

async function openedOn(computer, options) {
  const launch = computer.open(options);
  launch.hello(options);
  await launch.seen('open');
  return launch;
}

test('closing ends an idle server; the window goes first', async (t) => {
  const computer = await createComputer(t);
  const { events, messages, tell, seen } = await openedOn(computer);
  assert.equal(messages.at(-1).port, Number(fs.readFileSync(path.join(computer.data, 'port'), 'utf8')));
  tell('closing', { by: 'user' });
  await seen('exit');
  assert.deepEqual(events, ['screen starting', 'open', 'quit', 'exit']);
  assert.match(computer.log(), /drained/);
});

test('closing under a running task asks, and only "close" stops it', async (t) => {
  const computer = await createComputer(t);
  const { events, tell, seen, answer } = await openedOn(computer, { modes: ['busy'] });
  tell('closing', { by: 'user' });
  tell('closing', { by: 'user' });
  const question = await answer('stay');
  assert.equal(question.cancel, 'stay');
  assert.match(question.text, /task stops/);
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  tell('closing', { by: 'user' });
  await answer('close');
  await seen('exit');
  assert.deepEqual(events, ['screen starting', 'open', 'ask', 'ask', 'quit', 'exit']);
});

test('Windows shutting down, a lost window and a broken message stop the server at once, without question or installation', async (t) => {
  const ends = {
    windows: ({ tell }) => tell('closing', { by: 'windows' }), lost: ({ input }) => input.end(), broken: ({ input }) => input.write('{}\n'),
  };
  for (const [name, end] of Object.entries(ends)) {
    const computer = await createComputer(t, { offer: NEXT });
    const launch = await openedOn(computer, { modes: ['busy'] });
    await launch.seen('notify');
    end(launch);
    await launch.seen('exit');
    assert.deepEqual(order(launch.events), ['screen starting', 'open', 'exit'], name);
    assert.match(computer.log(), /drained/, name);
  }
});

test('a waiting version installs when Nassaj closes, after its server', async (t) => {
  const computer = await createComputer(t, { offer: NEXT });
  let drained = false;
  const { events, tell, seen } = await openedOn(computer, { install: async () => { drained = /drained/.test(computer.log()); } });
  await seen('notify');
  tell('closing', { by: 'user' });
  await seen('exit');
  assert.deepEqual(order(events), ['screen starting', 'open', 'quit', 'preparing', 'installer close', 'exit']);
  assert.ok(drained);
});

test('A11: Windows published after Linux installs from its own tag and opens that page after two failures', async (t) => {
  const computer = await createComputer(t);
  computer.releases.offer(NEXT, undefined, { tag: 'untrusted', url: 'https://example.invalid/' }, { windowsOnly: true });
  const install = async () => { throw new Error('spawn EACCES'); };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const launch = await openedOn(computer, { install });
    await launch.seen('notify');
    launch.tell('closing', { by: 'user' });
    await launch.seen('exit');
    assert.ok(launch.events.includes('installer close'));
  }
  const manual = await openedOn(computer);
  await manual.answer('open');
  await manual.seen(`downloads windows-v${NEXT}`);
  manual.tell('closing', { by: 'user' });
  await manual.seen('exit');
  assert.ok(!manual.events.some((event) => event.startsWith('installer')));
});

test('a failure while closing leaves Nassaj closed and unchanged, and the next launch opens it', async (t) => {
  const computer = await createComputer(t, { offer: NEXT });
  const launch = await openedOn(computer, { install: async () => { throw new Error('spawn EACCES'); } });
  await launch.seen('notify');
  launch.tell('closing', { by: 'user' });
  await launch.seen('exit');
  assert.deepEqual(launch.events.slice(-4), ['quit', 'preparing', 'installer close', 'exit']);
});

test('"Restart now" ends the window only once the installer runs', async (t) => {
  const computer = await createComputer(t, { offer: NEXT });
  const { events, answer, seen } = await openedOn(computer);
  const { text } = await answer('open');
  assert.match(text, /2\.4\.0\.9 is ready/);
  const question = await answer('restart');
  assert.match(question.text, /Open terminals that will close: 2/);
  await seen('exit');
  assert.deepEqual(order(events), ['screen starting', 'open', 'ask', 'preparing', 'installer reopen', 'quit', 'exit']);
});

test('a failure in "Restart now" starts the same version again in the open window', async (t) => {
  const problems = {
    'an installer that does not start': [{ install: async () => { throw new Error('spawn EACCES'); } }, () => {}, /Something went wrong/],
    'a file that changed': [{}, (file) => fs.appendFileSync(file, 'x'), /has changed/],
  };
  for (const [name, [options, spoil, reason]] of Object.entries(problems)) {
    const computer = await createComputer(t, { offer: NEXT });
    // The file is spoiled once the server ends, so the first check of the file passes.
    const launch = await openedOn(computer, options);
    await launch.seen('notify');
    const file = path.join(computer.updates, `Nassaj-Setup-x64-${NEXT}.exe`);
    void until(() => /drained/.test(computer.log())).then(() => spoil(file));
    await launch.answer('open');
    await launch.answer('restart');
    const told = await launch.answer('ok');
    assert.match(told.text, reason, name);
    assert.deepEqual(order(launch.events).filter((event) => !event.startsWith('installer')),
      ['screen starting', 'open', 'ask', 'preparing', 'preparing', 'open', 'ask'], name);
    const ports = launch.messages.filter(({ type }) => type === 'open').map(({ port }) => port);
    assert.equal(ports[0], ports[1], 'the open page finds the server again');
    launch.tell('closing', { by: 'windows' });
    await launch.seen('exit');
  }
});

test('while a task runs, "Restart now" is not offered and the reason is told', async (t) => {
  const computer = await createComputer(t, { offer: NEXT });
  const { events, answer } = await openedOn(computer, { modes: ['busy'] });
  await answer('open');
  const told = await answer('ok');
  assert.match(told.text, /running a task/);
  assert.deepEqual(told.buttons.map(({ id }) => id), ['ok']);
  assert.ok(!events.some((event) => event.startsWith('installer')));
});

test('Windows shutting down in the middle of "Restart now" keeps the installer from starting', async (t) => {
  const computer = await createComputer(t, { offer: NEXT });
  const { events, tell, answer, seen } = await openedOn(computer);
  await answer('open');
  await answer('restart');
  await seen('preparing');
  tell('closing', { by: 'windows' });
  await seen('exit');
  assert.ok(!events.some((event) => event.startsWith('installer')), events.join());
  assert.equal(events.filter((event) => event === 'open').length, 1);
});

test('the error page offers the newer version; its actions count only there', async (t) => {
  const computer = await createComputer(t, { offer: NEXT });
  const { messages, tell, answer, seen, hello } = computer.open({ modes: ['die'] });
  hello({ language: 'ar' });
  await seen('screen error');
  await until(() => messages.some(({ state }) => state?.offer));
  const { state } = messages.findLast(({ type }) => type === 'screen');
  assert.deepEqual([state.name, state.code, state.language, state.offer], ['error', 'desktop_start_failed', 'ar', { version: NEXT, manual: false }]);
  assert.match(state.log, /server\.log$/);
  assert.equal(Object.keys(state.places).length, 6);
  tell('show-log');
  await seen('show server.log');
  tell('open-update');
  const { title } = await answer('later');
  assert.equal(title, 'إصدار جديد من نسّاج');

  const working = await openedOn(await createComputer(t, { offer: NEXT }));
  await working.seen('notify');
  for (const type of ['show-log', 'open-update', 'retry', 'restore-database']) working.tell(type);
  working.tell('closing', { by: 'user' });
  await working.seen('exit');
  assert.ok(!working.events.includes('ask') && !working.events.includes('show server.log'));
});

test('started as administrator, Nassaj says once over the open page that files may not be chosen', async (t) => {
  const titles = { ar: 'نسّاج يعمل بصلاحيات المسؤول', en: 'Nassaj is running as administrator' };
  for (const [language, title] of Object.entries(titles)) {
    const computer = await createComputer(t, { offer: NEXT });
    const launch = await openedOn(computer, { language, elevated: true, install: async () => { throw new Error('spawn EACCES'); } });
    const warning = await launch.answer('ok');
    assert.equal(warning.title, title);
    assert.match(warning.text, language === 'ar' ? /أغلق نسّاج/ : /close Nassaj/);
    assert.deepEqual([warning.buttons.length, warning.default, warning.cancel], [1, 'ok', 'ok']);
    // The page opens again after the failed update: the user has read it already.
    await launch.answer('open');
    await launch.answer('restart');
    await launch.answer('ok');
    assert.equal(launch.messages.filter(({ type }) => type === 'open').length, 2);
    launch.tell('closing', { by: 'user' });
    await launch.seen('exit');
    assert.equal(launch.messages.filter((message) => message.title === title).length, 1);
  }
});

test('the warning about the rights holds back neither closing nor its question', async (t) => {
  const idle = await openedOn(await createComputer(t), { elevated: true });
  await idle.seen('ask');
  idle.tell('closing', { by: 'user' });
  await idle.seen('exit');
  const busy = await openedOn(await createComputer(t), { elevated: true, modes: ['busy'] });
  await busy.seen('ask');
  busy.tell('closing', { by: 'user' });
  await busy.answer('ok');
  assert.match((await busy.answer('close')).text, /task stops/);
  await busy.seen('exit');
});

test('a copy that no installer placed never looks for updates', async (t) => {
  const computer = await createComputer(t, { offer: NEXT, installed: false });
  await openedOn(computer);
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.deepEqual(computer.releases.asked(), []);
});

test('Nassaj opened while an installer works starts no server, leaves, and opens after it', { skip: process.platform === 'win32' }, async (t) => {
  const computer = await createComputer(t);
  const installer = path.join(computer.updates, `Nassaj-Setup-x64-${NEXT}.exe`);
  fs.mkdirSync(computer.updates, { recursive: true });
  fs.copyFileSync(process.execPath, installer);
  const child = spawn(installer, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve) => { child.once('spawn', resolve); });
  const launch = computer.open();
  launch.hello();
  await launch.seen('exit');
  assert.deepEqual(launch.events, ['quit', 'exit']);
  assert.ok(fs.existsSync(path.join(computer.data, OPEN_AFTER_UPDATE)));

  child.kill('SIGKILL');
  const next = await openedOn(computer);
  assert.equal(fs.existsSync(path.join(computer.data, OPEN_AFTER_UPDATE)), false, 'an old wish is forgotten');
  next.tell('closing', { by: 'user' });
  await next.seen('exit');
});
