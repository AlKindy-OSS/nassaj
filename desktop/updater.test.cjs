'use strict';

/** T-2255 S7b1 (ADR-276 D8): when an update installs, when it does not, and what the user is told. No window, no network. */
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createUpdater, startDetached } = require('./updater.cjs');

const VERSION = '2.4.0.9';
/** Real time for the files of a step, also while the timers of a test stand still. */
const wait = setTimeout;
const settle = () => new Promise((resolve) => { wait(resolve, 50); });
const DOWNLOAD = 'the new version';
const sha512 = (text) => createHash('sha512').update(text).digest('base64');

/** An installed copy whose feed offers `offers` in turn, with a server that answers as `server` says. */
function workspace(t, { offers = [VERSION], server = {}, installer = async () => {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj تحديث '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const folder of ['programs', 'data', 'pending']) fs.mkdirSync(path.join(root, folder));
  fs.writeFileSync(path.join(root, 'programs', 'Nassaj.exe'), 'the installed version');
  fs.writeFileSync(path.join(root, 'data', 'auth.db'), 'data');
  const log = [];
  const file = path.join(root, 'pending', 'Nassaj-Setup-x64.exe');
  const feed = {
    async check() {
      const next = offers.length > 1 ? offers.shift() : offers[0];
      if (next instanceof Error) throw next;
      if (!next) return null;
      fs.writeFileSync(file, DOWNLOAD);
      return { version: next, tag: `v${next}`, file, sha512: sha512(DOWNLOAD) };
    },
  };
  let ended = false;
  const launcher = {
    activity: async () => ({ busy: false, terminals: 0, ...server.activity }),
    stopForUpdate: async () => { log.push('stop'); await server.onStop?.(file); ended = server.stop !== 'busy'; return server.stop ?? 'stopped'; },
    resume: async () => { if (ended) log.push('resume'); },
  };
  let answer = 'later';
  const ui = {
    notify: (kind, version) => log.push(`notify ${kind} ${version}`),
    ask: async ({ version, terminals }) => { log.push(`ask ${version} ${terminals}`); return answer; },
    tell: async (kind) => { log.push(`tell ${kind}`); },
    openDownloads: (tag) => log.push(`downloads ${tag}`),
    onOffer: () => log.push('offer'),
  };
  const places = {
    programs: path.join(root, 'programs'), database: path.join(root, 'data', 'auth.db'), attempts: path.join(root, 'update-attempts.json'),
  };
  const create = () => createUpdater({
    feed, launcher, ui, places, fs, log: () => {}, quit: () => log.push('quit'),
    startInstaller: async (started, options) => { log.push(`installer ${options.reopen ? 'reopen' : 'close'}`); await installer(started); },
  });
  const seen = () => log.splice(0);
  return { root, file, places, create, seen, choose: (value) => { answer = value; } };
}

test('a version that could never start is repaired: its data folder may not exist yet', async (t) => {
  const { root, create, seen, choose } = workspace(t);
  fs.rmSync(path.join(root, 'data'), { recursive: true });
  choose('restart');
  const updater = create();
  await updater.check();
  await updater.open();
  assert.deepEqual(seen().filter((line) => /^(tell|installer)/.test(line)), ['installer reopen']);
});

test('a ready version is announced once and offered; no version, no word', async (t) => {
  const none = workspace(t, { offers: [null] });
  const quiet = none.create();
  await quiet.check();
  assert.equal(quiet.offered(), null);
  await quiet.open();
  await quiet.installOnClose();
  assert.deepEqual(none.seen(), []);

  const { create, seen } = workspace(t);
  const updater = create();
  await updater.check();
  await updater.check();
  assert.deepEqual(seen(), ['offer', `notify ready ${VERSION}`]);
  assert.deepEqual(updater.offered(), { version: VERSION, manual: false });
});

test('A5: an unreachable feed is no message and no install, and the next check still works', async (t) => {
  const { create, seen } = workspace(t, { offers: [new Error('net::ERR_INTERNET_DISCONNECTED'), new Error('404'), VERSION] });
  const updater = create();
  await updater.check();
  await updater.check();
  assert.deepEqual(seen(), []);
  await updater.check();
  assert.deepEqual(seen(), ['offer', `notify ready ${VERSION}`]);
});

test('checks run a minute after the start, every six hours, and a minute after the computer wakes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let checks = 0;
  const { root } = workspace(t);
  const updater = createUpdater({ feed: { check: async () => { checks += 1; return null; } }, places: { attempts: path.join(root, 'a') }, log: () => {} });
  const after = async (ms, expected) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(checks, expected);
  };
  updater.start();
  await after(59_000, 0);
  await after(1000, 1);
  await after(6 * 3600_000, 2);
  updater.wake();
  updater.wake();
  await after(60_000, 3);
});

test('closing installs after the server stopped and stays closed; "Restart now" opens again', async (t) => {
  const { create, seen, choose } = workspace(t);
  const updater = create();
  await updater.check();
  seen();
  await updater.installOnClose();
  assert.deepEqual(seen(), ['stop', 'installer close']);

  const { create: createOther, seen: seenOther, choose: chooseOther } = workspace(t);
  const restarting = createOther();
  await restarting.check();
  seenOther();
  await restarting.open();
  assert.deepEqual(seenOther(), [`ask ${VERSION} 0`]);
  chooseOther('restart');
  await Promise.all([restarting.open(), restarting.open()]);
  assert.deepEqual(seenOther(), [`ask ${VERSION} 0`, 'stop', 'installer reopen', 'quit']);
  await restarting.installOnClose();
  assert.deepEqual(seenOther(), [], 'the quit after "Restart now" must not install a second time');
  choose('later');
});

test('A7: with work running nothing installs; "Restart now" says why and may be chosen again', async (t) => {
  const { create, seen, choose } = workspace(t, { server: { activity: { busy: true, terminals: 1 }, stop: 'busy' } });
  const updater = create();
  await updater.check();
  seen();
  choose('restart');
  for (let round = 0; round < 2; round += 1) {
    await updater.open();
    assert.deepEqual(seen(), [`ask ${VERSION} 1`, 'stop', 'tell busy']);
  }
  await updater.installOnClose();
  assert.deepEqual(seen(), ['stop']);
});

test('a refused request for the update is asked once more when the work ends, and "Later" ends it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = { activity: { busy: true }, stop: 'busy' };
  const { create, seen, choose } = workspace(t, { server });
  const later = async (ms) => { t.mock.timers.tick(ms); await settle(); };
  const updater = create();
  await updater.check();
  await later(60_000);
  assert.deepEqual(seen(), ['offer', `notify ready ${VERSION}`], 'nobody asked for the update yet');

  await updater.open(); // The dialog says that a task runs and answers 'later'.
  await later(60_000);
  assert.deepEqual(seen(), [`ask ${VERSION} 0`], 'the work still runs');
  server.activity.busy = false;
  choose('restart');
  await later(5000);
  assert.deepEqual(seen(), [`ask ${VERSION} 0`, 'stop', 'tell busy'], 'new work began behind the question');
  choose('later');
  await later(5000);
  assert.deepEqual(seen(), [`ask ${VERSION} 0`]);
  await later(60_000);
  assert.deepEqual(seen(), [], 'it came back after "Later"');
});

test('a waiting request ends when the user asks first or Nassaj closes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ways = {
    'asked again by the user': { act: (updater) => updater.open(), expected: [`ask ${VERSION} 0`] },
    closed: { act: (updater) => updater.installOnClose(), expected: ['stop'] },
  };
  for (const [name, { act, expected }] of Object.entries(ways)) {
    const server = { activity: { busy: true }, stop: 'busy' };
    const { create, seen } = workspace(t, { server });
    const updater = create();
    await updater.check();
    await updater.open();
    seen();
    server.activity.busy = false;
    t.mock.timers.tick(5000); // The idle check is on its way when the user acts.
    await act(updater);
    await settle();
    t.mock.timers.tick(60_000);
    await settle();
    assert.deepEqual(seen(), expected, name);
  }
});

test('A4: a changed file never starts, before the stop or after it, and is downloaded again', async (t) => {
  const { create, seen, file, choose } = workspace(t);
  const updater = create();
  choose('restart');
  await updater.check();
  seen();
  fs.writeFileSync(file, `${DOWNLOAD.slice(0, -1)}X`);
  await updater.open();
  assert.deepEqual(seen(), [`ask ${VERSION} 0`, 'offer', 'tell damaged']);
  assert.equal(fs.existsSync(file), false, 'a changed file could be reused');
  assert.equal(updater.offered(), null);
  await updater.check();
  assert.deepEqual(updater.offered(), { version: VERSION, manual: false });

  const between = workspace(t, { server: { onStop: (target) => fs.appendFileSync(target, 'X') } });
  const other = between.create();
  between.choose('restart');
  await other.check();
  between.seen();
  await other.open();
  assert.deepEqual(between.seen(), [`ask ${VERSION} 0`, 'stop', 'offer', 'resume', 'tell damaged']);
  assert.equal(fs.existsSync(between.file), false);
});

test('A11: too little space for the installer, twice the application and twice the database is refused before the stop', async (t) => {
  const { create, seen, places, choose } = workspace(t);
  fs.writeFileSync(`${places.database}-wal`, '');
  fs.truncateSync(`${places.database}-wal`, 2 ** 43);
  const updater = create();
  choose('restart');
  await updater.check();
  seen();
  await updater.open();
  assert.deepEqual(seen(), [`ask ${VERSION} 0`, 'tell space']);
  await updater.installOnClose();
  assert.deepEqual(seen(), []);
  fs.rmSync(`${places.database}-wal`);
  await updater.open();
  assert.deepEqual(seen(), [`ask ${VERSION} 0`, 'stop', 'installer reopen', 'quit']);
});

test('A11: an installer that does not start runs the current version again; after two attempts only the page is offered', async (t) => {
  const { create, seen, choose } = workspace(t, { installer: async () => { throw new Error('spawn EACCES'); }, offers: [VERSION] });
  choose('restart');
  const updater = create();
  await updater.check();
  seen();
  await updater.open();
  assert.deepEqual(seen(), [`ask ${VERSION} 0`, 'stop', 'installer reopen', 'resume', 'tell failed']);
  await updater.installOnClose();
  assert.deepEqual(seen(), ['stop', 'installer close'], 'on close it only stays closed');

  const later = create();
  await later.check();
  assert.deepEqual(seen(), ['offer', `notify manual ${VERSION}`]);
  assert.deepEqual(later.offered(), { version: VERSION, manual: true });
  await later.installOnClose();
  assert.deepEqual(seen(), []);
  await later.open();
  assert.deepEqual(seen(), [`downloads v${VERSION}`]);
});

test('failed attempts of one version do not hold the next one back', async (t) => {
  const { create, seen, places } = workspace(t, { offers: ['2.4.0.10'] });
  fs.writeFileSync(places.attempts, JSON.stringify({ version: VERSION, count: 2 }));
  const updater = create();
  await updater.check();
  assert.deepEqual(seen(), ['offer', 'notify ready 2.4.0.10']);
});

test('a server that had to be killed leaves the update for another time', async (t) => {
  const { create, seen, choose, places } = workspace(t, { server: { stop: 'forced' } });
  const updater = create();
  choose('restart');
  await updater.check();
  seen();
  await updater.open();
  assert.deepEqual(seen(), [`ask ${VERSION} 0`, 'stop', 'resume', 'tell failed']);
  assert.equal(fs.existsSync(places.attempts), false);
});

test('an attempt that cannot be written down is not made, so a broken version is never tried for ever', async (t) => {
  const { create, seen, places } = workspace(t);
  const updater = create();
  await updater.check();
  seen();
  fs.mkdirSync(places.attempts);
  await updater.installOnClose();
  assert.deepEqual(seen(), ['stop']);
});

test('the installer runs apart from the application, and only a started process counts', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-installer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const record = path.join(root, 'arguments');
  const file = path.join(root, 'setup.sh');
  fs.writeFileSync(file, `#!/bin/sh\necho "$* end" > '${record}'\n`, { mode: 0o755 });
  const ran = async (args) => {
    fs.writeFileSync(record, '');
    await startDetached(file, args);
    let line = '';
    while (!line.endsWith('end\n')) {
      await new Promise((resolve) => { setTimeout(resolve, 10); });
      line = fs.readFileSync(record, 'utf8');
    }
    return line;
  };
  assert.equal(await ran(['--reopen', 'مجلد جديد']), '--reopen مجلد جديد end\n');
  await assert.rejects(startDetached(path.join(root, 'none.exe'), []), /ENOENT/);
});
